// Background webpage reading for "Analyse Webpage".
// 1) getActiveBrowserUrl(): reads the address bar of the front-most browser window
//    through Windows UI Automation (hidden PowerShell, no UI shown).
// 2) readPage(url): loads the URL in a hidden BrowserWindow that is never shown and
//    returns the page text plus the contents of any code editors on the page.
const { spawn } = require('child_process');

const URL_LOOKUP_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public class IcWin {
  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
"@
$browsers = 'chrome','msedge','firefox','brave','opera','vivaldi','arc'
$h = [IcWin]::GetTopWindow([IntPtr]::Zero)
while ($h -ne [IntPtr]::Zero) {
  if ([IcWin]::IsWindowVisible($h) -and -not [IcWin]::IsIconic($h) -and [IcWin]::GetWindowTextLength($h) -gt 0) {
    $procId = 0
    [void][IcWin]::GetWindowThreadProcessId($h, [ref]$procId)
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($p -and ($browsers -contains $p.ProcessName)) {
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
      foreach ($el in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
        $vp = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $v = $vp.Current.Value
          if ($v -match '^(https?://)?[^\\s/]+\\.[^\\s/]+(/\\S*)?$' -or $v -match '^https?://') { Write-Output $v; exit 0 }
        }
      }
    }
  }
  $h = [IcWin]::GetWindow($h, 2)
}
exit 2
`;

function getActiveBrowserUrl() {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(URL_LOOKUP_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Timed out reading the browser address bar')); }, 10000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const value = out.trim().split(/\r?\n/)[0];
      if (code === 0 && value) {
        const url = /^https?:\/\//i.test(value) ? value : `https://${value}`;
        resolve(url);
      } else {
        reject(new Error(code === 2
          ? 'No open browser window with an address bar was found'
          : `Could not read the browser URL${err ? ': ' + err.trim().split('\n')[0] : ''}`));
      }
    });
  });
}

// Runs inside the page (main world) so it can reach editor instances such as Monaco.
const EXTRACT_SCRIPT = `(() => {
  const editors = [];
  try { if (window.monaco && monaco.editor) monaco.editor.getModels().forEach(m => editors.push(m.getValue())); } catch (e) {}
  try { document.querySelectorAll('.CodeMirror').forEach(el => { if (el.CodeMirror) editors.push(el.CodeMirror.getValue()); }); } catch (e) {}
  try { if (window.ace) document.querySelectorAll('.ace_editor').forEach(el => { try { editors.push(ace.edit(el).getValue()); } catch (e) {} }); } catch (e) {}
  try { document.querySelectorAll('textarea').forEach(el => { if (el.value && el.value.length > 20) editors.push(el.value); }); } catch (e) {}
  return {
    title: document.title || '',
    url: location.href,
    text: document.body ? document.body.innerText : '',
    editors: Array.from(new Set(editors)),
  };
})()`;

async function readPage(url, { timeoutMs = 25000, settleMs = 2500 } = {}) {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) pages can be read');

  const { BrowserWindow } = require('electron');
  // Never shown, never in the taskbar, no persistent session or storage.
  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    focusable: false,
    width: 1366,
    height: 900,
    webPreferences: {
      partition: `ic-page-${Date.now()}`,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  try {
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.session.on('will-download', (e) => e.preventDefault());

    await Promise.race([
      win.loadURL(url),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out loading the page')), timeoutMs)),
    ]);
    // Let client-side rendered pages (React/Monaco) finish drawing.
    await new Promise((r) => setTimeout(r, settleMs));
    return await win.webContents.executeJavaScript(EXTRACT_SCRIPT);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// ── Live page reader (no new tab/window) ─────────────────────────────────────
// Reads the text of the page ALREADY open in the front-most browser straight
// from the Windows UI Automation accessibility tree. Unlike readPage() this does
// NOT reload the URL, so it sees the real logged-in / dynamically-rendered page,
// and because it reads the a11y tree (not the DOM selection) it also bypasses
// pages that block copy/paste or text selection. Nothing is shown; no tab/window
// is created. Uses TextPattern.DocumentRange.GetText(-1) for a single fast,
// complete cross-process read (newlines must be built with [char]10 — a backtick
// escape would terminate this JS template literal).
const PAGE_READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public class IcPage {
  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$TS = [System.Windows.Automation.TreeScope]
$result = [ordered]@{ ok = $false; error = ''; title = ''; url = ''; text = '' }
try {
  $browsers = 'chrome','msedge','firefox','brave','opera','vivaldi','arc'
  # Pick the top-most VISIBLE browser window in z-order. We never use the
  # foreground window because clicking our own always-on-top app steals focus.
  $target = [IntPtr]::Zero
  $h = [IcPage]::GetTopWindow([IntPtr]::Zero)
  while ($h -ne [IntPtr]::Zero) {
    if ([IcPage]::IsWindowVisible($h) -and -not [IcPage]::IsIconic($h) -and [IcPage]::GetWindowTextLength($h) -gt 0) {
      $procId = 0
      [void][IcPage]::GetWindowThreadProcessId($h, [ref]$procId)
      $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($p -and ($browsers -contains $p.ProcessName)) { $target = $h; break }
    }
    $h = [IcPage]::GetWindow($h, 2)
  }
  if ($target -eq [IntPtr]::Zero) { throw 'No open browser window was found' }
  $root = $AE::FromHandle($target)

  # Address-bar URL (best effort)
  $editCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Edit)
  foreach ($el in $root.FindAll($TS::Descendants, $editCond)) {
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $v = $vp.Current.Value
      if ($v -match '^(https?://)?[^\\s/]+\\.[^\\s/]+(/\\S*)?$' -or $v -match '^https?://') { $result.url = $v; break }
    }
  }

  # Live document text. Chrome/Edge build the web a11y tree lazily on first UIA
  # query, so retry briefly until real content appears.
  $sep = [string][char]10 + [string][char]10
  $docCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)
  $texts = New-Object System.Collections.Generic.List[string]
  $title = ''
  $joined = ''
  for ($attempt = 0; $attempt -lt 5; $attempt++) {
    $texts.Clear()
    $docs = $root.FindAll($TS::Descendants, $docCond)
    foreach ($d in $docs) {
      if ($title -eq '') { try { $dn = $d.Current.Name; if ($dn) { $title = $dn } } catch {} }
      $tp = $null
      if ($d.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
        try { $t = $tp.DocumentRange.GetText(-1) } catch { $t = '' }
        if ($t -and $t.Trim().Length -gt 0) { $texts.Add($t) }
      }
    }
    [string[]]$arr = @($texts | Select-Object -Unique)
    $joined = [string]::Join($sep, $arr)
    if ($joined.Trim().Length -ge 120) { break }
    Start-Sleep -Milliseconds 450
  }

  # Fallback for non-browser / simple windows: read the window's own text range.
  if (-not $joined -or $joined.Trim().Length -eq 0) {
    $tp = $null
    if ($root.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      try { $joined = $tp.DocumentRange.GetText(-1) } catch { $joined = '' }
    }
  }

  if (-not $joined -or $joined.Trim().Length -eq 0) { throw 'The page exposed no readable text to UI Automation' }

  if ($title -eq '') { try { $title = $root.Current.Name } catch {} }
  if ($joined.Length -gt 200000) { $joined = $joined.Substring(0, 200000) }

  $result.ok = $true
  $result.title = $title
  $result.text = $joined
} catch {
  $result.ok = $false
  $result.error = $_.Exception.Message
}
# Transport as base64(UTF8 JSON) so large/unicode page text survives stdout intact.
$json = ($result | ConvertTo-Json -Compress -Depth 4)
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`;

function readActivePage({ timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(PAGE_READ_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Timed out reading the live page')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      const b64 = out.trim();
      if (!b64) {
        reject(new Error(err.trim().split('\n')[0] || 'The page reader returned no output'));
        return;
      }
      let parsed;
      try { parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); }
      catch { reject(new Error('Could not parse the page reader output')); return; }
      if (!parsed.ok) { reject(new Error(parsed.error || 'Could not read the open page')); return; }
      let url = parsed.url || '';
      if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
      // Strip accessibility-tree noise: object-replacement glyphs left by images
      // and icons, plus zero-width / BOM characters.
      const text = (parsed.text || '').replace(/[￼​‌‍﻿]/g, '');
      resolve({ title: parsed.title || '', url, text });
    });
  });
}

module.exports = { getActiveBrowserUrl, readPage, readActivePage };
