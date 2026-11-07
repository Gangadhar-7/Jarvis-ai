// LLM providers adapted for Node.js/Electron
const fetch = require('node-fetch');

const SSE_LINE = /^data:\s*(.*)$/;

// Strip <think>...</think> reasoning blocks emitted by Groq thinking models
function stripThinkTags(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trimStart();
}

class LLMHttpError extends Error {
  constructor({ status, provider, model, body, retryAfterHeader }) {
    super(`${provider} HTTP ${status}: ${(body || "").slice(0, 300)}`);
    this.name = "LLMHttpError";
    this.status = status;
    this.provider = provider;
    this.model = model;
    this.body = body || "";
    this.retryAfterHeader = retryAfterHeader || "";
  }

  isRetryable() {
    if (this.status === 429 || this.status === 408) return true;
    if (this.status >= 500 && this.status < 600) return true;
    if (this.status === 0) return true;
    return false;
  }

  isAuthFailure() {
    return this.status === 401 || this.status === 403;
  }
}

// ─── Groq provider ────────────────────────────────────────────────────────────
class GroqProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://api.groq.com/openai/v1';
  }

  async *streamChat(messages, { model, temperature = 0.3, max_tokens, signal }) {
    const url = `${this.baseUrl}/chat/completions`;
    const payload = { model, messages, temperature, stream: true };
    if (max_tokens) payload.max_tokens = max_tokens;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'Groq', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }

    const reader = response.body;
    let buffer = '';
    let thinkBuffer = ''; // accumulate <think>…</think> across chunks

    for await (const chunk of reader) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const match = SSE_LINE.exec(line.trim());
        if (!match) continue;
        const data = match[1];
        if (data === '[DONE]') return;

        try {
          const json = JSON.parse(data);
          let delta = json.choices?.[0]?.delta?.content;
          if (!delta) continue;

          // Buffer and strip <think> reasoning blocks
          thinkBuffer += delta;
          // Once we've seen the closing tag, flush everything after it
          const closeIdx = thinkBuffer.indexOf('</think>');
          if (closeIdx !== -1) {
            const after = thinkBuffer.slice(closeIdx + '</think>'.length).trimStart();
            thinkBuffer = '';
            if (after) yield after;
          } else if (!thinkBuffer.includes('<think>')) {
            // No think tag at all - yield immediately
            yield thinkBuffer;
            thinkBuffer = '';
          }
          // else: inside <think> block, keep buffering
        } catch (e) {
          console.error('[Groq] Parse error:', e);
        }
      }
    }
    // Flush any remaining non-think content
    if (thinkBuffer && !thinkBuffer.includes('<think>')) {
      yield thinkBuffer;
    }
  }
}

// ─── OpenAI provider ──────────────────────────────────────────────────────────
class OpenAIProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://api.openai.com/v1';
  }

  async *streamChat(messages, { model, temperature = 0.3, max_tokens, signal }) {
    const url = `${this.baseUrl}/chat/completions`;
    const payload = { model, messages, temperature, stream: true };
    if (max_tokens) payload.max_tokens = max_tokens;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'OpenAI', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }

    const reader = response.body;
    let buffer = '';

    for await (const chunk of reader) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const match = SSE_LINE.exec(line.trim());
        if (!match) continue;
        const data = match[1];
        if (data === '[DONE]') return;
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch (e) {
          console.error('[OpenAI] Parse error:', e);
        }
      }
    }
  }
}

// Cerebras exposes an OpenAI-compatible streaming chat endpoint.
class CerebrasProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://api.cerebras.ai/v1';
  }

  async *streamChat(messages, { model, temperature = 0.2, max_tokens, signal }) {
    const payload = { model, messages, temperature, stream: true };
    if (model === 'gpt-oss-120b') payload.reasoning_effort = 'low';
    if (max_tokens) payload.max_completion_tokens = max_tokens;
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'X-Cerebras-Version-Patch': '2',
      },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'Cerebras', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const match = SSE_LINE.exec(line.trim());
        if (!match || match[1] === '[DONE]') continue;
        try {
          const delta = JSON.parse(match[1]).choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch (error) {
          console.error('[Cerebras] Parse error:', error);
        }
      }
    }
  }
}

// ─── OpenRouter provider ──────────────────────────────────────────────────────
class OpenRouterProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://openrouter.ai/api/v1';
  }

  async *streamChat(messages, { model, temperature = 0.3, max_tokens, signal }) {
    const url = `${this.baseUrl}/chat/completions`;
    const payload = { model, messages, temperature, stream: true };
    if (max_tokens) payload.max_tokens = max_tokens;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://system-monitor',
        'X-Title': 'System Monitor',
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'OpenRouter', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }

    const reader = response.body;
    let buffer = '';

    for await (const chunk of reader) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const match = SSE_LINE.exec(line.trim());
        if (!match) continue;
        const data = match[1];
        if (data === '[DONE]') return;
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch (e) {
          console.error('[OpenRouter] Parse error:', e);
        }
      }
    }
  }
}

// ─── Gemini provider ──────────────────────────────────────────────────────────
class GeminiProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://generativelanguage.googleapis.com/v1beta/models';
  }

  // Convert the generic OpenAI-style messages array into Gemini's content format.
  // Gemini does not support a "system" role; prepend it as a user turn.
  _formatMessages(messages) {
    const contents = [];
    for (const m of messages) {
      // Flatten role: Gemini only supports "user" and "model"
      const role = m.role === 'assistant' ? 'model' : 'user';

      // Build parts array
      const parts = [];
      if (typeof m.content === 'string') {
        parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part.type === 'text') {
            parts.push({ text: part.text });
          } else if (part.type === 'image_url') {
            const dataUrl = part.image_url.url || '';
            const base64 = dataUrl.includes('base64,') ? dataUrl.split('base64,')[1] : dataUrl;
            const mimeType = dataUrl.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';
            parts.push({ inlineData: { mimeType, data: base64 } });
          }
        }
      }

      if (parts.length > 0) {
        contents.push({ role, parts });
      }
    }
    return contents;
  }

  async *streamChat(messages, { model, temperature = 0.3, signal }) {
    const url = `${this.baseUrl}/${model}:streamGenerateContent?alt=sse&key=${this.apiKey}`;
    const contents = this._formatMessages(messages);

    const payload = {
      contents,
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
        maxOutputTokens: 900,
      },
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'Gemini', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }

    let buffer = '';
    for await (const chunk of response.body) {
      buffer += chunk.toString();
      // Parse line-by-line so both LF and CRLF SSE framing work.
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const rawLine of lines) {
        const match = SSE_LINE.exec(rawLine.trim());
        if (!match || match[1] === '[DONE]') continue;
        try {
          const data = JSON.parse(match[1]);
          const text = data.candidates?.[0]?.content?.parts
            ?.map(part => part.text || '')
            .join('') || '';
          if (text) yield text;
        } catch (error) {
          console.error('[Gemini] Parse error:', error);
        }
      }
    }
    // Gemini may omit a final newline when the response fits in one SSE event.
    const finalMatch = SSE_LINE.exec(buffer.trim());
    if (finalMatch && finalMatch[1] !== '[DONE]') {
      try {
        const data = JSON.parse(finalMatch[1]);
        const text = data.candidates?.[0]?.content?.parts
          ?.map(part => part.text || '')
          .join('') || '';
        if (text) yield text;
      } catch (error) {
        console.error('[Gemini] Final event parse error:', error);
      }
    }
  }
}

// ─── Anthropic provider ───────────────────────────────────────────────────────
class AnthropicProvider {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://api.anthropic.com/v1';
  }

  // Convert OpenAI-style messages into the Messages API shape: system is a
  // top-level field and images use base64 "source" blocks.
  _formatMessages(messages) {
    const system = [];
    const out = [];
    for (const m of messages) {
      if (m.role === 'system') {
        system.push(typeof m.content === 'string' ? m.content : m.content.map(p => p.text || '').join('\n'));
        continue;
      }
      let content;
      if (typeof m.content === 'string') {
        content = m.content;
      } else {
        content = [];
        for (const part of m.content) {
          if (part.type === 'text') {
            content.push({ type: 'text', text: part.text });
          } else if (part.type === 'image_url') {
            const dataUrl = part.image_url.url || '';
            const mediaType = (/^data:(image\/[a-z+.-]+);base64,/i.exec(dataUrl) || [])[1] || 'image/png';
            const data = dataUrl.includes('base64,') ? dataUrl.split('base64,')[1] : dataUrl;
            content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
          }
        }
      }
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      const last = out[out.length - 1];
      if (last && last.role === role) {
        // The API requires alternating roles; merge consecutive same-role turns.
        const toBlocks = (c) => typeof c === 'string' ? [{ type: 'text', text: c }] : c;
        last.content = [...toBlocks(last.content), ...toBlocks(content)];
      } else {
        out.push({ role, content });
      }
    }
    return { system: system.join('\n\n'), messages: out };
  }

  async *streamChat(messages, { model, temperature = 0.3, max_tokens = 1024, signal }) {
    const { system, messages: formatted } = this._formatMessages(messages);
    const payload = { model, max_tokens, stream: true, messages: formatted };
    // Claude 5 models reject `temperature`; only Haiku 4.x still accepts it.
    if (/haiku/i.test(model)) payload.temperature = temperature;
    if (system) payload.system = system;

    const response = await fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new LLMHttpError({ status: response.status, provider: 'Anthropic', model, body: text, retryAfterHeader: response.headers.get('retry-after') });
    }

    let buffer = '';
    for await (const chunk of response.body) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const match = SSE_LINE.exec(line.trim());
        if (!match || match[1] === '[DONE]') continue;
        try {
          const evt = JSON.parse(match[1]);
          if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta' && evt.delta.text) yield evt.delta.text;
          else if (evt.type === 'error') throw new Error(evt.error?.message || 'Anthropic stream error');
        } catch (error) {
          if (error.message && !(error instanceof SyntaxError)) throw error;
          console.error('[Anthropic] Parse error:', error);
        }
      }
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────
function createProvider(providerName, apiKey) {
  switch (providerName.toLowerCase()) {
    case 'anthropic': return new AnthropicProvider(apiKey);
    case 'cerebras': return new CerebrasProvider(apiKey);
    case 'groq': return new GroqProvider(apiKey);
    case 'openai': return new OpenAIProvider(apiKey);
    case 'openrouter': return new OpenRouterProvider(apiKey);
    case 'gemini': return new GeminiProvider(apiKey);
    default: throw new Error(`Unknown provider: ${providerName}`);
  }
}

// ─── Vision model helpers ─────────────────────────────────────────────────────
function getVisionModel(config) {
  const { apiKeys = {} } = config;

  // The second Cerebras key is dedicated to Gemma vision requests.
  if (Array.isArray(apiKeys.cerebras) && apiKeys.cerebras[1]) {
    return {
      provider: 'cerebras',
      apiKey: apiKeys.cerebras[1],
      model: 'gemma-4-31b',
    };
  }

  if (apiKeys.openai && apiKeys.openai.length > 0) {
    return {
      provider: 'openai',
      apiKey: Array.isArray(apiKeys.openai) ? apiKeys.openai[0] : apiKeys.openai,
      model: 'gpt-4o',
    };
  }

  // Prefer the direct Gemini endpoint over a proxy to reduce vision latency.
  if (apiKeys.gemini && apiKeys.gemini.length > 0) {
    return {
      provider: 'gemini',
      apiKey: Array.isArray(apiKeys.gemini) ? apiKeys.gemini[0] : apiKeys.gemini,
      model: 'gemini-3.5-flash-lite',
    };
  }

  if (apiKeys.openrouter && apiKeys.openrouter.length > 0) {
    return {
      provider: 'openrouter',
      apiKey: Array.isArray(apiKeys.openrouter) ? apiKeys.openrouter[0] : apiKeys.openrouter,
      model: 'google/gemini-2.5-flash',
    };
  }

  return null;
}

module.exports = {
  LLMHttpError,
  createProvider,
  getVisionModel,
};
