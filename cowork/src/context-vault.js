'use strict';

/**
 * Client-Side End-to-End Encrypted (AES-256-GCM) Company Context Vault Client for mx-Cowork.
 *
 * - All PDF text, documents, and persistent memories are encrypted locally on the user's
 *   device with AES-256-GCM BEFORE being sent to the server (or any configured endpoint).
 * - Supports selectable endpoints:
 *     * internet: your mx-GPT server (Providers → mx-GPT Server URL)
 *     * lan:      http://192.168.1.100:8088   (direct gigabit LAN to the server)
 *     * local:    http://127.0.0.1:8088        (local machine, default)
 *     * custom:   any IP or domain URL
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storage = require('./storage');
const endpoint = require('./endpoint');
const localFiles = require('./local-files');

const PRESET_ENDPOINTS = {
  internet: '',
  lan: 'http://192.168.1.100:8088',
  local: 'http://127.0.0.1:8088',
};

// ---- Client-Side E2EE (AES-256-GCM, scrypt key derivation)
const keyCache = new Map();
function deriveKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) throw new Error('Vault Encryption Key is not set. Enter or generate a Vault Key first.');
  if (keyCache.has(s)) return keyCache.get(s);
  const dk = crypto.scryptSync(s, 'fyrefly-e2ee-context-vault-v1', 32);
  if (keyCache.size > 16) keyCache.clear();
  keyCache.set(s, dk);
  return dk;
}

function generateVaultKey() {
  return `ffv1_${crypto.randomBytes(24).toString('base64url')}`;
}

function computeKeyFingerprint(rawKey) {
  if (!String(rawKey || '').trim()) return '';
  const dk = deriveKey(rawKey);
  return crypto.createHmac('sha256', dk).update('fyrefly-vault-key-verify-v1').digest('hex').slice(0, 24);
}

function encryptE2EE(plaintext, rawKey) {
  const dk = deriveKey(rawKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', dk, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext ?? ''), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

function decryptE2EE(payload, rawKey) {
  if (!payload) return { ok: true, text: '' };
  if (!String(payload).startsWith('v1.')) return { ok: true, text: String(payload) };
  try {
    const [, iv, tag, data] = String(payload).split('.');
    const dk = deriveKey(rawKey);
    const dec = crypto.createDecipheriv('aes-256-gcm', dk, Buffer.from(iv, 'base64url'));
    dec.setAuthTag(Buffer.from(tag, 'base64url'));
    const out = Buffer.concat([dec.update(Buffer.from(data, 'base64url')), dec.final()]).toString('utf8');
    return { ok: true, text: out };
  } catch {
    return { ok: false, text: '[Encrypted — wrong or missing Vault Key]' };
  }
}

// ---- Endpoint Resolution & Authenticated Fetch
function getVaultConfig() {
  const s = storage.getSettings();
  const mode = ['internet', 'lan', 'local', 'custom'].includes(s.vaultEndpointMode) ? s.vaultEndpointMode : 'local';
  const serverUrl = s.endpointType === 'mxgpt' && s.endpointUrl ? s.endpointUrl : '';
  const baseUrl = String(
    mode === 'custom'
      ? (s.vaultCustomUrl || PRESET_ENDPOINTS.local)
      : mode === 'internet'
        ? (serverUrl || PRESET_ENDPOINTS.local)
        : (PRESET_ENDPOINTS[mode] || PRESET_ENDPOINTS.local)
  ).trim().replace(/\/+$/, '');
  const vaultKey = String(s.vaultKey || '').trim();
  const defaultDomain = String(s.vaultDomain || (s.username?.includes('@') && !s.username.endsWith('@gmail.com') ? s.username.split('@')[1] : 'grimm.durag.com')).trim().toLowerCase();
  return {
    mode,
    baseUrl,
    customUrl: s.vaultCustomUrl || '',
    hasKey: Boolean(vaultKey),
    keyFingerprint: vaultKey ? computeKeyFingerprint(vaultKey) : '',
    defaultDomain,
    injectContext: s.vaultInjectContext !== false,
    _rawKey: vaultKey,
  };
}

function saveVaultConfig(patch = {}) {
  const save = {};
  if (patch.mode && ['internet', 'lan', 'local', 'custom'].includes(patch.mode)) save.vaultEndpointMode = patch.mode;
  if (patch.customUrl !== undefined) save.vaultCustomUrl = String(patch.customUrl || '').trim().replace(/\/+$/, '');
  if (patch.vaultKey !== undefined && patch.vaultKey !== '__KEEP__') save.vaultKey = String(patch.vaultKey || '').trim();
  if (patch.defaultDomain !== undefined) save.vaultDomain = String(patch.defaultDomain || '').trim().toLowerCase();
  if (patch.injectContext !== undefined) save.vaultInjectContext = Boolean(patch.injectContext);
  storage.saveSettings(save);
  const cfg = getVaultConfig();
  return { ...cfg, _rawKey: undefined };
}

const directCookies = new Map();
async function vaultFetch(reqPath, opts = {}) {
  const vcfg = getVaultConfig();
  const s = storage.getSettings();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };

  // Authenticate against the selected Vault endpoint (Internet / LAN the server / Local / Custom)
  let cookie = directCookies.get(`${vcfg.baseUrl}|${s.username}`) || '';
  const doReq = (ck) => fetch(`${vcfg.baseUrl}${reqPath}`, {
    ...opts,
    headers: { ...headers, ...(ck ? { Cookie: ck } : {}) },
    signal: opts.signal || AbortSignal.timeout(20000),
  });

  let res = await doReq(cookie);
  if (res.status === 401 && s.username) {
    const loginRes = await fetch(`${vcfg.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: s.username, password: s.password || '' }),
      signal: AbortSignal.timeout(10000),
    });
    if (loginRes.ok) {
      const sc = loginRes.headers.get('set-cookie') || '';
      cookie = sc.split(';')[0] || '';
      if (cookie) directCookies.set(`${vcfg.baseUrl}|${s.username}`, cookie);
      res = await doReq(cookie);
    }
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Vault HTTP ${res.status}`);
  return data;
}

// ---- High-Level E2EE Vault Operations
async function getOverview(domain = '') {
  const vcfg = getVaultConfig();
  const qs = domain ? `?domain=${encodeURIComponent(domain)}` : '';
  const data = await vaultFetch(`/api/vault/overview${qs}`, { method: 'GET' });
  let keyStatus = 'unset';
  if (vcfg.hasKey) {
    if (!data.keyFingerprint) {
      // Register initial key fingerprint on server
      await vaultFetch('/api/vault/key-fingerprint', {
        method: 'POST',
        body: JSON.stringify({ fingerprint: vcfg.keyFingerprint }),
      }).catch(() => {});
      keyStatus = 'verified';
    } else if (data.keyFingerprint === vcfg.keyFingerprint) {
      keyStatus = 'verified';
    } else {
      keyStatus = 'mismatch';
    }
  }
  return {
    ...data,
    config: { ...vcfg, _rawKey: undefined },
    keyStatus,
  };
}

async function listDomains() {
  return vaultFetch('/api/vault/domains', { method: 'GET' });
}
async function saveDomain(payload) {
  return vaultFetch('/api/vault/domains', { method: 'POST', body: JSON.stringify(payload || {}) });
}
async function deleteDomain(domain) {
  return vaultFetch(`/api/vault/domains/${encodeURIComponent(domain)}`, { method: 'DELETE' });
}

async function listDocuments(domain = '') {
  const qs = domain ? `?domain=${encodeURIComponent(domain)}` : '';
  return vaultFetch(`/api/vault/documents${qs}`, { method: 'GET' });
}

async function uploadDocumentFile({ filePath, domain = '', title = '', tags = [] } = {}) {
  const vcfg = getVaultConfig();
  if (!vcfg._rawKey) throw new Error('Set or generate a Vault Encryption Key before uploading encrypted PDFs/documents.');
  const abs = path.resolve(String(filePath || ''));
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
  const stat = fs.statSync(abs);
  const filename = path.basename(abs);
  const ext = path.extname(filename).toLowerCase();
  const mimeMap = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
  };

  // Extract readable text via localFiles (supports PDF, DOCX, XLSX, PPTX, TXT, MD)
  let extractedText = '';
  try {
    const parsed = await localFiles.readFileContent(abs, 180000);
    extractedText = parsed?.text || '';
  } catch {
    extractedText = fs.readFileSync(abs, 'utf8').slice(0, 180000);
  }
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  const payloadObj = {
    filename,
    mimeType: mimeMap[ext] || 'application/octet-stream',
    sizeBytes: stat.size,
    text: extractedText,
    extractedAt: Date.now(),
  };
  const encPayload = encryptE2EE(JSON.stringify(payloadObj), vcfg._rawKey);
  const cleanTags = Array.isArray(tags) ? tags : String(tags || '').split(',').map((t) => t.trim()).filter(Boolean);

  return vaultFetch('/api/vault/documents', {
    method: 'POST',
    body: JSON.stringify({
      domain: domain || vcfg.defaultDomain,
      title: title || filename.replace(/\.[^.]+$/, ''),
      filename,
      mimeType: payloadObj.mimeType,
      sizeBytes: stat.size,
      tags: cleanTags,
      encPayload,
      sha256,
    }),
  });
}

async function readDecryptedDocument(id) {
  const vcfg = getVaultConfig();
  const res = await vaultFetch(`/api/vault/documents/${encodeURIComponent(id)}`, { method: 'GET' });
  const doc = res.document;
  if (!doc) throw new Error('Document not found');
  const dec = decryptE2EE(doc.enc_payload, vcfg._rawKey);
  let parsed = { text: dec.text };
  if (dec.ok) {
    try { parsed = JSON.parse(dec.text); } catch {}
  }
  return {
    ok: true,
    decrypted: dec.ok,
    document: { ...doc, enc_payload: undefined },
    text: parsed.text || '',
  };
}

async function deleteDocument(id) {
  return vaultFetch(`/api/vault/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

async function listMemories({ domain = '', scope = '' } = {}) {
  const vcfg = getVaultConfig();
  const qs = new URLSearchParams();
  if (domain) qs.set('domain', domain);
  if (scope) qs.set('scope', scope);
  const res = await vaultFetch(`/api/vault/memories?${qs.toString()}`, { method: 'GET' });
  const memories = (res.memories || []).map((m) => {
    const dec = decryptE2EE(m.enc_content, vcfg._rawKey);
    return {
      ...m,
      content: dec.text,
      decrypted: dec.ok,
      enc_content: undefined,
    };
  });
  return { ok: true, memories };
}

async function saveMemory({ id = '', scope = 'company', domain = '', category = 'fact', title, content, tags = [], importance = 3 } = {}) {
  const vcfg = getVaultConfig();
  if (!vcfg._rawKey) throw new Error('Set or generate a Vault Encryption Key before saving encrypted persistent memory.');
  const encContent = encryptE2EE(String(content || ''), vcfg._rawKey);
  const cleanTags = Array.isArray(tags) ? tags : String(tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  return vaultFetch('/api/vault/memories', {
    method: 'POST',
    body: JSON.stringify({
      id,
      scope,
      domain: domain || vcfg.defaultDomain,
      category,
      title,
      tags: cleanTags,
      encContent,
      importance,
    }),
  });
}

async function deleteMemory(id) {
  return vaultFetch(`/api/vault/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

async function getGraph(domain = '') {
  const qs = domain ? `?domain=${encodeURIComponent(domain)}` : '';
  return vaultFetch(`/api/vault/graph${qs}`, { method: 'GET' });
}

/**
 * Builds a concise decrypted Company Context & Persistent Memory block for Copilot turns.
 */
async function buildCopilotVaultContext(prompt = '', maxChars = 4500) {
  const vcfg = getVaultConfig();
  if (!vcfg.hasKey || !vcfg.injectContext) return '';
  try {
    const [mRes, dRes] = await Promise.all([
      listMemories({ domain: vcfg.defaultDomain }),
      listDocuments(vcfg.defaultDomain),
    ]);
    const parts = [];
    const mems = (mRes.memories || []).filter((m) => m.decrypted && m.content).slice(0, 12);
    if (mems.length) {
      parts.push('Persistent Memories:\n' + mems.map((m) => `- [${m.scope}/${m.category}] ${m.title}: ${m.content.slice(0, 320)}`).join('\n'));
    }
    const docs = (dRes.documents || []).slice(0, 10);
    if (docs.length) {
      parts.push('Indexed Company Vault Documents:\n' + docs.map((d) => `- ${d.title} (${d.filename || d.mime_type}${d.tags?.length ? ` · tags: ${d.tags.join(', ')}` : ''})`).join('\n'));
    }
    if (!parts.length) return '';
    return `[Encrypted Company Context Vault · ${vcfg.defaultDomain}]\n${parts.join('\n\n')}`.slice(0, maxChars);
  } catch {
    return '';
  }
}

module.exports = {
  PRESET_ENDPOINTS,
  generateVaultKey,
  computeKeyFingerprint,
  encryptE2EE,
  decryptE2EE,
  getVaultConfig,
  saveVaultConfig,
  getOverview,
  listDomains,
  saveDomain,
  deleteDomain,
  listDocuments,
  uploadDocumentFile,
  readDecryptedDocument,
  deleteDocument,
  listMemories,
  saveMemory,
  deleteMemory,
  getGraph,
  buildCopilotVaultContext,
};
