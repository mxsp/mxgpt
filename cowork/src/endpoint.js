'use strict';

/**
 * Multi-Provider LLM Endpoint Client for mx-Cowork:
 *
 *   1. Direct Ollama Endpoint (DEFAULT, Localhost / LAN)
 *      NDJSON streaming (/api/chat) with thinking calibration & queue priority headers.
 *   2. Self-hosted mx-GPT Server
 *      Cookie auth (/api/login), SSE streaming (/api/chat), ephemeral chat cleanup.
 *   3. OpenAI & OpenAI-Compatible Providers
 *      OpenAI, OpenRouter, Groq, Google Gemini (OpenAI compat), Mistral, LM Studio, Custom.
 *      Bearer auth, /models discovery, SSE /chat/completions streaming (content + reasoning_content).
 *   4. Anthropic Claude API
 *      Native /v1/messages SSE streaming with x-api-key & anthropic-version headers.
 */

const storage = require('./storage');

const USER_AGENT = 'Mozilla/5.0 (compatible; mx-Cowork/1.2)';

const PROVIDER_PRESETS = [
  {
    id: 'ollama',
    label: 'Local Ollama',
    badge: 'Default',
    endpointType: 'ollama',
    endpointUrl: 'http://127.0.0.1:11434',
    fastModel: '',
    smartModel: '',
    authMode: 'none',
    hint: 'Local or LAN Ollama server (default, no API key). Installed models are detected automatically.',
  },
  {
    id: 'mxgpt',
    label: 'mx-GPT Server',
    endpointType: 'mxgpt',
    endpointUrl: '',
    fastModel: '',
    smartModel: '',
    authMode: 'login',
    hint: 'Self-hosted mx-GPT server (user number + password login).',
  },
  {
    id: 'opencode_go',
    label: 'OpenCode Go',
    endpointType: 'openai',
    endpointUrl: 'https://opencode.ai/zen/go/v1',
    fastModel: 'glm-5.3-flash',
    smartModel: 'deepseek-v4.1-flash',
    authMode: 'apikey',
    hint: 'OpenCode Go OpenAI-compatible API (your own API key).',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    endpointType: 'openai',
    endpointUrl: 'https://api.openai.com/v1',
    fastModel: 'gpt-4o-mini',
    smartModel: 'gpt-4o',
    authMode: 'apikey',
    hint: 'Official OpenAI API. Uses your OpenAI API key.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    endpointType: 'anthropic',
    endpointUrl: 'https://api.anthropic.com',
    fastModel: 'claude-3-5-haiku-latest',
    smartModel: 'claude-sonnet-4-20250514',
    authMode: 'apikey',
    hint: 'Anthropic Claude native Messages API (Haiku for Fast workers, Sonnet for Smart).',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    endpointType: 'openai',
    endpointUrl: 'https://openrouter.ai/api/v1',
    fastModel: 'openai/gpt-4o-mini',
    smartModel: 'anthropic/claude-3.5-sonnet',
    authMode: 'apikey',
    hint: 'OpenRouter unified API — mix any Fast & Smart model across providers.',
  },
  {
    id: 'groq',
    label: 'Groq',
    endpointType: 'openai',
    endpointUrl: 'https://api.groq.com/openai/v1',
    fastModel: 'llama-3.1-8b-instant',
    smartModel: 'llama-3.3-70b-versatile',
    authMode: 'apikey',
    hint: 'Ultra-fast Groq inference (Llama 3.1 8B Fast + Llama 3.3 70B Smart).',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    endpointType: 'openai',
    endpointUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    fastModel: 'gemini-2.5-flash',
    smartModel: 'gemini-2.5-pro',
    authMode: 'apikey',
    hint: 'Google Gemini via its OpenAI-compatible endpoint (AI Studio API key).',
  },
  {
    id: 'mistral',
    label: 'Mistral',
    endpointType: 'openai',
    endpointUrl: 'https://api.mistral.ai/v1',
    fastModel: 'mistral-small-latest',
    smartModel: 'mistral-large-latest',
    authMode: 'apikey',
    hint: 'Mistral AI API (Mistral Small Fast + Mistral Large Smart).',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    endpointType: 'openai',
    endpointUrl: 'http://127.0.0.1:1234/v1',
    fastModel: 'local-model',
    smartModel: 'local-model',
    authMode: 'apikey-optional',
    hint: 'Local LM Studio / llama.cpp / vLLM OpenAI-compatible server.',
  },
  {
    id: 'custom_openai',
    label: 'Custom OpenAI-Compat',
    endpointType: 'openai',
    endpointUrl: 'https://api.example.com/v1',
    fastModel: '',
    smartModel: '',
    authMode: 'apikey-optional',
    hint: 'Any OpenAI-compatible API endpoint (Together, DeepSeek, LiteLLM, vLLM, etc.).',
  },
];

let sessionCookie = '';
let sessionKey = ''; // endpointUrl + username

function cookieHeaderFromRes(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const pairs = [];
  for (const raw of setCookies) {
    const first = String(raw || '').split(';')[0].trim();
    if (first && first.includes('=')) pairs.push(first);
  }
  return pairs.join('; ');
}

function resetSession() {
  sessionCookie = '';
  sessionKey = '';
}

function normalizeOpenAIBase(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/i, '');
  return u;
}

function normalizeAnthropicBase(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  u = u.replace(/\/v1\/messages$/i, '').replace(/\/v1$/i, '');
  return u;
}

async function ensureMxgptAuth(cfg, force = false) {
  const key = `${cfg.endpointUrl}|${cfg.username}`;
  if (!force && sessionCookie && sessionKey === key) return sessionCookie;
  const isPasswordless = /^[^@\s]+@grimm\.durag\.com$/i.test(String(cfg.username || '').trim());
  if (!cfg.username || (!cfg.password && !isPasswordless)) {
    // Some local/LAN mx-GPT instances have AUTH_REQUIRED=0, try unauthenticated first
    const probe = await fetch(`${cfg.endpointUrl}/api/models`, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    if (probe.ok) {
      sessionCookie = '';
      sessionKey = key;
      return '';
    }
    throw new Error(`Sign-in required: open Settings and enter your ${cfg.endpointUrl} email/username and password.`);
  }

  const res = await fetch(`${cfg.endpointUrl}/api/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
    },
    body: JSON.stringify({ username: cfg.username, password: cfg.password }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    let msg = `Login failed (HTTP ${res.status})`;
    try {
      const d = await res.json();
      if (d?.error) msg = d.error;
    } catch {}
    throw new Error(msg);
  }
  const cookie = cookieHeaderFromRes(res);
  sessionCookie = cookie;
  sessionKey = key;
  return cookie;
}

async function mxgptFetch(cfg, reqPath, opts = {}, retryAuth = true) {
  const cookie = await ensureMxgptAuth(cfg, false);
  const headers = {
    'user-agent': USER_AGENT,
    ...(opts.headers || {}),
  };
  if (cookie) headers.cookie = cookie;

  const res = await fetch(`${cfg.endpointUrl}${reqPath}`, { ...opts, headers });
  const isPwless = /^[^@\s]+@grimm\.durag\.com$/i.test(String(cfg.username || '').trim());
  if (res.status === 401 && retryAuth && cfg.username && (cfg.password || isPwless)) {
    await ensureMxgptAuth(cfg, true);
    return mxgptFetch(cfg, reqPath, opts, false);
  }
  return res;
}

function resolveInklingThink(model, think) {
  const isInkling = /^inkling/i.test(String(model || ''));
  if (!isInkling) {
    if (think === 'off' || think === false) return false;
    if (['low', 'medium', 'high', 'max'].includes(think)) return think;
    return false;
  }
  // Inkling 2 Mini's native minimal avoids the hidden-thinking stall on false/none
  if (think === 'off' || think === false || think === 'low' || think === 'minimal') return 'minimal';
  if (think === 'medium') return 'low';
  if (think === 'high' || think === 'max') return think;
  return 'minimal';
}

function openAIHeaders(cfg) {
  const h = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
  };
  if (cfg.apiKey) h.authorization = `Bearer ${cfg.apiKey}`;
  if (/opencode\.ai|\/opencode\/v1/i.test(cfg.endpointUrl || '')) {
    h['x-opencode-session'] = `mxcw-${Date.now().toString(36)}`;
  }
  if (/openrouter\.ai/i.test(cfg.endpointUrl || '')) {
    h['HTTP-Referer'] = 'https://github.com/mxsp/mxgpt';
    h['X-Title'] = 'mx-Cowork';
  }
  return h;
}

function anthropicHeaders(cfg) {
  const h = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    'anthropic-version': '2023-06-01',
  };
  if (cfg.apiKey) {
    h['x-api-key'] = cfg.apiKey;
    if (/opencode\.ai|\/opencode\/v1/i.test(cfg.endpointUrl || '')) {
      h.authorization = `Bearer ${cfg.apiKey}`;
    }
  }
  if (/opencode\.ai|\/opencode\/v1/i.test(cfg.endpointUrl || '')) {
    h['x-opencode-session'] = `mxcw-${Date.now().toString(36)}`;
  }
  return h;
}

async function testConnection(overrideCfg = null) {
  const saved = storage.getSettings();
  const cfg = { ...saved, ...(overrideCfg || {}) };
  if (overrideCfg?.password === '__KEEP__') cfg.password = saved.password;
  if (overrideCfg?.apiKey === '__KEEP__') cfg.apiKey = saved.apiKey;
  if (!cfg.endpointUrl) throw new Error('Endpoint URL is required');
  cfg.endpointUrl = String(cfg.endpointUrl).trim().replace(/\/+$/, '');

  const t0 = Date.now();

  if (cfg.endpointType === 'ollama') {
    const res = await fetch(`${cfg.endpointUrl}/api/tags`, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    const models = (data.models || []).map((m) => ({
      name: m.name,
      params: m.details?.parameter_size || '',
      size: m.size || 0,
    }));
    return {
      ok: true,
      endpointType: 'ollama',
      endpointUrl: cfg.endpointUrl,
      latencyMs: Date.now() - t0,
      models,
    };
  }

  if (cfg.endpointType === 'openai') {
    const base = normalizeOpenAIBase(cfg.endpointUrl);
    const res = await fetch(`${base}/models`, {
      headers: openAIHeaders(cfg),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => '')).slice(0, 240);
      throw new Error(`OpenAI-compatible HTTP ${res.status}: ${txt || res.statusText}`);
    }
    const data = await res.json();
    const rawList = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    const models = rawList
      .map((m) => ({
        name: m.id || m.name || '',
        displayName: m.name || m.id || '',
      }))
      .filter((m) => m.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      ok: true,
      endpointType: 'openai',
      endpointUrl: base,
      latencyMs: Date.now() - t0,
      models,
    };
  }

  if (cfg.endpointType === 'anthropic') {
    if (!cfg.apiKey) throw new Error('Anthropic API key is required');
    const base = normalizeAnthropicBase(cfg.endpointUrl || 'https://api.anthropic.com');
    const res = await fetch(`${base}/v1/models?limit=40`, {
      headers: anthropicHeaders(cfg),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => '')).slice(0, 240);
      throw new Error(`Anthropic HTTP ${res.status}: ${txt || res.statusText}`);
    }
    const data = await res.json();
    const models = (data.data || []).map((m) => ({
      name: m.id,
      displayName: m.display_name || m.id,
    }));
    return {
      ok: true,
      endpointType: 'anthropic',
      endpointUrl: base,
      latencyMs: Date.now() - t0,
      models,
    };
  }

  // mx-GPT server endpoint
  resetSession();
  const res = await mxgptFetch(cfg, '/api/models', { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    const txt = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`mx-GPT HTTP ${res.status}: ${txt || res.statusText}`);
  }
  const data = await res.json();
  const overboost = Boolean(saved.overboostEnabled);
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const isFyreFlyGo = (m) => m.badge === 'FyreFly Go' || m.badgeKind === 'go' || m.providerId === 'opencode-go' || /^(?:prov:)?opencode-go\//i.test(m.name || '');
  const isNebius = (m) => /nebius/i.test(m.providerId || '') || /nebius/i.test(m.name || '') || /eu-west2/i.test(m.badge || m.region || '');
  const isLocal = (m) => m.badge === 'FyreFlyL' || m.badgeKind === 'local' || !m.cloud;
  const visibleModels = overboost
    ? rawModels.filter((m) => isLocal(m) || isNebius(m) || isFyreFlyGo(m))
    : rawModels.filter((m) => isLocal(m) || isNebius(m));
  return {
    ok: true,
    endpointType: 'mxgpt',
    endpointUrl: cfg.endpointUrl,
    latencyMs: Date.now() - t0,
    overboost,
    models: visibleModels.map((m) => ({
      name: m.name,
      displayName: m.displayName || m.name,
      mode: m.mode || '',
      params: m.params || '',
      providerId: m.providerId || '',
      providerName: isFyreFlyGo(m) ? 'Go' : (m.providerName || ''),
      region: m.region || '',
      badge: isFyreFlyGo(m) ? 'Go' : neutralBadge(m),
      badgeKind: isFyreFlyGo(m) ? 'go' : (m.badgeKind || (m.cloud ? 'region' : 'local')),
      tierBadge: m.tierBadge || '',
      cloud: Boolean(m.cloud),
    })),
  };
}

// Strip server-side vendor branding from model badges ("FyreFlyL" → "Local", "FyreFly(eu-west2)" → "eu-west2").
function neutralBadge(m) {
  const raw = String(m.badge || '').trim();
  if (!raw) return m.cloud ? (m.region || m.providerName || 'Cloud') : 'Local';
  if (/^fyrefly\s*l$/i.test(raw) || /^fyreflyl$/i.test(raw)) return 'Local';
  const inner = raw.match(/^fyrefly\s*\(([^)]+)\)$/i);
  if (inner) return inner[1];
  return raw.replace(/fyrefly\s*/ig, '').trim() || (m.cloud ? 'Cloud' : 'Local');
}

/**
 * Run a single completion turn against the configured provider
 * (Ollama default, mx-GPT server, OpenAI-compatible, or Anthropic).
 */
const MAX_CONTEXT_TOKENS = 262144; // Hard 256k context cap across ALL providers
const RESERVED_OUTPUT_TOKENS = 8192;

function estimateTextTokens(val) {
  if (!val) return 0;
  if (typeof val === 'string') return Math.ceil(val.length / 3.8);
  try { return Math.ceil(JSON.stringify(val).length / 3.8); } catch { return 0; }
}

/**
 * Enforces a hard 256k token context cap regardless of provider (Ollama,
 * OpenAI-compatible, Anthropic, mx-GPT). Preserves systemPrompt (capped at 32k)
 * and packs the newest messages first, trimming older turns when needed.
 */
function enforceMaxContext(systemPrompt = '', messages = [], maxTokens = MAX_CONTEXT_TOKENS) {
  const cap = Math.min(MAX_CONTEXT_TOKENS, Math.max(4096, Number(maxTokens) || MAX_CONTEXT_TOKENS));
  const inputBudget = Math.max(2048, cap - RESERVED_OUTPUT_TOKENS);

  let sys = String(systemPrompt || '');
  const maxSysChars = Math.floor(32768 * 3.8);
  if (sys.length > maxSysChars) {
    sys = `${sys.slice(0, maxSysChars)}\n...[system prompt truncated to stay within 256k context cap]`;
  }
  let remaining = inputBudget - estimateTextTokens(sys);

  const src = Array.isArray(messages) ? messages : [];
  const keptRev = [];
  let trimmedCount = 0;

  for (let i = src.length - 1; i >= 0; i--) {
    const m = src[i];
    if (!m) continue;
    const cost = estimateTextTokens(m.content) + estimateTextTokens(m.tool_calls) + 8;
    if (cost <= remaining) {
      keptRev.push(m);
      remaining -= cost;
    } else if (keptRev.length === 0 && typeof m.content === 'string') {
      // Always keep at least the latest message, truncated to fit remaining budget
      const maxChars = Math.max(2000, Math.floor(remaining * 3.6));
      keptRev.push({
        ...m,
        content: `${m.content.slice(0, maxChars)}\n...[truncated to enforce 256k max context limit]`,
      });
      remaining = 0;
    } else {
      trimmedCount++;
    }
  }

  const kept = keptRev.reverse();
  if (trimmedCount > 0) {
    kept.unshift({
      role: 'system',
      content: `[Context capped at 256k tokens: ${trimmedCount} earlier message(s) omitted]`,
    });
  }
  return { systemPrompt: sys, messages: kept, trimmedCount };
}

/**
 * Streams tokens via onEvent({ type: 'queue'|'thinking'|'text', ... }).
 */
async function chatCompletion({
  tier = 'fast', // 'fast' | 'smart'
  model = '',
  systemPrompt = '',
  messages = [],
  images = [],
  tools = [],
  toolChoice = 'auto',
  think = 'off',
  priority = '',
  signal,
  onEvent,
}) {
  const cfg = storage.getSettings();
  const chosenModel = model || (tier === 'smart' ? cfg.smartModel : cfg.fastModel);
  const effectivePriority = priority || (tier === 'fast' ? 'fast' : 'smart');
  const cleanImages = Array.isArray(images)
    ? images.filter((i) => i && i.data).slice(0, 4)
    : [];
  const capped = enforceMaxContext(systemPrompt, messages, MAX_CONTEXT_TOKENS);
  systemPrompt = capped.systemPrompt;
  messages = capped.messages;

  if (cfg.endpointType === 'ollama') {
    return chatViaOllama(cfg, {
      model: chosenModel,
      systemPrompt,
      messages,
      images: cleanImages,
      tools,
      think,
      priority: effectivePriority,
      signal,
      onEvent,
    });
  }
  if (cfg.endpointType === 'openai') {
    // OpenCode Go routes MiniMax models through Anthropic-compatible /v1/messages
    const isOpencodeGo = /opencode\.ai\/zen\/go/i.test(cfg.endpointUrl || '');
    if (isOpencodeGo && /^minimax/i.test(chosenModel)) {
      const goBase = String(cfg.endpointUrl).replace(/\/v1\/?$/, '');
      return chatViaAnthropic({ ...cfg, endpointUrl: goBase }, {
        model: chosenModel,
        systemPrompt,
        messages,
        images: cleanImages,
        think,
        signal,
        onEvent,
      });
    }
    return chatViaOpenAI(cfg, {
      model: chosenModel,
      systemPrompt,
      messages,
      images: cleanImages,
      tools,
      toolChoice,
      think,
      signal,
      onEvent,
    });
  }
  if (cfg.endpointType === 'anthropic') {
    return chatViaAnthropic(cfg, {
      model: chosenModel,
      systemPrompt,
      messages,
      images: cleanImages,
      think,
      signal,
      onEvent,
    });
  }
  // Models managed on the server (prov:<id>/<model> or opencode-go/<model>) route through the mx-GPT server's unified proxy
  if (/^(?:prov:|opencode-go\/)/i.test(chosenModel)) {
    return chatViaMxgptUnifiedProxy(cfg, {
      model: chosenModel,
      systemPrompt,
      messages,
      images: cleanImages,
      tools,
      toolChoice,
      think,
      signal,
      onEvent,
    });
  }
  return chatViaMxgpt(cfg, {
    model: chosenModel,
    systemPrompt,
    messages,
    images: cleanImages,
    think,
    signal,
    onEvent,
  }).catch(async (err) => {
    // Ollama's XML parser occasionally throws HTTP 500 "XML syntax error ... unexpected EOF" on certain templates; retry once cleanly with think='off'
    if (/XML syntax error|unexpected EOF/i.test(err?.message || '') && !signal?.aborted) {
      return chatViaMxgpt(cfg, {
        model: chosenModel,
        systemPrompt: String(systemPrompt || '').replace(/<\/?[a-zA-Z_][a-zA-Z0-9_-]*>/g, ''),
        messages,
        images: cleanImages,
        think: 'off',
        signal,
        onEvent,
      });
    }
    throw err;
  });
}

function safeParseToolArgs(raw) {
  const s = String(raw || '').trim();
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(s.slice(start, end + 1));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {}
  }
  return {};
}

function sanitizeToolCallsArray(toolCalls) {
  return (Array.isArray(toolCalls) ? toolCalls : [])
    .filter((tc) => tc && tc.function && tc.function.name)
    .map((tc, idx) => {
      let argStr = typeof tc.function.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function.arguments || {});
      try {
        JSON.parse(argStr);
      } catch {
        argStr = JSON.stringify(safeParseToolArgs(argStr));
      }
      return {
        id: String(tc.id || `call_san_${idx}`),
        type: 'function',
        function: {
          name: String(tc.function.name),
          arguments: argStr,
        },
      };
    });
}

function flattenToolMessages(fullMsgs) {
  return (Array.isArray(fullMsgs) ? fullMsgs : []).map((m) => {
    if (m.role === 'tool') {
      return { role: 'user', content: `[Tool result]\n${String(m.content || '(done)')}` };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const names = m.tool_calls.map((tc) => tc.function?.name || 'tool').join(', ');
      return { role: 'assistant', content: [m.content || '', `[Called tools: ${names}]`].filter(Boolean).join('\n') };
    }
    return m;
  });
}

function buildOpenAIMessages(systemPrompt, messages, images = []) {
  const fullMsgs = [];
  if (systemPrompt) fullMsgs.push({ role: 'system', content: systemPrompt });
  let pendingToolIds = new Set();

  messages.forEach((m, idx) => {
    // Preserve native assistant tool_calls and role:'tool' turns verbatim for multi-step OpenAI / OpenCode Go agents!
    if (m.role === 'tool' && m.tool_call_id) {
      const tid = String(m.tool_call_id);
      if (pendingToolIds.has(tid)) {
        pendingToolIds.delete(tid);
        fullMsgs.push({
          role: 'tool',
          tool_call_id: tid,
          content: String(m.content || ''),
        });
      }
      return;
    }
    // If previous assistant had tool_calls with missing tool results, close them cleanly before next turn
    if (pendingToolIds.size > 0) {
      for (const tid of pendingToolIds) {
        fullMsgs.push({ role: 'tool', tool_call_id: tid, content: '(completed)' });
      }
      pendingToolIds = new Set();
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const cleanCalls = sanitizeToolCallsArray(m.tool_calls);
      if (cleanCalls.length) {
        pendingToolIds = new Set(cleanCalls.map((c) => c.id));
        fullMsgs.push({
          role: 'assistant',
          content: m.content ? String(m.content) : null,
          tool_calls: cleanCalls,
        });
        return;
      }
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const isLastUser = idx === messages.length - 1 && role === 'user' && images.length > 0;
    if (isLastUser) {
      fullMsgs.push({
        role,
        content: [
          { type: 'text', text: String(m.content || '') },
          ...images.map((im) => ({
            type: 'image_url',
            image_url: { url: `data:${im.mimeType || 'image/png'};base64,${im.data}` },
          })),
        ],
      });
    } else {
      fullMsgs.push({ role, content: String(m.content || '') });
    }
  });

  if (pendingToolIds.size > 0) {
    for (const tid of pendingToolIds) {
      fullMsgs.push({ role: 'tool', tool_call_id: tid, content: '(completed)' });
    }
  }
  return fullMsgs;
}

async function chatViaOpenAI(cfg, { model, systemPrompt, messages, images = [], tools = [], toolChoice = 'auto', think = 'off', signal, onEvent }) {
  const base = normalizeOpenAIBase(cfg.endpointUrl);
  const fullMsgs = buildOpenAIMessages(systemPrompt, messages, images);

  const body = {
    model,
    messages: fullMsgs,
    stream: true,
    temperature: 0.4,
  };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }
  if (think && think !== 'off') {
    body.reasoning_effort = think === 'max' ? 'high' : think;
  }

  const t0 = Date.now();
  let firstTokenAt = 0;
  let res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: openAIHeaders(cfg),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok && (res.status === 400 || res.status === 422) && (body.reasoning_effort || body.tools)) {
    const retryBody = { ...body };
    delete retryBody.reasoning_effort;
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: openAIHeaders(cfg),
      body: JSON.stringify(retryBody),
      signal,
    });
    if (!res.ok && (res.status === 400 || res.status === 422) && retryBody.tools) {
      delete retryBody.tools;
      delete retryBody.tool_choice;
      retryBody.messages = flattenToolMessages(retryBody.messages);
      res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: openAIHeaders(cfg),
        body: JSON.stringify(retryBody),
        signal,
      });
    }
  }
  if (!res.ok) {
    const errTxt = (await res.text().catch(() => '')).slice(0, 350);
    throw new Error(`Provider HTTP ${res.status}: ${errTxt || res.statusText}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  const rawToolCalls = [];
  let promptTokens = 0;
  let evalTokens = 0;
  let chunks = 0;
  let doneReason = 'stop';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    if (obj.error) {
      throw new Error(obj.error.message || JSON.stringify(obj.error));
    }
    if (obj.choices?.[0]?.finish_reason) {
      doneReason = String(obj.choices[0].finish_reason);
    }
    const delta = obj.choices?.[0]?.delta || obj.choices?.[0]?.message || {};
    const rDelta = delta.reasoning_content || delta.reasoning || delta.thinking || '';
    if (rDelta) {
      if (!firstTokenAt) firstTokenAt = Date.now();
      thinking += rDelta;
      chunks++;
      onEvent?.({ type: 'thinking', delta: rDelta });
    }
    if (delta.content) {
      if (!firstTokenAt) firstTokenAt = Date.now();
      content += delta.content;
      chunks++;
      onEvent?.({ type: 'text', delta: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [i, tc] of delta.tool_calls.entries()) {
        const idx = tc.index ?? i;
        rawToolCalls[idx] = rawToolCalls[idx] || { id: '', name: '', arguments: '' };
        if (tc.id) rawToolCalls[idx].id = tc.id;
        if (tc.function?.name) rawToolCalls[idx].name += tc.function.name;
        if (tc.function?.arguments) rawToolCalls[idx].arguments += tc.function.arguments;
      }
      if (!firstTokenAt) firstTokenAt = Date.now();
      chunks++;
    }
    if (obj.usage) {
      promptTokens = obj.usage.prompt_tokens || promptTokens;
      evalTokens = obj.usage.completion_tokens || evalTokens;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) handleLine(buf);

  const toolCalls = rawToolCalls.filter((c) => c && c.name).map((c, i) => {
    return { id: c.id || `tc_${Date.now().toString(36)}_${i}`, name: c.name, args: safeParseToolArgs(c.arguments) };
  });

  const elapsedMs = Date.now() - t0;
  const genSec = Math.max(0.05, (Date.now() - (firstTokenAt || t0)) / 1000);
  const estTokens = evalTokens || Math.max(chunks, Math.round((content.length + thinking.length) / 4));
  const tokensPerSec = estTokens > 0 ? Number((estTokens / genSec).toFixed(1)) : 0;

  return {
    content: content.trim(),
    thinking: thinking.trim(),
    toolCalls,
    doneReason,
    model,
    elapsedMs,
    usage: { promptTokens, evalTokens: estTokens, tokensPerSec },
  };
}

async function chatViaAnthropic(cfg, { model, systemPrompt, messages, images = [], signal, onEvent }) {
  if (!cfg.apiKey) throw new Error('Anthropic API key is required (open Settings).');
  const base = normalizeAnthropicBase(cfg.endpointUrl || 'https://api.anthropic.com');

  // Anthropic requires strictly alternating user/assistant messages starting with user
  const cleanMsgs = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const text = String(m.content || '').trim();
    if (!text) continue;
    if (cleanMsgs.length && cleanMsgs[cleanMsgs.length - 1].role === role) {
      cleanMsgs[cleanMsgs.length - 1].content += '\n\n' + text;
    } else {
      cleanMsgs.push({ role, content: text });
    }
  }
  if (!cleanMsgs.length || cleanMsgs[0].role !== 'user') {
    cleanMsgs.unshift({ role: 'user', content: 'Hello.' });
  }
  if (images.length && cleanMsgs[cleanMsgs.length - 1].role === 'user') {
    const last = cleanMsgs[cleanMsgs.length - 1];
    last.content = [
      ...images.map((im) => ({
        type: 'image',
        source: { type: 'base64', media_type: im.mimeType || 'image/png', data: im.data },
      })),
      { type: 'text', text: String(last.content || '') },
    ];
  }

  const body = {
    model,
    max_tokens: 4096,
    stream: true,
    messages: cleanMsgs,
  };
  if (systemPrompt) body.system = systemPrompt;

  const t0 = Date.now();
  let firstTokenAt = 0;
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: anthropicHeaders(cfg),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errTxt = (await res.text().catch(() => '')).slice(0, 350);
    throw new Error(`Anthropic HTTP ${res.status}: ${errTxt || res.statusText}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  let promptTokens = 0;
  let evalTokens = 0;

  const handleBlock = (raw) => {
    let evName = '';
    const dataLines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let obj;
    try { obj = JSON.parse(dataLines.join('\n')); } catch { return; }

    if (evName === 'error' || obj.type === 'error') {
      throw new Error(obj.error?.message || 'Anthropic stream error');
    }
    if (obj.type === 'message_start' && obj.message?.usage) {
      promptTokens = obj.message.usage.input_tokens || promptTokens;
    } else if (obj.type === 'content_block_delta') {
      const d = obj.delta || {};
      if (d.type === 'thinking_delta' && d.thinking) {
        if (!firstTokenAt) firstTokenAt = Date.now();
        thinking += d.thinking;
        onEvent?.({ type: 'thinking', delta: d.thinking });
      } else if (d.type === 'text_delta' && d.text) {
        if (!firstTokenAt) firstTokenAt = Date.now();
        content += d.text;
        onEvent?.({ type: 'text', delta: d.text });
      }
    } else if (obj.type === 'message_delta' && obj.usage) {
      evalTokens = obj.usage.output_tokens || evalTokens;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      handleBlock(buf.slice(0, sep));
      buf = buf.slice(sep + 2);
    }
  }
  if (buf.trim()) handleBlock(buf);

  const elapsedMs = Date.now() - t0;
  const genSec = Math.max(0.05, (Date.now() - (firstTokenAt || t0)) / 1000);
  const estTokens = evalTokens || Math.round((content.length + thinking.length) / 4);
  const tokensPerSec = estTokens > 0 ? Number((estTokens / genSec).toFixed(1)) : 0;

  return {
    content: content.trim(),
    thinking: thinking.trim(),
    model,
    elapsedMs,
    usage: { promptTokens, evalTokens: estTokens, tokensPerSec },
  };
}

const OLLAMA_NO_TOOLS_MODELS = new Set();

function modelRejectsNativeTools(model) {
  return OLLAMA_NO_TOOLS_MODELS.has(String(model || '').trim().toLowerCase());
}

function createThinkSplitter(onChunk) {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  let inThink = false;
  let pending = '';
  let trimAfterClose = false;

  const emit = (type, text) => {
    if (!text) return;
    if (type === 'text' && trimAfterClose) {
      text = text.replace(/^\s+/, '');
      if (!text) return;
      trimAfterClose = false;
    }
    onChunk(type, text);
  };

  function partialSuffixLen(str, tag) {
    const max = Math.min(str.length, tag.length - 1);
    for (let len = max; len > 0; len--) {
      if (str.endsWith(tag.slice(0, len))) return len;
    }
    return 0;
  }

  return {
    push(chunk) {
      if (!chunk) return;
      pending += chunk;
      while (pending.length) {
        if (!inThink) {
          const idx = pending.indexOf(OPEN);
          if (idx >= 0) {
            if (idx > 0) emit('text', pending.slice(0, idx));
            pending = pending.slice(idx + OPEN.length);
            inThink = true;
            continue;
          }
          const keep = partialSuffixLen(pending, OPEN);
          const safe = pending.slice(0, pending.length - keep);
          if (safe) emit('text', safe);
          pending = pending.slice(pending.length - keep);
          return;
        }
        const closeIdx = pending.indexOf(CLOSE);
        if (closeIdx >= 0) {
          if (closeIdx > 0) emit('thinking', pending.slice(0, closeIdx));
          pending = pending.slice(closeIdx + CLOSE.length);
          inThink = false;
          trimAfterClose = true;
          continue;
        }
        const keep = partialSuffixLen(pending, CLOSE);
        const safe = pending.slice(0, pending.length - keep);
        if (safe) emit('thinking', safe);
        pending = pending.slice(pending.length - keep);
        return;
      }
    },
    flush() {
      if (!pending) return;
      emit(inThink ? 'thinking' : 'text', pending);
      pending = '';
    },
  };
}

function buildOllamaMessages(systemPrompt, messages, images = []) {
  const fullMsgs = [];
  if (systemPrompt) fullMsgs.push({ role: 'system', content: systemPrompt });
  messages.forEach((m, idx) => {
    if (!m) return;
    if (m.role === 'tool') {
      fullMsgs.push({
        role: 'tool',
        content: String(m.content || '(done)'),
      });
      return;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ollamaCalls = m.tool_calls
        .filter((tc) => tc && tc.function && tc.function.name)
        .map((tc) => ({
          function: {
            name: String(tc.function.name),
            arguments: typeof tc.function.arguments === 'string'
              ? safeParseToolArgs(tc.function.arguments)
              : (tc.function.arguments && typeof tc.function.arguments === 'object' ? tc.function.arguments : {}),
          },
        }));
      if (ollamaCalls.length) {
        fullMsgs.push({
          role: 'assistant',
          content: String(m.content || ''),
          tool_calls: ollamaCalls,
        });
        return;
      }
    }
    const item = { role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') };
    if (idx === messages.length - 1 && item.role === 'user' && images.length > 0) {
      item.images = images.map((im) => im.data);
    }
    fullMsgs.push(item);
  });
  return fullMsgs;
}

async function chatViaOllama(cfg, { model, systemPrompt, messages, images = [], tools = [], think, priority, signal, onEvent }) {
  const modelKey = String(model || '').trim().toLowerCase();
  const useTools = Array.isArray(tools) && tools.length > 0 && !OLLAMA_NO_TOOLS_MODELS.has(modelKey);
  const fullMsgs = useTools
    ? buildOllamaMessages(systemPrompt, messages, images)
    : flattenToolMessages(buildOllamaMessages(systemPrompt, messages, images));

  const body = {
    model,
    messages: fullMsgs,
    stream: true,
    keep_alive: -1,
    think: resolveInklingThink(model, think),
    options: {
      num_ctx: 32768,
      num_predict: 8192,
      temperature: 0.4,
    },
  };
  if (useTools) {
    body.tools = tools;
  }

  const headers = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    'x-mx-queue-events': '1',
    'x-mx-user': cfg.username || 'cowork',
    'x-mx-priority': priority,
  };

  const doPost = (payload) => fetch(`${cfg.endpointUrl}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  });

  const t0 = Date.now();
  let res = await doPost(body);
  if (!res.ok && (res.status === 400 || res.status === 422)) {
    const errTxt = (await res.text().catch(() => '')).slice(0, 400);
    const retryBody = { ...body };
    let shouldRetry = false;
    if (/does not support tools|tool/i.test(errTxt) && retryBody.tools) {
      OLLAMA_NO_TOOLS_MODELS.add(modelKey);
      delete retryBody.tools;
      retryBody.messages = flattenToolMessages(retryBody.messages);
      shouldRetry = true;
    }
    if (/think/i.test(errTxt) && retryBody.think !== undefined) {
      if (typeof retryBody.think === 'string') retryBody.think = true;
      else delete retryBody.think;
      shouldRetry = true;
    }
    if (shouldRetry) {
      res = await doPost(retryBody);
      if (!res.ok && (res.status === 400 || res.status === 422) && retryBody.think !== undefined) {
        const errTxt2 = (await res.text().catch(() => '')).slice(0, 400);
        if (/think/i.test(errTxt2)) {
          delete retryBody.think;
          res = await doPost(retryBody);
        } else {
          throw new Error(`Ollama HTTP ${res.status}: ${errTxt2}`);
        }
      }
    } else {
      throw new Error(`Ollama HTTP ${res.status}: ${errTxt}`);
    }
  }
  if (!res.ok) {
    const errTxt = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`Ollama HTTP ${res.status}: ${errTxt}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  const rawToolCalls = [];
  let evalTokens = 0;
  let promptTokens = 0;
  let tokensPerSec = 0;
  let doneReason = 'stop';

  const splitter = createThinkSplitter((type, delta) => {
    if (type === 'thinking') {
      thinking += delta;
      onEvent?.({ type: 'thinking', delta });
    } else {
      content += delta;
      onEvent?.({ type: 'text', delta });
    }
  });

  const processLine = (line) => {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj._mx_queue) {
      onEvent?.({ type: 'queue', ...obj._mx_queue });
      return;
    }
    if (obj.error) throw new Error(obj.error);
    const msg = obj.message || {};
    if (msg.thinking) {
      thinking += msg.thinking;
      onEvent?.({ type: 'thinking', delta: msg.thinking });
    }
    if (msg.content) {
      splitter.push(msg.content);
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      for (const tc of msg.tool_calls) {
        const fnName = tc?.function?.name || tc?.name || '';
        if (!fnName) continue;
        const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? {};
        const args = typeof rawArgs === 'string'
          ? safeParseToolArgs(rawArgs)
          : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
        rawToolCalls.push({
          id: tc.id || `tc_ol_${Date.now().toString(36)}_${rawToolCalls.length}`,
          name: String(fnName),
          args,
        });
      }
    }
    if (obj.done) {
      if (obj.done_reason) doneReason = String(obj.done_reason);
      evalTokens = obj.eval_count || 0;
      promptTokens = obj.prompt_eval_count || 0;
      const dur = (obj.eval_duration || 0) / 1e9;
      if (evalTokens && dur > 0) tokensPerSec = Number((evalTokens / dur).toFixed(1));
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      processLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) processLine(buf);
  splitter.flush();

  return {
    content: content.trim(),
    thinking: thinking.trim(),
    toolCalls: rawToolCalls,
    doneReason,
    model,
    elapsedMs: Date.now() - t0,
    usage: { promptTokens, evalTokens, tokensPerSec },
  };
}

async function chatViaMxgptUnifiedProxy(cfg, { model, systemPrompt, messages, images = [], tools = [], toolChoice = 'auto', think = 'off', signal, onEvent }) {
  const fullMsgs = buildOpenAIMessages(systemPrompt, messages, images);
  const body = {
    model,
    messages: fullMsgs,
    stream: true,
    temperature: 0.4,
  };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }
  if (think && think !== 'off') {
    body.reasoning_effort = think === 'max' ? 'high' : think;
  }

  const t0 = Date.now();
  const doPost = (payload) => mxgptFetch(cfg, '/api/proxy/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });

  let res = await doPost(body);
  if (!res.ok && (res.status === 400 || res.status === 422) && (body.reasoning_effort || body.tools)) {
    const retryBody = { ...body };
    delete retryBody.reasoning_effort;
    res = await doPost(retryBody);
    if (!res.ok && (res.status === 400 || res.status === 422) && retryBody.tools) {
      delete retryBody.tools;
      delete retryBody.tool_choice;
      retryBody.messages = flattenToolMessages(retryBody.messages);
      res = await doPost(retryBody);
    }
  }
  if (!res.ok) {
    const txt = (await res.text().catch(() => '')).slice(0, 350);
    throw new Error(`Proxy HTTP ${res.status}: ${txt || res.statusText}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  const rawToolCalls = [];
  let promptTokens = 0;
  let evalTokens = 0;
  let doneReason = 'stop';

  const processLine = (line) => {
    const t = line.trim();
    if (!t || !t.startsWith('data:')) return;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    if (obj.error) throw new Error(obj.error.message || JSON.stringify(obj.error));
    if (obj.choices?.[0]?.finish_reason) doneReason = String(obj.choices[0].finish_reason);
    const delta = obj.choices?.[0]?.delta || obj.choices?.[0]?.message || {};
    const r = delta.reasoning_content || delta.reasoning || delta.thinking || '';
    if (r) {
      thinking += r;
      onEvent?.({ type: 'thinking', delta: r });
    }
    const c = typeof delta.content === 'string' ? delta.content : '';
    if (c) {
      content += c;
      onEvent?.({ type: 'text', delta: c });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [i, tc] of delta.tool_calls.entries()) {
        const idx = tc.index ?? i;
        rawToolCalls[idx] = rawToolCalls[idx] || { id: '', name: '', arguments: '' };
        if (tc.id) rawToolCalls[idx].id = tc.id;
        if (tc.function?.name) rawToolCalls[idx].name += tc.function.name;
        if (tc.function?.arguments) rawToolCalls[idx].arguments += tc.function.arguments;
      }
    }
    if (obj.usage) {
      promptTokens = obj.usage.prompt_tokens || promptTokens;
      evalTokens = obj.usage.completion_tokens || evalTokens;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      processLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) processLine(buf);

  const toolCalls = rawToolCalls.filter((c) => c && c.name).map((c, i) => ({
    id: c.id || `tc_${Date.now().toString(36)}_${i}`,
    name: c.name,
    args: safeParseToolArgs(c.arguments),
  }));

  const elapsedMs = Date.now() - t0;
  const sec = Math.max(0.05, elapsedMs / 1000);
  const estTokens = evalTokens || Math.round((content.length + thinking.length) / 4);
  const tokensPerSec = estTokens > 0 ? Number((estTokens / sec).toFixed(1)) : 0;
  return {
    content: content.trim(),
    thinking: thinking.trim(),
    toolCalls,
    doneReason,
    model,
    elapsedMs,
    usage: { promptTokens, evalTokens: estTokens, tokensPerSec },
  };
}

async function chatViaMxgptOpencodeProxy(cfg, { model, systemPrompt, messages, images = [], tools = [], toolChoice = 'auto', think, signal, onEvent }) {
  const t0 = Date.now();
  const fullMsgs = buildOpenAIMessages(systemPrompt, messages, images);

  const body = {
    model,
    messages: fullMsgs,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }
  if (think && think !== 'off') {
    body.reasoning_effort = think === 'max' ? 'high' : think;
  }

  const doPost = (payload) => mxgptFetch(cfg, '/opencode/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-opencode-session': `mxcw-${Date.now().toString(36)}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  let res = await doPost(body);
  if (!res.ok && (res.status === 400 || res.status === 422) && (body.reasoning_effort || body.tools)) {
    const retryBody = { ...body };
    delete retryBody.reasoning_effort;
    res = await doPost(retryBody);
    if (!res.ok && (res.status === 400 || res.status === 422) && retryBody.tools) {
      delete retryBody.tools;
      delete retryBody.tool_choice;
      retryBody.messages = flattenToolMessages(retryBody.messages);
      res = await doPost(retryBody);
    }
  }
  if (!res.ok) {
    const txt = (await res.text().catch(() => '')).slice(0, 350);
    throw new Error(`OpenCode Go proxy HTTP ${res.status}: ${txt || res.statusText}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  const rawToolCalls = [];
  let promptTokens = 0;
  let evalTokens = 0;

  const processLine = (line) => {
    const t = line.trim();
    if (!t || !t.startsWith('data:')) return;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    if (obj.error) throw new Error(obj.error.message || String(obj.error));
    const delta = obj.choices?.[0]?.delta || obj.choices?.[0]?.message || {};
    const r = delta.reasoning_content || delta.reasoning || delta.thinking || '';
    if (r) {
      thinking += r;
      onEvent?.({ type: 'thinking', delta: r });
    }
    const c = typeof delta.content === 'string' ? delta.content : '';
    if (c) {
      content += c;
      onEvent?.({ type: 'text', delta: c });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [i, tc] of delta.tool_calls.entries()) {
        const idx = tc.index ?? i;
        rawToolCalls[idx] = rawToolCalls[idx] || { id: '', name: '', arguments: '' };
        if (tc.id) rawToolCalls[idx].id = tc.id;
        if (tc.function?.name) rawToolCalls[idx].name += tc.function.name;
        if (tc.function?.arguments) rawToolCalls[idx].arguments += tc.function.arguments;
      }
    }
    if (obj.usage) {
      promptTokens = obj.usage.prompt_tokens || promptTokens;
      evalTokens = obj.usage.completion_tokens || evalTokens;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      processLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) processLine(buf);

  const toolCalls = rawToolCalls.filter((c) => c && c.name).map((c, i) => {
    return { id: c.id || `tc_${Date.now().toString(36)}_${i}`, name: c.name, args: safeParseToolArgs(c.arguments) };
  });

  const elapsedMs = Date.now() - t0;
  const sec = elapsedMs / 1000;
  const tokensPerSec = evalTokens > 0 && sec > 0.2 ? Math.round((evalTokens / sec) * 10) / 10 : 0;
  return {
    content: content.trim(),
    thinking: thinking.trim(),
    toolCalls,
    model: `opencode-go/${model}`,
    elapsedMs,
    usage: { promptTokens, evalTokens, tokensPerSec },
  };
}

async function chatViaMxgpt(cfg, { model, systemPrompt, messages, images = [], think, signal, onEvent }) {
  const t0 = Date.now();
  // Create a temporary remote chat with custom systemPrompt so we get clean,
  // isolated coworker turns with zero cross-contamination, then delete it in finally.
  const createRes = await mxgptFetch(cfg, '/api/chats', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '__mx_cowork_tmp',
      model,
      systemPrompt: systemPrompt || '',
    }),
    signal,
  });
  if (!createRes.ok) {
    const txt = (await createRes.text().catch(() => '')).slice(0, 250);
    throw new Error(`mx-GPT chat init failed (${createRes.status}): ${txt}`);
  }
  const created = await createRes.json();
  const remoteChatId = (created.chat || created).id;

  // Pack conversation context cleanly into the single user turn
  let promptText = '';
  if (messages.length === 1) {
    promptText = String(messages[0].content || '');
  } else {
    const lines = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const m = messages[i];
      lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').slice(0, 2500)}`);
    }
    const last = messages[messages.length - 1];
    promptText = `[Conversation History]\n${lines.join('\n\n')}\n[/Conversation History]\n\n${String(last?.content || '')}`;
  }

  let content = '';
  let thinking = '';
  let usage = { promptTokens: 0, evalTokens: 0, tokensPerSec: 0 };

  const onAbort = () => {
    mxgptFetch(cfg, '/api/chat/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: remoteChatId }),
    }).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const chatRes = await mxgptFetch(cfg, '/api/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        chatId: remoteChatId,
        model,
        content: promptText,
        ...(images.length ? { images: images.map((im) => im.data) } : {}),
        useWeb: false,
        useTools: false,
        useSubagents: false,
        useFiles: false,
        think: think || 'off',
      }),
      signal,
    });
    if (!chatRes.ok) {
      const txt = (await chatRes.text().catch(() => '')).slice(0, 300);
      throw new Error(`mx-GPT chat failed (${chatRes.status}): ${txt}`);
    }

    const reader = chatRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    const handleBlock = (raw) => {
      let evName = '';
      const dataLines = [];
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!evName || !dataLines.length) return;
      let data;
      try { data = JSON.parse(dataLines.join('\n')); } catch { return; }

      if (evName === 'queue') {
        onEvent?.({ type: 'queue', ...data });
      } else if (evName === 'thinking') {
        const delta = data.delta || '';
        if (delta) {
          thinking += delta;
          onEvent?.({ type: 'thinking', delta });
        }
      } else if (evName === 'text') {
        const delta = data.delta || '';
        if (delta) {
          content += delta;
          onEvent?.({ type: 'text', delta });
        }
      } else if (evName === 'done') {
        if (data.usage) {
          usage = {
            promptTokens: data.usage.promptTokens || 0,
            evalTokens: data.usage.evalTokens || 0,
            tokensPerSec: data.usage.tokensPerSec || 0,
          };
        }
        if (!content && data.message?.content) content = data.message.content;
      } else if (evName === 'error') {
        throw new Error(data.message || 'Remote endpoint error');
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        handleBlock(block);
      }
    }
    if (buf.trim()) handleBlock(buf);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // Clean up ephemeral remote chat quietly in background
    mxgptFetch(cfg, `/api/chats/${remoteChatId}`, { method: 'DELETE' }).catch(() => {});
  }

  return {
    content: content.trim(),
    thinking: thinking.trim(),
    model,
    elapsedMs: Date.now() - t0,
    usage,
  };
}

async function fetchAdminUsage({ days = 30, domain = '', user = '' } = {}) {
  const cfg = storage.getSettings();
  const qs = new URLSearchParams({ days: String(days) });
  if (domain) qs.set('domain', domain);
  if (user) qs.set('user', user);
  const res = await mxgptFetch(cfg, `/api/admin/usage?${qs.toString()}`, { method: 'GET' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function fetchAdminUsageCsv({ days = 30, domain = '' } = {}) {
  const cfg = storage.getSettings();
  const qs = new URLSearchParams({ days: String(days) });
  if (domain) qs.set('domain', domain);
  const res = await mxgptFetch(cfg, `/api/admin/usage/export?${qs.toString()}`, { method: 'GET' });
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 200) || `HTTP ${res.status}`);
  return text;
}

async function fetchMyServerUsage({ days = 30 } = {}) {
  const cfg = storage.getSettings();
  const res = await mxgptFetch(cfg, `/api/usage/me?days=${encodeURIComponent(days)}`, { method: 'GET' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Pick a fast (small) and smart (large) model from a list of installed local model tags.
function pickLocalModels(names = []) {
  const list = names.map(String).filter((n) => n && !/embed/i.test(n));
  const first = list[0] || '';
  const sizeOf = (n) => {
    const m = String(n).match(/(\d+(?:\.\d+)?)\s*b\b/i);
    return m ? Number(m[1]) : NaN;
  };
  const sized = list.filter((n) => Number.isFinite(sizeOf(n))).sort((a, b) => sizeOf(a) - sizeOf(b));
  const fast = list.find((n) => /mini|flash|tiny|small|lite/i.test(n)) || sized[0] || first;
  const smart = sized.length ? sized[sized.length - 1] : (list.find((n) => n !== fast) || first);
  return { fast, smart };
}

/**
 * Local-first safety net: when the provider is Ollama and no Fast/Smart model has been chosen yet
 * (e.g. first launch via "Continue offline"), detect the installed models once and persist a pick.
 */
async function ensureLocalModels() {
  const cfg = storage.getSettings();
  if (cfg.endpointType !== 'ollama' || (cfg.fastModel && cfg.smartModel)) return cfg;
  try {
    const r = await module.exports.testConnection(null);
    const names = (r.models || []).map((m) => m.name || m).filter(Boolean);
    if (!names.length) return cfg;
    const picks = pickLocalModels(names);
    const patch = {};
    if (!cfg.fastModel) patch.fastModel = cfg.smartModel || picks.fast;
    if (!cfg.smartModel) patch.smartModel = cfg.fastModel || picks.smart;
    if (!cfg.agentModel) patch.agentModel = patch.fastModel || cfg.fastModel;
    if (!cfg.graphMapperModel) patch.graphMapperModel = patch.fastModel || cfg.fastModel;
    storage.saveSettings(patch);
  } catch {}
  return storage.getSettings();
}

async function routeAutoMode({ prompt = '', hasAttachments = false, signal } = {}) {
  const cfg = storage.getSettings();
  if (cfg.endpointType !== 'mxgpt') return null;
  try {
    const res = await mxgptFetch(cfg, '/api/router/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: String(prompt || '').slice(0, 2000), hasAttachments: Boolean(hasAttachments) }),
      // Hard 2.5s cap even when the turn's own abort signal is passed — routing must never stall the first token.
      signal: signal && AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && (data.route === 'fast' || data.route === 'smart') ? data : null;
  } catch {
    return null;
  }
}

module.exports = {
  PROVIDER_PRESETS,
  MAX_CONTEXT_TOKENS,
  enforceMaxContext,
  testConnection,
  chatCompletion,
  resetSession,
  fetchAdminUsage,
  fetchAdminUsageCsv,
  fetchMyServerUsage,
  routeAutoMode,
  modelRejectsNativeTools,
  pickLocalModels,
  ensureLocalModels,
};
