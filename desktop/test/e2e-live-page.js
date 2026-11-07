// End-to-end test for the two live-page features (Read Page / Copy Page),
// driven through the real Electron app with Playwright.
//
//   Feature 2 (Copy Page): live extraction -> copyable Markdown -> clipboard,
//     verified on a copy-protected local page AND on Wikipedia.
//   Feature 1 (Read Page): live extraction -> solve pipeline streams into the
//     answer card, verified on Wikipedia.
//
// Requirements:
//   - npm i -D playwright  (already a devDependency)
//   - Microsoft Edge installed (the host browser). Playwright's BUNDLED Chromium
//     does NOT expose the native UI Automation provider, so the reader sees
//     nothing there; real Chrome/Edge ship it enabled, which is what users run.
//   - Network access for the Wikipedia portion.
//   - Valid api-keys.json for the Read Page (model) portion; if the model errors,
//     the test still confirms the live read reached the solve stage.
//
// Run:  npm run test:e2e        (from the desktop/ folder)

const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const { chromium, _electron: electron } = require('playwright');

const DESKTOP_DIR = path.join(__dirname, '..');
const PAGE_URL = pathToFileURL(path.join(__dirname, 'uia-test-page.html')).href;
const WIKI_URL = 'https://en.wikipedia.org/wiki/Web_scraping';
const USERDATA = path.join(os.tmpdir(), 'ic-e2e-userdata');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
function info(msg) { console.log('INFO  ' + msg); }

async function doCopyPage(win, page) {
  await page.bringToFront();
  await sleep(700);
  await win.evaluate(() => { const t = document.getElementById('ic-md-text'); if (t) t.value = ''; });
  await win.click('#ic-copy-page');
  const deadline = Date.now() + 25000;
  let md = '';
  while (Date.now() < deadline) {
    md = await win.inputValue('#ic-md-text').catch(() => '');
    if (md && md.trim().length > 0) break;
    const err = (await win.textContent('#ic-err').catch(() => '')) || '';
    if (err.trim()) info('err banner during Copy Page: ' + err.trim());
    await sleep(600);
  }
  return md;
}

async function doReadPage(win, page) {
  await page.bringToFront();
  await sleep(500);
  await win.click('#ic-read-page');
  const deadline = Date.now() + 50000;
  let body = '';
  let sawError = '';
  while (Date.now() < deadline) {
    body = (await win.textContent('#ic-body').catch(() => '')) || '';
    const err = (await win.textContent('#ic-err').catch(() => '')) || '';
    if (err.trim()) sawError = err.trim();
    const meaningful = body.replace(/Reading the live page.*|Solving\.\.\.|🧩|🧠/g, '').trim();
    if (meaningful.length > 120) break;
    if (sawError) break;
    await sleep(800);
  }
  return { body, sawError };
}

(async () => {
  let browser, electronApp;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--window-size=1200,900', '--window-position=40,40'] });
    const ctx = await browser.newContext({ viewport: null });
    const page = await ctx.newPage();
    await page.goto(PAGE_URL);
    await page.waitForFunction(
      () => document.getElementById('dyn') && document.getElementById('dyn').textContent.indexOf('MARKER_DYNAMIC_7310') !== -1,
      { timeout: 10000 }
    );
    info('Edge loaded the local test page (with dynamic content).');

    // Some shells export ELECTRON_RUN_AS_NODE=1, which would run Electron as plain
    // Node (no GUI). Strip it. Isolated --user-data-dir avoids the tray instance.
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    electronApp = await electron.launch({ args: [DESKTOP_DIR, '--user-data-dir=' + USERDATA], cwd: DESKTOP_DIR, env: cleanEnv });
    const win = await electronApp.firstWindow();
    await win.waitForSelector('#ic-copy-page', { timeout: 15000 });
    check('Electron app launched and renderer loaded', true);

    // ---- Feature 2 on the copy-protected local page (no session needed) ----
    const md1 = await doCopyPage(win, page);
    check('[local] Copy Page returned content', md1.trim().length > 0, md1.length + ' chars');
    check('[local] captured copy-protected text (MARKER_STATIC_8842)', md1.includes('MARKER_STATIC_8842'));
    check('[local] captured JS-injected live text (MARKER_DYNAMIC_7310)', md1.includes('MARKER_DYNAMIC_7310'));
    check('[local] captured code block (two_sum)', md1.includes('two_sum'));
    check('[local] markdown panel visible', await win.isVisible('#ic-md'));
    await win.click('#ic-md-copy');
    await sleep(400);
    const clip = await electronApp.evaluate(({ clipboard }) => clipboard.readText());
    check('[local] clipboard received the content', clip.includes('MARKER_STATIC_8842') && clip.includes('MARKER_DYNAMIC_7310'), clip.length + ' chars');
    const copyBtnText = (await win.textContent('#ic-md-copy').catch(() => '')) || '';
    check('[local] copy button shows confirmation', /copied/i.test(copyBtnText), copyBtnText.trim());

    // ---- Feature 2 on a GENUINE page: Wikipedia ----
    await page.goto(WIKI_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load').catch(() => {});
    await sleep(1500);
    info('Edge navigated to Wikipedia: ' + WIKI_URL);
    const md2 = await doCopyPage(win, page);
    check('[wiki] Copy Page returned substantial content', md2.trim().length > 1500, md2.length + ' chars');
    check('[wiki] content is about the article (mentions "scraping")', /scraping/i.test(md2));
    check('[wiki] source URL captured', /en\.wikipedia\.org\/wiki\/Web_scraping/i.test(md2), (md2.match(/Source:.*/) || [''])[0].trim());
    check('[wiki] extraction has no object-replacement noise', !/[￼]/.test(md2));

    // ---- Feature 1 (Read Page -> solve) on Wikipedia ----
    await win.evaluate(() => window.electronAPI.startSession());
    await win.waitForSelector('#ic-read-page:not([disabled])', { timeout: 8000 }).catch(() => {});
    info('Session started (backend active, no audio).');
    const { body, sawError } = await doReadPage(win, page);
    const readTriggered = /Reading the live page/i.test(body);
    const cardVisible = await win.isVisible('#ic-card');
    check('[wiki] Read Page triggered the live read', readTriggered || cardVisible);
    const meaningful = body.replace(/Reading the live page.*|Solving\.\.\.|🧩|🧠/g, '').trim();
    if (meaningful.length > 120) {
      check('[wiki] Read Page streamed a model answer', true, meaningful.length + ' chars');
      info('[wiki] answer preview:\n' + meaningful.slice(0, 240).split('\n').map((l) => '      ' + l).join('\n'));
    } else if (sawError) {
      info('[wiki] reached the model, which errored (keys/network): ' + sawError);
      check('[wiki] Read Page reached the solve stage', readTriggered, sawError);
    } else {
      check('[wiki] Read Page streamed a model answer', false, 'no answer within timeout');
    }
  } catch (err) {
    check('test harness ran without throwing', false, err && err.message);
    console.error(err);
  } finally {
    // The app refuses window-close (stays in the tray), so force a real quit.
    try { if (electronApp) await electronApp.evaluate(({ app }) => { app.isQuitting = true; app.quit(); }); } catch {}
    try { if (electronApp) { const p = electronApp.process(); if (p) p.kill('SIGKILL'); } } catch {}
    try { if (electronApp) await electronApp.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n==== RESULT: ${results.length - failed.length}/${results.length} checks passed ====`);
  if (failed.length) console.log('Failed: ' + failed.map((f) => f.name).join('; '));
  process.exit(failed.length === 0 ? 0 : 1);
})();
