'use strict';

/**
 * Zero-Dependency Model Context Protocol (MCP) Client for mx-Cowork
 *
 * Supports:
 *  - Local stdio MCP servers (JSON-RPC 2.0 over stdin/stdout)
 *  - Remote Streamable HTTP MCP servers (JSON-RPC 2.0 POST + Mcp-Session-Id)
 *  - Merges Settings mcpServers + workspace .cowork/mcp.json
 *  - Per-server permission mode: 'readonly' (auto in-turn) vs 'approval' (user approval required)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const storage = require('./storage');

const TOOL_CACHE = new Map(); // cacheKey -> { fetchedAt, tools, error }
const CACHE_TTL_MS = 60 * 1000;
const ACTIVE_STDIO_PROCS = new Set();

function sanitizeId(raw) {
  return String(raw || 'srv').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'srv';
}

function loadWorkspaceMcpFile(workspace) {
  if (!workspace) return [];
  const candidates = [
    path.join(workspace, '.cowork', 'mcp.json'),
    path.join(workspace, 'mcp.json'),
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const map = parsed?.mcpServers || parsed?.servers || {};
      const out = [];
      for (const [key, cfg] of Object.entries(map)) {
        if (!cfg || typeof cfg !== 'object') continue;
        const transport = cfg.url ? 'http' : 'stdio';
        out.push({
          id: sanitizeId(cfg.id || key),
          name: String(cfg.name || key),
          transport,
          command: cfg.command ? String(cfg.command) : '',
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          env: cfg.env && typeof cfg.env === 'object' ? cfg.env : {},
          url: cfg.url ? String(cfg.url) : '',
          headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : {},
          enabled: cfg.enabled !== false,
          mode: cfg.mode === 'approval' ? 'approval' : 'readonly',
          source: 'workspace',
        });
      }
      return out;
    } catch {}
  }
  return [];
}

function listConfiguredServers(workspace = '') {
  const cfg = storage.getSettings();
  const fromSettings = (Array.isArray(cfg.mcpServers) ? cfg.mcpServers : []).map((s) => ({
    id: sanitizeId(s.id || s.name),
    name: String(s.name || s.id || 'MCP Server'),
    transport: s.transport === 'http' || (!s.command && s.url) ? 'http' : 'stdio',
    command: String(s.command || ''),
    args: Array.isArray(s.args) ? s.args.map(String) : (typeof s.args === 'string' && s.args.trim() ? s.args.trim().split(/\s+/) : []),
    env: s.env && typeof s.env === 'object' ? s.env : {},
    url: String(s.url || ''),
    headers: s.headers && typeof s.headers === 'object' ? s.headers : {},
    enabled: s.enabled !== false,
    mode: s.mode === 'approval' ? 'approval' : 'readonly',
    source: 'settings',
  }));
  const fromWs = loadWorkspaceMcpFile(workspace);
  const byId = new Map();
  for (const s of fromSettings) byId.set(s.id, s);
  for (const s of fromWs) byId.set(s.id, s); // workspace overrides same ID
  return [...byId.values()];
}

async function rpcHttp(server, method, params = {}, sessionId = '', timeoutMs = 12000) {
  const url = String(server.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(`Invalid MCP HTTP URL: ${url}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(server.headers || {}),
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: ctrl.signal,
    });
    const nextSession = res.headers.get('mcp-session-id') || sessionId;
    const raw = await res.text();
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${raw.slice(0, 240)}`);
    let obj = null;
    if (raw.trim().startsWith('data:') || raw.includes('\ndata:')) {
      const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
      if (dataLines.length) obj = JSON.parse(dataLines[dataLines.length - 1]);
    } else if (raw.trim()) {
      obj = JSON.parse(raw);
    }
    if (obj?.error) throw new Error(obj.error.message || JSON.stringify(obj.error));
    return { result: obj?.result || {}, sessionId: nextSession };
  } finally {
    clearTimeout(timer);
  }
}

async function runStdioSession(server, calls = [], timeoutMs = 12000) {
  const cmd = String(server.command || '').trim();
  if (!cmd) throw new Error('MCP stdio server requires a command');
  const args = Array.isArray(server.args) ? server.args : [];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(server.env || {}) },
      windowsHide: true,
    });
    ACTIVE_STDIO_PROCS.add(child);
    let buf = '';
    let stderr = '';
    let settled = false;
    const pending = new Map();
    let seq = 1;

    const cleanup = () => {
      ACTIVE_STDIO_PROCS.delete(child);
      try { child.kill(); } catch {}
    };

    const failAll = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => failAll(new Error(`MCP stdio server "${server.name}" timed out after ${timeoutMs}ms`)), timeoutMs);

    const sendRpc = (method, params = {}, isNotification = false) => {
      if (isNotification) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
        return Promise.resolve(null);
      }
      const id = seq++;
      return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || !line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.res(msg.result || {});
          }
        } catch {}
      }
    });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8').slice(0, 1000); });
    child.on('error', (err) => failAll(new Error(`Failed to launch "${cmd}": ${err.message}`)));
    child.on('close', (code) => {
      if (!settled && pending.size > 0) {
        failAll(new Error(`MCP server exited (${code})${stderr ? `: ${stderr.trim()}` : ''}`));
      }
    });

    (async () => {
      try {
        await sendRpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mx-cowork', version: '2.0.1' },
        });
        await sendRpc('notifications/initialized', {}, true);
        const results = [];
        for (const c of calls) {
          results.push(await sendRpc(c.method, c.params || {}));
        }
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(results);
      } catch (err) {
        failAll(err);
      }
    })();
  });
}

async function discoverServerTools(server, force = false) {
  const key = `${server.id}|${server.transport}|${server.command}|${server.url}`;
  const cached = TOOL_CACHE.get(key);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached;
  }
  const t0 = Date.now();
  try {
    let rawTools = [];
    if (server.transport === 'http') {
      const init = await rpcHttp(server, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mx-cowork', version: '2.0.1' },
      });
      const list = await rpcHttp(server, 'tools/list', {}, init.sessionId);
      rawTools = Array.isArray(list.result?.tools) ? list.result.tools : [];
    } else {
      const [list] = await runStdioSession(server, [{ method: 'tools/list', params: {} }]);
      rawTools = Array.isArray(list?.tools) ? list.tools : [];
    }
    const tools = rawTools.slice(0, 40).map((t) => ({
      serverId: server.id,
      serverName: server.name,
      mode: server.mode || 'readonly',
      toolName: String(t.name || ''),
      qualifiedName: `mcp__${sanitizeId(server.id)}__${String(t.name || '').replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64),
      description: String(t.description || `MCP tool ${t.name} from ${server.name}`).slice(0, 320),
      inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
    }));
    const out = { ok: true, tools, error: '', latencyMs: Date.now() - t0, fetchedAt: Date.now() };
    TOOL_CACHE.set(key, out);
    return out;
  } catch (err) {
    const out = { ok: false, tools: [], error: err.message, latencyMs: Date.now() - t0, fetchedAt: Date.now() };
    TOOL_CACHE.set(key, out);
    return out;
  }
}

async function discoverAllEnabledTools(workspace = '') {
  const servers = listConfiguredServers(workspace).filter((s) => s.enabled);
  if (!servers.length) return { tools: [], metaByQualified: new Map(), servers: [] };
  const results = await Promise.all(servers.map((s) => discoverServerTools(s, false)));
  const tools = [];
  const metaByQualified = new Map();
  results.forEach((r, idx) => {
    if (!r.ok) return;
    for (const t of r.tools) {
      tools.push({
        type: 'function',
        function: {
          name: t.qualifiedName,
          description: `[MCP: ${t.serverName}] ${t.description}`,
          parameters: t.inputSchema,
        },
      });
      metaByQualified.set(t.qualifiedName.toLowerCase(), { ...t, server: servers[idx] });
    }
  });
  return { tools, metaByQualified, servers };
}

async function callMcpTool(server, toolName, args = {}) {
  let result;
  if (server.transport === 'http') {
    const init = await rpcHttp(server, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mx-cowork', version: '2.0.1' },
    });
    const call = await rpcHttp(server, 'tools/call', { name: toolName, arguments: args || {} }, init.sessionId, 25000);
    result = call.result;
  } else {
    const [call] = await runStdioSession(server, [{ method: 'tools/call', params: { name: toolName, arguments: args || {} } }], 25000);
    result = call;
  }
  const content = Array.isArray(result?.content) ? result.content : [];
  const textParts = content.map((c) => {
    if (c.type === 'text') return String(c.text || '');
    return JSON.stringify(c);
  });
  const text = textParts.join('\n').trim() || JSON.stringify(result || {}).slice(0, 4000);
  return {
    ok: !result?.isError,
    isError: Boolean(result?.isError),
    text: text.slice(0, 12000),
  };
}

function clearCache() {
  TOOL_CACHE.clear();
}

function shutdownAll() {
  for (const child of ACTIVE_STDIO_PROCS) {
    try { child.kill(); } catch {}
  }
  ACTIVE_STDIO_PROCS.clear();
}

module.exports = {
  listConfiguredServers,
  discoverServerTools,
  discoverAllEnabledTools,
  callMcpTool,
  clearCache,
  shutdownAll,
};
