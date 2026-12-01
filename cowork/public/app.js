'use strict';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const CW = window.cowork;

const S = {
  appInfo: null,
  settings: null,
  providerPresets: [],
  availableModels: [],
  selectedPreset: 'ollama',
  loginPreset: 'openai',
  assignModelTarget: 'fast',
  updateInfo: null,
  updating: false,
  quickFolders: [],
  mode: 'copilot',
  think: 'low',
  chats: [],
  chat: null,
  messages: [],
  chatSearch: '',
  streaming: false,
  activeStreamId: null,
  pinnedFiles: [],
  cwd: '',
  searchActive: false,
  editor: null, // { path, name, absPath, editable, content, savedContent }
  notes: [],
  briefs: [],
  undo: [],
  panelOpen: false,
  panelTab: 'files',
  toolWebSearch: true,
  toolOsFiles: true,
  simpleMode: false,
  containerEnabled: true,
  containerStatus: null,
  activeContainerRunId: null,
  containerRunOutputs: {}, // runId -> live text
  graphView: null,
  graphData: null,
  graphExpanded: false,
  graphTreeEdges: true,
  graphFilters: new Set(['code', 'doc', 'config', 'test', 'style', 'data', 'file', 'folder', 'package']),
  projects: [],
  activeProject: null,
  editingProjectId: null,
  artifacts: new Map(),
  activeArtifactId: null,
  artifactTab: 'preview',
  artifactUserPickedTab: false,
  savedProviders: [],
  attachedImages: [], // { id, name, mimeType, data }
  piiShield: false,
  workflows: [],
  slashIndex: 0,
  tasks: [],
  quickClipText: '',
  lastCompare: null,
  editorTable: null,
  editorTableMode: false,
  activeStreams: new Map(), // streamId -> per-chat live stream state (supports concurrent multi-model runs!)
  viewingTempStreamId: null,
  expandedProjects: new Set(),
  automations: [],
  queuedPrompts: new Map(), // chatKey -> [{ id, text }]
  editorSheetIndex: 0,
  editorTableDirty: false,
  selectedCell: null, // { row, col, colLetter, value }
  officeFiles: [],
  copilotScanTimer: null,
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('on'), ms);
}

// Inline modal prompt (Electron disables window.prompt)
function askText({ title, label, value = '', placeholder = '' }) {
  return new Promise((resolve) => {
    const modal = $('#promptModal');
    const inp = $('#promptModalInput');
    $('#promptModalTitle').textContent = title;
    $('#promptModalLabel').textContent = label;
    inp.value = value;
    inp.placeholder = placeholder;
    modal.hidden = false;
    setTimeout(() => { inp.focus(); inp.select(); }, 20);

    const finish = (val) => {
      modal.hidden = true;
      $('#promptOkBtn').onclick = null;
      $('#promptCancelBtn').onclick = null;
      $('#promptCancelX').onclick = null;
      inp.onkeydown = null;
      resolve(val);
    };
    $('#promptOkBtn').onclick = () => finish(inp.value.trim() || null);
    $('#promptCancelBtn').onclick = () => finish(null);
    $('#promptCancelX').onclick = () => finish(null);
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(inp.value.trim() || null); }
      if (e.key === 'Escape') { e.preventDefault(); finish(null); }
    };
  });
}

// ---- Artifact Extraction & Display Canvas (identical to mx-GPT browser app)
const ARTIFACT_LANGS = new Set(['html', 'htm', 'svg', 'jsx', 'tsx', 'react', 'mermaid']);

function artifactKindLabel(lang) {
  const l = String(lang || '').toLowerCase();
  if (l === 'svg') return 'SVG Graphic';
  if (l === 'mermaid') return 'Mermaid Diagram';
  if (l === 'jsx' || l === 'tsx' || l === 'react') return 'React Component';
  return 'Interactive HTML';
}

function deriveArtifactTitle(lang, code, explicitTitle = '') {
  if (explicitTitle && explicitTitle.trim()) return explicitTitle.trim().slice(0, 72);
  const src = String(code || '');
  const l = String(lang || '').toLowerCase();
  const commentTitle = src.match(/(?:<!--\s*title:\s*([^-\n]+?)-->|\/\/\s*title:\s*([^\n]+))/i);
  if (commentTitle) return (commentTitle[1] || commentTitle[2] || '').trim().slice(0, 72);
  if (l === 'html' || l === 'htm') {
    const tm = src.match(/<title[^>]*>([^<]{2,80})<\/title>/i);
    if (tm) return tm[1].trim();
    const hm = src.match(/<h[12][^>]*>([^<]{2,80})<\/h[12]>/i);
    if (hm) return hm[1].trim();
  }
  if (l === 'jsx' || l === 'tsx' || l === 'react') {
    const fm = src.match(/(?:export\s+default\s+)?(?:function|const|class)\s+([A-Z][A-Za-z0-9_]{1,40})/);
    if (fm) return fm[1];
  }
  if (l === 'mermaid') {
    const mm = src.match(/^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline)/im);
    if (mm) return `Diagram (${mm[1]})`;
  }
  return artifactKindLabel(l);
}

function isArtifactCandidate(lang, code, streaming) {
  const l = String(lang || '').toLowerCase();
  if (!ARTIFACT_LANGS.has(l)) return false;
  const trimmed = String(code || '').trim();
  if (l === 'html' || l === 'htm') {
    if (!trimmed.includes('<')) return false;
    return streaming ? trimmed.length >= 20 : trimmed.length >= 40;
  }
  return streaming ? trimmed.length >= 12 : trimmed.length >= 20;
}

function extractArtifactsFromText(raw, keyPrefix = 'msg', isStreaming = false) {
  const src = String(raw || '');
  const list = [];
  const closedRe = /```([a-z0-9_-]+)([^\n]*)\r?\n([\s\S]*?)```/gi;
  let m;
  let idx = 0;
  let lastIndex = 0;

  while ((m = closedRe.exec(src)) !== null) {
    lastIndex = closedRe.lastIndex;
    const lang = (m[1] || '').toLowerCase();
    const info = (m[2] || '').trim();
    const code = (m[3] || '').trimEnd();
    if (!isArtifactCandidate(lang, code, false)) continue;
    const titleMatch = info.match(/title=["']([^"']+)["']/i);
    const id = `${keyPrefix}_art_${idx++}`;
    list.push({
      id,
      lang,
      title: deriveArtifactTitle(lang, code, titleMatch?.[1] || ''),
      code,
      streaming: false,
      start: m.index,
      end: closedRe.lastIndex,
    });
  }

  // Also detect an in-progress (unclosed) artifact fence while streaming
  if (isStreaming) {
    const tail = src.slice(lastIndex);
    const openRe = /```([a-z0-9_-]+)([^\n]*)\r?\n([\s\S]*)$/i;
    const om = tail.match(openRe);
    if (om) {
      const lang = (om[1] || '').toLowerCase();
      const info = (om[2] || '').trim();
      const code = om[3] || '';
      if (ARTIFACT_LANGS.has(lang) && isArtifactCandidate(lang, code, true)) {
        const titleMatch = info.match(/title=["']([^"']+)["']/i);
        const id = `${keyPrefix}_art_${idx++}`;
        list.push({
          id,
          lang,
          title: deriveArtifactTitle(lang, code, titleMatch?.[1] || ''),
          code,
          streaming: true,
          start: lastIndex + om.index,
          end: src.length,
        });
      }
    }
  }
  return list;
}

function renderArtifactCardHtml(art) {
  const lines = (art.code || '').split('\n').length;
  const active = S.panelOpen && S.panelTab === 'artifact' && S.activeArtifactId === art.id;
  const meta = art.streaming
    ? `Building ${artifactKindLabel(art.lang)} · ${lines} lines…`
    : `${artifactKindLabel(art.lang)} · ${lines} lines · click to open`;
  const cta = art.streaming ? 'Live' : (active ? 'Open' : 'Preview');
  return `<button type="button" class="art-card${art.streaming ? ' building' : ''}" data-art-id="${esc(art.id)}">
    <span class="art-icon"><svg><use href="#i-code"/></svg></span>
    <span class="art-info">
      <span class="art-title">${esc(art.title)}</span>
      <span class="art-meta">${esc(meta)}</span>
    </span>
    <span class="art-open">${esc(cta)}</span>
  </button>`;
}

function buildArtifactHtml(art) {
  if (!art) return '';
  const lang = String(art.lang || 'html').toLowerCase();
  const code = String(art.code || '');
  const dark = document.documentElement.dataset.theme === 'dark';

  if (lang === 'html' || lang === 'htm') {
    if (/<!doctype|<html[\s>]/i.test(code)) return code;
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1a1917; background: #ffffff; line-height: 1.5; }
</style>
</head>
<body>${code}</body>
</html>`;
  }

  if (lang === 'svg') {
    return `<!doctype html>
<html>
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; width: 100%; height: 100%; display: grid; place-items: center; background: ${dark ? '#1c1b19' : '#faf9f5'}; overflow: auto; padding: 16px; box-sizing: border-box; }
  svg { max-width: 100%; max-height: 100%; height: auto; }
</style></head>
<body>${code}</body>
</html>`;
  }

  if (lang === 'mermaid') {
    const safeSrc = code.replace(/<\/script>/gi, '<\\/script>');
    return `<!doctype html>
<html>
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; min-height: 100%; display: grid; place-items: center; background: ${dark ? '#1c1b19' : '#ffffff'}; color: ${dark ? '#f2f0e9' : '#1c1b19'}; font-family: system-ui, sans-serif; padding: 20px; box-sizing: border-box; }
  #diagram { max-width: 100%; }
  #fallback { display: none; white-space: pre-wrap; font-family: monospace; font-size: 12px; padding: 14px; border-radius: 10px; background: rgba(128,128,128,.12); max-width: 92vw; overflow: auto; }
</style></head>
<body>
<div id="diagram"></div>
<pre id="fallback"></pre>
<script type="module">
  const src = ${JSON.stringify(safeSrc)};
  const fb = document.getElementById('fallback');
  try {
    const mod = await import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs');
    const mermaid = mod.default;
    mermaid.initialize({ startOnLoad: false, theme: ${JSON.stringify(dark ? 'dark' : 'default')}, securityLevel: 'loose' });
    const { svg } = await mermaid.render('mxgpt_mmd', src);
    document.getElementById('diagram').innerHTML = svg;
  } catch (err) {
    fb.style.display = 'block';
    fb.textContent = 'Mermaid preview note: ' + (err?.message || err) + '\\n\\n' + src;
  }
</script>
</body>
</html>`;
  }

  // React / JSX / TSX
  const transformed = code
    .replace(/import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?/g, '')
    .replace(/export\s+default\s+function\s+([A-Za-z0-9_]+)/, 'function $1')
    .replace(/export\s+default\s+class\s+([A-Za-z0-9_]+)/, 'class $1')
    .replace(/export\s+default\s+/, 'const __DefaultExport = ');
  const fnMatch = code.match(/export\s+default\s+(?:function|class)\s+([A-Za-z0-9_]+)/)
    || code.match(/(?:function|const|class)\s+(App|Component|Dashboard|Chart|Demo|Main)\b/);
  const mountName = fnMatch ? fnMatch[1] : '__DefaultExport';
  const safeJsx = transformed.replace(/<\/script>/gi, '<\\/script>');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<script src="https://unpkg.com/react@18/umd/react.production.min.js" crossorigin></script>
<script src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js" crossorigin></script>
<script src="https://unpkg.com/@babel/standalone/babel.min.js" crossorigin></script>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; padding: 18px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #ffffff; color: #1a1917; }
  #err { display: none; margin: 12px; padding: 12px; border-radius: 8px; background: #fef2f2; color: #b91c1c; font-family: monospace; font-size: 12px; white-space: pre-wrap; }
</style>
</head>
<body>
<div id="root"></div>
<pre id="err"></pre>
<script>
  window.onerror = function(msg) {
    var e = document.getElementById('err');
    e.style.display = 'block';
    e.textContent = String(msg);
  };
</script>
<script type="text/babel" data-presets="react,typescript">
  const { useState, useEffect, useMemo, useRef, useCallback, useReducer, Fragment } = React;
  try {
    ${safeJsx}
    const Target = typeof ${mountName} !== 'undefined' ? ${mountName} : (typeof App !== 'undefined' ? App : null);
    if (Target) {
      ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Target));
    } else {
      throw new Error('Could not find default React component (export default function App() { ... })');
    }
  } catch (err) {
    const e = document.getElementById('err');
    e.style.display = 'block';
    e.textContent = err && err.stack ? err.stack : String(err);
  }
</script>
</body>
</html>`;
}

function renderArtifactPane() {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  const empty = $('#artEmpty');
  const frame = $('#artFrame');
  const codeWrap = $('#artCodeWrap');
  const codeEl = $('#artCodeEl');
  const metaRight = $('#artMetaRight');

  $$('#artTabs button').forEach((b) => b.classList.toggle('active', b.dataset.arttab === S.artifactTab));

  if (!art) {
    empty.hidden = false;
    frame.hidden = true;
    codeWrap.hidden = true;
    metaRight.innerHTML = '';
    if (S.panelTab === 'artifact') $('#panelTitle').textContent = 'Artifact';
    return;
  }

  empty.hidden = true;
  if (S.panelTab === 'artifact') $('#panelTitle').textContent = art.title || 'Artifact';
  const lineCount = (art.code || '').split('\n').length;
  metaRight.innerHTML = art.streaming
    ? `<span class="art-live-pill"><i></i>Building · ${lineCount} lines</span>`
    : `<span>${esc(art.lang.toUpperCase())} · ${lineCount} lines</span>`;

  if (S.artifactTab === 'code' || art.streaming) {
    frame.hidden = true;
    codeWrap.hidden = false;
    const stick = isNearBottom(codeWrap, 90);
    codeEl.textContent = art.code || '';
    if (art.streaming && stick) codeWrap.scrollTop = codeWrap.scrollHeight;
  } else {
    codeWrap.hidden = true;
    frame.hidden = false;
    const doc = buildArtifactHtml(art);
    if (frame.dataset.renderedId !== art.id || frame.dataset.renderedLen !== String(art.code.length)) {
      frame.dataset.renderedId = art.id;
      frame.dataset.renderedLen = String(art.code.length);
      frame.srcdoc = doc;
    }
  }
}

function openArtifact(art, preferredTab = null, { isAuto = false } = {}) {
  if (!art) return;
  S.artifacts.set(art.id, art);
  S.activeArtifactId = art.id;
  if (preferredTab) S.artifactTab = preferredTab;
  else S.artifactTab = art.streaming ? 'code' : 'preview';
  if (!isAuto) S.artifactUserPickedTab = false;
  openPanel('artifact', false);
  renderArtifactPane();
}

// Lightweight safe Markdown renderer (hides raw tool JSON blocks & replaces Artifact blocks with live cards)
function renderMd(raw, opts = {}) {
  const { msgKey = '', isStreaming = false } = opts;
  let src = String(raw || '')
    .replace(/```email-draft[\s\S]*?```/gi, '')
    .replace(/```file-actions[\s\S]*?```/gi, '')
    .replace(/```code-run[\s\S]*?```/gi, '')
    .replace(/```memory-save[\s\S]*?```/gi, '')
    .replace(/```action-items[\s\S]*?```/gi, '')
    .replace(/```table-edits[\s\S]*?```/gi, '')
    .trim();
  if (!src) return '';

  const blocks = [];
  if (msgKey) {
    const arts = extractArtifactsFromText(src, msgKey, isStreaming);
    if (arts.length) {
      // Replace from back to front so offsets stay exact
      for (let i = arts.length - 1; i >= 0; i--) {
        const art = arts[i];
        S.artifacts.set(art.id, art);
        const idx = blocks.length;
        blocks.push(renderArtifactCardHtml(art));
        src = src.slice(0, art.start) + `\n\x00BLK${idx}\x00\n` + src.slice(art.end);
      }
    }
  }

  src = src.replace(/```([a-z0-9_-]*)[^\n]*\n([\s\S]*?)```/gi, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(`<pre><code class="lang-${esc(lang)}">${esc(code.trimEnd())}</code></pre>`);
    return `\x00BLK${idx}\x00`;
  });

  const lines = src.split(/\r?\n/);
  const out = [];
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

  for (const line of lines) {
    if (/^\x00BLK\d+\x00$/.test(line.trim())) {
      closeLists();
      out.push(line.trim());
      continue;
    }
    const hm = line.match(/^(#{1,3})\s+(.+)$/);
    if (hm) {
      closeLists();
      out.push(`<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`);
      continue;
    }
    const ulm = line.match(/^\s*[-*•]\s+(.+)$/);
    if (ulm) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${inline(ulm[1])}</li>`);
      continue;
    }
    const olm = line.match(/^\s*\d+\.\s+(.+)$/);
    if (olm) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${inline(olm[1])}</li>`);
      continue;
    }
    if (!line.trim()) { closeLists(); continue; }
    closeLists();
    out.push(`<p>${inline(line)}</p>`);
  }
  closeLists();
  return out.join('\n').replace(/\x00BLK(\d+)\x00/g, (_, i) => blocks[Number(i)] || '');
}

function updateGreeting() {
  const h = new Date().getHours();
  const base = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const name = S.settings?.username ? `, ${S.settings.username}` : '';
  $('#greeting').textContent = base + name;
}

function modeHintText(m) {
  const short = (v, fb) => String(v || fb).replace(/^prov:[^/]+\//i, '').replace(/:latest$/, '');
  const fast = short(S.settings?.fastModel, 'Fast model');
  const agent = short(S.settings?.agentModel || S.settings?.fastModel, 'Fast model');
  const smart = short(S.settings?.smartModel, 'Smart model');
  if (m === 'auto') return `Auto: picks Fast (${fast}) or Smart (${smart}) orchestrator per task`;
  if (m === 'fast') return `Fast Orchestrator: ${fast} · ${agent} workers & all local tools`;
  if (m === 'pacific') return `Pacific Council: up to 6 arguing agents (1 vote) + Chief ${smart} (3 votes)`;
  return `Smart Orchestrator: ${smart} · ${agent} workers & all local tools`;
}

function getModelFieldForMode(m = S.mode) {
  if (m === 'fast' || m === 'copilot_b') return 'fastModel';
  return 'smartModel';
}

function getActiveModelForMode(m = S.mode) {
  const s = S.settings || {};
  if (m === 'fast' || m === 'copilot_b') return s.fastModel || s.smartModel || '';
  return s.smartModel || s.fastModel || '';
}

function isFyreFlyGoModel(m) {
  return m?.badge === 'FyreFly Go' || m?.badgeKind === 'go' || m?.providerId === 'opencode-go' || /^(?:prov:)?opencode-go\//i.test(m?.name || '');
}
function isNebiusModel(m) {
  return /nebius/i.test(m?.providerId || '') || /nebius/i.test(m?.name || '') || /eu-(?:west2|north1)/i.test(m?.badge || m?.region || '');
}
function isLocalFyreFlyModel(m) {
  return m?.badge === 'FyreFlyL' || m?.badgeKind === 'local' || (!m?.cloud && !/^(?:prov:|opencode-go\/)/i.test(m?.name || ''));
}

function renderAvailableModelsDropdown() {
  const sel = $('#activeModelSelect');
  const dl = $('#availableModelsList');
  const overboost = Boolean(S.settings?.overboostEnabled);
  const current = getActiveModelForMode(S.mode);
  const raw = Array.isArray(S.availableModels) ? S.availableModels : [];
  // Strict gating: Go models are ONLY available when Overboost is enabled
  const visible = overboost
    ? raw.filter((m) => isNebiusModel(m) || isLocalFyreFlyModel(m) || isFyreFlyGoModel(m))
    : raw.filter((m) => isNebiusModel(m) || isLocalFyreFlyModel(m));

  const inferRegionLabel = (m) => {
    if (m.badge && !/^(?:Go|Local)$/i.test(m.badge)) return m.badge;
    if (/eu-north1/i.test(m.providerId || m.name || m.region || '')) return 'eu-north1';
    if (/eu-west2/i.test(m.providerId || m.name || m.region || '')) return 'eu-west2';
    return m.cloud ? 'Cloud' : 'Local';
  };
  const inferTierBadge = (m) => {
    if (m.tierBadge) return m.tierBadge;
    if (/dedicated\//i.test(m.name || '')) return 'Secure';
    if (isNebiusModel(m)) return 'Test';
    return '';
  };

  const formatOptLabel = (m) => {
    const baseBadge = isFyreFlyGoModel(m) ? 'Go' : (isLocalFyreFlyModel(m) ? 'Local' : inferRegionLabel(m));
    const tier = inferTierBadge(m);
    const tag = tier ? `${baseBadge} · ${tier}` : baseBadge;
    const short = (m.displayName || m.name)
      .replace(/^prov:[^/]+\//i, '')
      .replace(/^dedicated\//i, '')
      .replace(/\s*·\s*(?:OpenCode Go|FyreFly Go)$/i, '');
    return `[${tag}] ${short}`;
  };

  if (dl) {
    dl.innerHTML = visible.map((m) => `<option value="${esc(m.name)}">${esc(formatOptLabel(m))}</option>`).join('');
  }
  if (!sel) return;

  sel.innerHTML = '';
  const nebiusModels = visible.filter((m) => !isLocalFyreFlyModel(m) && isNebiusModel(m));
  const secureModels = nebiusModels.filter((m) => inferTierBadge(m) === 'Secure');
  const testModels = nebiusModels.filter((m) => inferTierBadge(m) !== 'Secure');
  const localModels = visible.filter(isLocalFyreFlyModel);
  const goModels = overboost ? visible.filter(isFyreFlyGoModel) : [];

  const addOptions = (parent, list) => {
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = formatOptLabel(m);
      parent.appendChild(opt);
    }
  };

  // Order: Secure Dedicated -> Cloud Test -> Local -> (Overboost-only Go)
  if (secureModels.length) {
    const g = document.createElement('optgroup');
    g.label = '★ Secure (Dedicated)';
    addOptions(g, secureModels);
    sel.appendChild(g);
  }
  if (testModels.length) {
    const g = document.createElement('optgroup');
    g.label = 'Cloud (Test)';
    addOptions(g, testModels);
    sel.appendChild(g);
  }
  if (localModels.length) {
    const g = document.createElement('optgroup');
    g.label = 'Local Models';
    addOptions(g, localModels);
    sel.appendChild(g);
  }
  if (goModels.length) {
    const g = document.createElement('optgroup');
    g.label = '⚡ Go (Overboost)';
    addOptions(g, goModels);
    sel.appendChild(g);
  }

  const hasCurrent = [...sel.options].some((o) => o.value === current);
  if (current && !hasCurrent) {
    const opt = document.createElement('option');
    opt.value = current;
    opt.textContent = current.replace(/:latest$/, '');
    sel.prepend(opt);
  }
  sel.value = current;
  sel.title = `Active model for ${S.mode}: ${current}`;
}

function renderOverboostUI() {
  const on = Boolean(S.settings?.overboostEnabled);
  const badge = $('#overboostTopBadge');
  if (badge) badge.hidden = !on;
  const card = $('#overboostCard');
  if (card) card.classList.toggle('active', on);
  const st = $('#overboostStatusBadge');
  if (st) {
    st.textContent = on ? '⚡ Active' : 'Locked';
    st.className = 'badge-pill' + (on ? ' ok' : '');
  }
  const uRow = $('#overboostUnlockRow');
  const aRow = $('#overboostActiveRow');
  if (uRow) uRow.hidden = on;
  if (aRow) aRow.hidden = !on;
  if (typeof renderComposerMenuSummary === 'function') renderComposerMenuSummary();
}

function setMode(m) {
  const norm = m === 'copilot' ? 'smart' : (m === 'copilot_b' ? 'fast' : (['auto', 'fast', 'smart', 'pacific'].includes(m) ? m : 'auto'));
  S.mode = norm;
  $('#modeControl').dataset.mode = norm;
  $$('#modeSeg button').forEach((b) => {
    const on = b.dataset.mode === norm;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  $('#modeHint').textContent = modeHintText(norm);
  $('#topModel').textContent = norm === 'auto' ? 'Auto' : norm === 'fast' ? 'Fast' : norm === 'smart' ? 'Smart' : 'Pacific';
  renderAvailableModelsDropdown();
}

function setThink(t) {
  S.think = t;
  $$('#thinkSeg button').forEach((b) => b.classList.toggle('on', b.dataset.think === t));
  renderComposerMenuSummary();
}

function applyThemeUI(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  $('#themeIcon use').setAttribute('href', t === 'dark' ? '#i-sun' : '#i-moon');
  if (S.graphView) S.graphView.draw();
}

async function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyThemeUI(next);
  await CW.saveSettings({ theme: next });
}

// ---- Right Slide-Out Panel (identical to mx-GPT webapp)
const PANEL_META = {
  browser: { title: 'Browser', icon: '#i-globe' },
  artifact: { title: 'Artifact', icon: '#i-code' },
  files: { title: 'OS Files & Editor', icon: '#i-folder' },
  graph: { title: 'Project Knowledge Graph', icon: '#i-graph' },
  container: { title: 'Container Sandbox', icon: '#i-box' },
  notes: { title: 'Tasks, Notes & Tools', icon: '#i-book' },
  research: { title: 'Research Desk', icon: '#i-globe' },
  undo: { title: 'Undo History', icon: '#i-undo' },
};

function openPanel(tab, toggleIfSame = false) {
  if (toggleIfSame && S.panelOpen && S.panelTab === tab) {
    closePanel();
    return;
  }
  S.panelOpen = true;
  S.panelTab = tab;
  if (tab !== 'graph') {
    S.graphExpanded = false;
    $('#panel').classList.remove('graph-expanded');
  }
  $('#panel').classList.add('open');
  $('#panel').setAttribute('aria-hidden', 'false');
  const meta = PANEL_META[tab] || PANEL_META.files;
  $('#panelTitle').textContent = meta.title;
  $('#panelIcon use').setAttribute('href', meta.icon);

  $$('.top-actions .ghost-btn[data-panel]').forEach((b) => {
    b.classList.toggle('active', b.dataset.panel === tab);
  });
  $$('.pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === tab));

  if (tab === 'artifact') renderArtifactPane();
  if (tab === 'files' && !S.editor) {
    if (S.activeProject?.path && S.settings?.workspace !== S.activeProject.path) {
      selectProjectById(S.activeProject.id, true);
    } else {
      loadFiles(S.cwd);
      loadOfficeQuickStrip();
    }
  }
  if (tab === 'graph') ensureGraphLoaded();
  if (tab === 'container') { loadContainerStatus(false); loadContainerHistory(); }
  if (tab === 'notes') { loadTasks(); loadAutomations(); loadNotes(); }
  if (tab === 'research') { loadKbStats(); loadBriefs(); }
  if (tab === 'undo') loadUndo();
}

function closePanel() {
  S.panelOpen = false;
  S.graphExpanded = false;
  $('#panel').classList.remove('open', 'graph-expanded');
  $('#panel').setAttribute('aria-hidden', 'true');
  $$('.top-actions .ghost-btn[data-panel]').forEach((b) => b.classList.remove('active'));
}

// ---- Account & Connection Header/Footer State
function isPasswordlessEmail(u) {
  return /^[^@\s]+@grimm\.durag\.com$/i.test(String(u || '').trim());
}

function renderAccountUI() {
  const s = S.settings || {};
  let host = s.endpointType === 'ollama' ? 'Local Ollama' : 'Provider';
  try { if (s.endpointUrl) host = new URL(s.endpointUrl).host; } catch {}
  if (s.endpointType === 'ollama' && /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) host = 'Local Ollama';

  const preset = S.providerPresets.find((p) => p.id === s.providerPreset);
  const displayName = s.endpointType === 'mxgpt'
    ? (s.username ? (s.username.includes('@') ? s.username : `User ${s.username}`) : 'mx-GPT')
    : (s.endpointType === 'ollama' ? 'Local' : (preset?.label || s.endpointType || 'Provider'));

  $('#userName').textContent = displayName;
  $('#userAvatar').textContent = (displayName[0] || 'M').toUpperCase();
  $('#connLabel').textContent = host;
  $('#footProviderBtn').textContent = host;
  $('#modeHint').textContent = modeHintText(S.mode);
  updateGreeting();

  // Sync Settings -> Account tab UI
  wireAccountSettingsOnce();
  if ($('#accSetDisplayName')) {
    $('#accSetDisplayName').textContent = s.username || 'Not signed in';
    $('#accSetAvatar').textContent = ((s.username || 'G')[0] || 'G').toUpperCase();
    $('#accSetEndpointNote').textContent = s.endpointType === 'mxgpt' ? (s.endpointUrl || '') : 'Local mode — no account needed';
    const badge = $('#accSetBadge');
    if (badge) {
      if (isPasswordlessEmail(s.username)) badge.textContent = 'Passwordless · 24/7';
      else if (s.username) badge.textContent = 'Signed In';
      else badge.textContent = 'Guest';
    }
    if ($('#accSetEmail') && !$('#accSetEmail').matches(':focus')) $('#accSetEmail').value = s.username || '';
    if ($('#accSetEndpoint') && !$('#accSetEndpoint').matches(':focus')) $('#accSetEndpoint').value = s.endpointType === 'mxgpt' ? (s.endpointUrl || '') : '';
  }
}

function wireAccountSettingsOnce() {
  if (S._accSetWired) return;
  S._accSetWired = true;
  $('#accSignInBtn')?.addEventListener('click', async () => {
    const email = ($('#accSetEmail')?.value || '').trim();
    const password = $('#accSetPassword')?.value || '';
    const endpointUrl = ($('#accSetEndpoint')?.value || '').trim().replace(/\/+$/, '');
    const st = $('#accSetStatus');
    if (!endpointUrl) { if (st) st.textContent = 'Enter your mx-GPT server URL.'; return; }
    if (!email) { if (st) st.textContent = 'Enter your email or username.'; return; }
    if (!password && !isPasswordlessEmail(email)) {
      if (st) st.textContent = 'Password required for this account.';
      return;
    }
    if (st) st.textContent = 'Signing in & verifying connection…';
    try {
      const saved = await CW.saveSettings({
        endpointType: 'mxgpt',
        endpointUrl,
        username: email,
        password: password || '',
        signedIn: true,
      });
      S.settings = saved.settings || S.settings;
      if ($('#accSetPassword')) $('#accSetPassword').value = '';
      const test = await CW.testEndpoint();
      if (!test?.ok) throw new Error(test?.error || 'Connection test failed');
      renderAccountUI();
      if (st) st.textContent = `Connected as ${email} (${test.models?.length || 0} models available)`;
      toast(`Signed in as ${email}`);
      checkConnectionQuiet();
    } catch (e) {
      if (st) st.textContent = `Sign-in failed: ${e.message}`;
      toast(e.message, 4000);
    }
  });
  $('#accSignOutBtn')?.addEventListener('click', () => $('#settingsLogoutBtn')?.click());
}

function shouldShowLogin() {
  const s = S.settings || {};
  if (s.signedIn) return false;
  // Local-first: a fresh install (Ollama, no models chosen yet) lands on the Ollama login with LAN autodiscovery.
  if (s.endpointType === 'ollama') return !(s.fastModel || s.smartModel);
  if (s.endpointType === 'mxgpt' && s.username && (s.hasPassword || /^[^@\s]+@grimm\.durag\.com$/i.test(String(s.username).trim()))) return false;
  if ((s.endpointType === 'openai' || s.endpointType === 'anthropic') && s.hasApiKey) return false;
  return true;
}

function showLoginScreen() {
  const s = S.settings || {};
  $('#loginUrl').value = s.endpointUrl && s.endpointType === 'mxgpt' ? s.endpointUrl : '';
  $('#loginUser').value = s.username || '';
  $('#loginPw').value = '';
  $('#loginErr').textContent = '';
  $('#lpErr').textContent = '';
  renderLoginProviderChips();
  selectLoginPreset(S.loginPreset || 'ollama');
  $('#loginScreen').hidden = false;
}

function hideLoginScreen() {
  $('#loginScreen').hidden = true;
}

function renderLoginProviderChips() {
  const wrap = $('#loginProviderChips');
  wrap.innerHTML = '';
  for (const p of S.providerPresets.filter((x) => x.id !== 'mxgpt')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'prov-chip' + (S.loginPreset === p.id ? ' on' : '');
    btn.textContent = p.label;
    btn.onclick = () => selectLoginPreset(p.id);
    wrap.appendChild(btn);
  }
}

function pickLocalModels(models = []) {
  const names = models.map((m) => String(m?.name || m || '')).filter((n) => n && !/embed/i.test(n));
  const first = names[0] || '';
  const sizeOf = (n) => { const m = n.match(/(\d+(?:\.\d+)?)\s*b\b/i); return m ? Number(m[1]) : NaN; };
  const sized = names.filter((n) => Number.isFinite(sizeOf(n))).sort((a, b) => sizeOf(a) - sizeOf(b));
  const fast = names.find((n) => /mini|flash|tiny|small|lite/i.test(n)) || sized[0] || first;
  const smart = sized.length ? sized[sized.length - 1] : (names.find((n) => n !== fast) || first);
  return { fast, smart };
}

function selectLoginPreset(id) {
  const p = S.providerPresets.find((x) => x.id === id) || S.providerPresets.find((x) => x.id === 'ollama') || S.providerPresets[0];
  if (!p) return;
  S.loginPreset = p.id;
  $('#lpUrl').value = p.endpointUrl;
  $('#lpFast').value = p.fastModel || '';
  $('#lpSmart').value = p.smartModel || '';
  $('#lpKeyWrap').hidden = p.endpointType === 'ollama';
  const discBox = $('#lpOllamaDiscoverBox');
  if (discBox) {
    discBox.hidden = p.endpointType !== 'ollama';
    if (p.endpointType === 'ollama' && !S._lpOllamaScanned) {
      S._lpOllamaScanned = true;
      runOllamaDiscovery({
        statusEl: $('#lpOllamaDiscoverStatus'),
        listEl: $('#lpOllamaDiscoverList'),
        btnEl: $('#lpDiscoverOllamaBtn'),
        onPick: (srv) => {
          $('#lpUrl').value = srv.url;
          if (srv.models?.length) {
            const { fast, smart } = pickLocalModels(srv.models);
            $('#lpFast').value = fast;
            $('#lpSmart').value = smart;
          }
          toast(`Selected Ollama at ${srv.url} (${srv.modelCount} models)`);
        },
      });
    }
  }
  renderLoginProviderChips();
}

async function checkConnectionQuiet() {
  try {
    const r = await CW.testEndpoint({});
    const host = new URL(r.endpointUrl).host;
    $('#connLabel').textContent = `${host} · ${r.latencyMs}ms`;
    $('#footProviderBtn').textContent = host;
    if (Array.isArray(r.models)) {
      S.availableModels = r.models;
      renderAvailableModelsDropdown();
    }
  } catch {
    const t = S.settings?.endpointType || 'ollama';
    $('#connLabel').textContent = t === 'mxgpt' ? 'Not signed in — click' : (t === 'ollama' ? 'Ollama offline — start Ollama' : 'Provider offline');
    renderAvailableModelsDropdown();
  }
}

// ---- Boot
async function boot() {
  if (!CW) throw new Error('Native Electron preload bridge unavailable');
  const [info, data, prov, projData] = await Promise.all([
    CW.appInfo(),
    CW.getSettings(),
    CW.getProviderPresets(),
    CW.listProjects(),
  ]);
  S.appInfo = info;
  S.settings = data.settings;
  S.providerPresets = prov?.presets || [];
  S.quickFolders = data.quickFolders || [];
  S.projects = projData?.projects || [];
  S.activeProject = projData?.activeProject || null;

  $('#appVersionBadge').textContent = `v${info.version || '3.2.0'}`;
  if ($('#aboutVersion')) $('#aboutVersion').textContent = `v${info.version || '3.2.0'}`;
  applyThemeUI(S.settings.theme || 'light');
  setMode(S.settings.defaultMode || 'copilot');
  setThink(S.settings.think || 'low');
  S.toolWebSearch = S.settings.toolWebSearch !== false;
  S.toolOsFiles = S.settings.toolOsFiles !== false;
  S.containerEnabled = S.settings.toolContainer !== false && S.settings.containerEnabled !== false;
  S.piiShield = Boolean(S.settings.piiShieldEnabled);
  $('#webToggleBtn').classList.toggle('on', S.toolWebSearch);
  $('#filesToggleBtn').classList.toggle('on', S.toolOsFiles);
  $('#containerToggleBtn').classList.toggle('on', S.containerEnabled);
  $('#shieldToggleBtn').classList.toggle('on', S.piiShield);
  S.simpleMode = Boolean(S.settings.simpleChat);
  renderSimpleToggle();
  $('#ctImage').value = S.settings.containerImage || 'python:3.12-slim';
  $('#ctNet').value = S.settings.containerNetwork || 'none';
  $('#ctMount').value = S.settings.containerMountMode || 'rw';
  renderAccountUI();
  renderProjectsList();
  setSidebarScope(S.settings.sidebarScope || 'projects', false);
  renderWorkspaceUI();
  renderAutoAcceptPill();

  if (shouldShowLogin()) {
    showLoginScreen();
  }

  await Promise.all([loadChats(), loadFiles(''), loadOfficeQuickStrip(), loadNotes(), loadTasks(), loadWorkflows(), loadAutomations(), loadKbStats(), loadBriefs(), loadUndo()]);
  checkConnectionQuiet();
  checkUpdatesQuiet();
  loadContainerStatus(false);

  // Single persistent global Cowork stream router (allows multiple chats & models to run simultaneously!)
  CW.onCoworkEvent((pkt) => handleGlobalCoworkEvent(pkt));
  CW.onAutomationEvent((info) => {
    loadAutomations();
    loadBriefs();
    if (info?.type === 'ran') toast(`Automation finished: ${info.automation?.name}`);
    else if (info?.type === 'error') toast(`Automation failed: ${info.error}`, 4500);
  });
  CW.onKbProgress((p) => {
    const el = $('#kbStatus');
    if (el) el.textContent = `Indexing ${p.current}/${p.total}: ${p.file}`;
  });
  $('#ctExecTarget').value = getEffectiveExecTarget();
  syncCodeExecTargetUI();
  renderExecEnvUI();
  renderOverboostUI();
  renderAvailableModelsDropdown();
  renderAutoAcceptPill();

  CW.onUpdateProgress((p) => renderUpdateProgress(p));
  CW.onContainerOutput((ev) => handleContainerOutputChunk(ev));
  CW.onGraphProgress((p) => {
    const pill = $('#graphMappingPill');
    const txt = $('#graphMappingTxt');
    if (p.phase === 'done') {
      pill.hidden = true;
    } else {
      pill.hidden = false;
      txt.textContent = p.message || 'Mapping graph…';
    }
  });

  // If an active project has Auto-Map enabled and no recent graph, map quietly with Fast model
  if (S.activeProject?.autoMapGraph && !shouldShowLogin()) {
    const cached = await CW.getCachedGraph(S.activeProject.id).catch(() => ({ graph: null }));
    if (cached?.graph) {
      S.graphData = cached.graph;
    } else {
      triggerBackgroundGraphMap(S.activeProject);
    }
  }
  CW.onMenuAction(({ action, payload }) => {
    if (action === 'new-task') newChat();
    else if (action === 'pick-folder') pickWorkspaceFolder();
    else if (action === 'open-settings') openSettings();
    else if (action === 'open-updates') openUpdatesModal();
    else if (action === 'open-compare') openCompareModal();
    else if (action === 'quick-ask-clipboard') showQuickClipBar(payload?.text || '');
    else if (action === 'set-mode') setMode(payload);
    else if (action === 'toggle-drawer') S.panelOpen ? closePanel() : openPanel(S.panelTab || 'files');
    else if (action === 'toggle-theme') toggleTheme();
  });

  // Drag & drop local files onto the window to pin them to chat
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const res = await CW.pinDroppedFiles(files);
    if (res?.pinned?.length) {
      for (const p of res.pinned) {
        if (!S.pinnedFiles.includes(p)) S.pinnedFiles.push(p);
      }
      renderPinned();
      if (S.panelOpen && S.panelTab === 'files' && !S.editor) loadFiles(S.cwd);
      toast(`Pinned ${res.pinned.length} file${res.pinned.length > 1 ? 's' : ''}`);
    } else {
      toast('Tip: click + in the composer to attach files from any folder');
    }
  });

  // Global keyboard shortcuts (Ctrl+S saves active file in editor)
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (S.panelOpen && S.panelTab === 'files' && S.editor?.editable) {
        e.preventDefault();
        saveEditorFile();
      }
    }
  });
}

// ---- First-Class Projects, Auto Mode & Standard Execution Environment Controls
function getEffectiveAutoState() {
  const autoEdits = S.activeProject
    ? Boolean(S.activeProject.autoAcceptEdits)
    : Boolean(S.settings?.autoApproveFileActions);
  const autoCode = S.activeProject
    ? Boolean(S.activeProject.autoRunContainer)
    : Boolean(S.settings?.autoApproveContainerRuns);
  return { autoEdits, autoCode, allOn: autoEdits && autoCode, anyOn: autoEdits || autoCode };
}

function getEffectiveExecTarget() {
  const raw = S.activeProject?.codeExecutionTarget || S.settings?.codeExecutionTarget || 'container';
  return raw === 'host' ? 'host' : 'container';
}

function renderSimpleToggle() {
  const btn = $('#simpleToggleBtn');
  if (btn) {
    btn.classList.toggle('on', Boolean(S.simpleMode));
    btn.setAttribute('aria-pressed', S.simpleMode ? 'true' : 'false');
  }
  const grid = document.querySelector('.cm-tools-grid');
  if (grid) grid.classList.toggle('simple-locked', Boolean(S.simpleMode));
}

function renderComposerMenuSummary() {
  const { allOn, anyOn } = getEffectiveAutoState();
  const env = getEffectiveExecTarget();
  const envLabel = env === 'host' ? 'Host' : 'Container';
  const parts = [];
  if (allOn) parts.push('Auto');
  else if (anyOn) parts.push('Partial Auto');
  parts.push(envLabel);
  if (S.piiShield) parts.push('Shield');
  const sumEl = $('#composerMenuSummary');
  if (sumEl) sumEl.textContent = parts.join(' · ');
  const btn = $('#composerMenuBtn');
  if (btn) btn.classList.toggle('has-auto', allOn);
  const foot = $('#cmFootInfo');
  if (foot) {
    const thinkLbl = (S.think || 'low').replace(/^./, (c) => c.toUpperCase());
    foot.textContent = `${envLabel} · Think: ${thinkLbl}${S.settings?.overboostEnabled ? ' · ⚡ Overboost' : ''}`;
  }
}

function renderAutoAcceptPill() {
  const { autoEdits, autoCode, allOn, anyOn } = getEffectiveAutoState();
  const env = getEffectiveExecTarget();
  const pill = $('#autoAcceptTopPill');
  if (pill) {
    pill.classList.toggle('on', anyOn);
    if (allOn) pill.textContent = 'Auto: ON';
    else if (autoCode) pill.textContent = 'Auto-Run: ON';
    else if (autoEdits) pill.textContent = 'Auto-Edit: ON';
    else pill.textContent = 'Auto: Off';
    pill.title = allOn
      ? `Auto Mode ON — auto-runs code (${env.toUpperCase()}), file edits & spreadsheet edits (1-click Undo)`
      : 'Click to turn ON Auto Mode (auto-run code execution in preselected Env + auto-apply file & spreadsheet edits)';
  }
  const cBtn = $('#autoModeToggleBtn');
  if (cBtn) {
    cBtn.classList.toggle('on', anyOn);
    const sp = cBtn.querySelector('span');
    if (sp) sp.textContent = allOn ? 'Auto: ON' : (autoCode ? 'Auto-Run: ON' : (autoEdits ? 'Auto-Edit: ON' : 'Auto: Off'));
    cBtn.title = allOn
      ? `Auto Mode ON (${env.toUpperCase()}) — code runs, file edits & table edits execute automatically`
      : 'Toggle Auto Mode — auto-execute code runs (in preselected Env), file edits & spreadsheet edits';
  }
  renderComposerMenuSummary();
}

function renderExecEnvUI() {
  const env = getEffectiveExecTarget();
  const isHost = env === 'host';
  const pill = $('#execEnvTopPill');
  if (pill) {
    pill.textContent = isHost ? 'Env: Host' : 'Env: Container';
    pill.classList.toggle('host', isHost);
    pill.classList.toggle('on', !isHost);
    pill.title = isHost
      ? 'Standard execution env: On-Machine Local Host (click to switch to Container)'
      : 'Standard execution env: Isolated Container (click to switch to Host)';
  }
  $$('#execEnvSeg button').forEach((b) => {
    const active = b.dataset.env === env;
    b.classList.toggle('on', active);
    b.setAttribute('aria-checked', String(active));
  });
  const sel = $('#ctExecTarget');
  if (sel && sel.value !== env) sel.value = env;
  syncCodeExecTargetUI();
  renderAutoAcceptPill();
}

async function setStandardExecEnv(target, silent = false) {
  const clean = target === 'host' ? 'host' : 'container';
  try {
    const r = await CW.setExecTarget(clean);
    S.settings = r.settings || S.settings;
    if (r.activeProject) {
      S.activeProject = r.activeProject;
      const idx = S.projects.findIndex((x) => x.id === r.activeProject.id);
      if (idx >= 0) S.projects[idx] = r.activeProject;
    }
    renderExecEnvUI();
    renderProjectsList();
    if (!silent) {
      toast(clean === 'host'
        ? 'Standard Env → On-Machine Host (local python3 / node / shell)'
        : 'Standard Env → Isolated Container (Docker / Podman)');
    }
  } catch (e) {
    toast(e.message, 4000);
  }
}

async function toggleUnifiedAutoMode() {
  const { allOn } = getEffectiveAutoState();
  const next = !allOn;
  try {
    const r = await CW.setAutoMode(next);
    S.activeProject = r.activeProject || S.activeProject;
    S.settings = r.settings || S.settings;
    if (S.activeProject) {
      const idx = S.projects.findIndex((x) => x.id === S.activeProject.id);
      if (idx >= 0) S.projects[idx] = S.activeProject;
    }
    renderProjectsList();
    renderAutoAcceptPill();
    const envLabel = getEffectiveExecTarget() === 'host' ? 'Host' : 'Container';
    toast(next
      ? `Auto Mode ON — code runs (${envLabel}), file & table edits run automatically`
      : 'Auto Mode OFF — manual confirmation before running code or edits');
  } catch (e) {
    toast(e.message, 4000);
  }
}

function isChatStreaming(chatId) {
  if (!chatId) return false;
  for (const st of S.activeStreams.values()) {
    if (st.chatId === chatId) return true;
  }
  return false;
}

function getStreamForCurrentView() {
  if (S.chat?.id) {
    for (const st of S.activeStreams.values()) {
      if (st.chatId === S.chat.id) return st;
    }
  }
  if (S.viewingTempStreamId) {
    return S.activeStreams.get(S.viewingTempStreamId) || null;
  }
  return null;
}

function getCurrentQueueKey() {
  return S.chat?.id || S.viewingTempStreamId || '__new__';
}

function renderQueuedBar() {
  const bar = $('#queuedBar');
  if (!bar) return;
  const key = getCurrentQueueKey();
  const q = S.queuedPrompts.get(key) || [];
  if (!q.length) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = '';
  q.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'queued-item';
    if (item.editing) {
      row.innerHTML = `
        <span class="queued-num">Pending #${idx + 1}</span>
        <input type="text" class="queued-edit-inp" value="${esc(item.text)}" />
        <button type="button" class="btn tiny primary" data-qsave>Save</button>
        <button type="button" class="btn tiny" data-qcancel>Cancel</button>`;
      const inp = row.querySelector('.queued-edit-inp');
      const saveEdit = () => {
        const next = inp.value.trim();
        if (next) item.text = next;
        item.editing = false;
        renderQueuedBar();
      };
      row.querySelector('[data-qsave]').onclick = saveEdit;
      row.querySelector('[data-qcancel]').onclick = () => { item.editing = false; renderQueuedBar(); };
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); saveEdit(); }
        if (e.key === 'Escape') { item.editing = false; renderQueuedBar(); }
      };
      setTimeout(() => { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }, 10);
    } else {
      row.innerHTML = `
        <span class="queued-num">Pending #${idx + 1}</span>
        <span class="queued-txt" title="${esc(item.text)}">${esc(item.text)}</span>
        <button type="button" class="btn tiny" data-qedit title="Edit pending message before it sends">Edit</button>
        <button type="button" class="btn tiny" data-qrevert title="Revert pre-send back to composer">Revert</button>
        <button type="button" class="icon-btn sm" data-qdel title="Discard pending message"><svg><use href="#i-x"/></svg></button>`;
      row.querySelector('[data-qedit]').onclick = () => {
        item.editing = true;
        renderQueuedBar();
      };
      row.querySelector('[data-qrevert]').onclick = () => {
        q.splice(idx, 1);
        if (!q.length) S.queuedPrompts.delete(key);
        const inp = $('#promptInput');
        inp.value = item.text;
        inp.style.height = 'auto';
        inp.style.height = Math.min(inp.scrollHeight, 200) + 'px';
        inp.focus();
        updateSendButtonState();
        toast('Reverted pending message to composer');
      };
      row.querySelector('[data-qdel]').onclick = () => {
        q.splice(idx, 1);
        if (!q.length) S.queuedPrompts.delete(key);
        renderQueuedBar();
        toast('Discarded pending message');
      };
    }
    bar.appendChild(row);
  });
}

function queuePromptForCurrentChat(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  const key = getCurrentQueueKey();
  const list = S.queuedPrompts.get(key) || [];
  list.push({ id: 'q_' + Date.now().toString(36), text, editing: false });
  S.queuedPrompts.set(key, list);
  renderQueuedBar();
  updateSendButtonState();
  return true;
}

function updateSendButtonState() {
  const curStream = getStreamForCurrentView();
  const hasDraft = Boolean($('#promptInput')?.value?.trim());
  // If Copilot is busy AND input is empty -> red Stop button; as soon as user types -> terracotta Pre-Send arrow!
  const showStop = Boolean(curStream) && !hasDraft;
  $('#sendBtn').classList.toggle('stop', showStop);
  $('#sendIcon use').setAttribute('href', showStop ? '#i-stop' : '#i-send');
  $('#sendBtn').title = showStop
    ? 'Stop generating in this chat'
    : (curStream ? 'Pre-send follow-up message (Enter)' : 'Send (Enter)');
  renderQueuedBar();
}

function createChatRowEl(c) {
  const row = document.createElement('div');
  const active = S.chat?.id === c.id;
  const live = isChatStreaming(c.id);
  row.className = 'chat-item' + (active ? ' active' : '');
  row.draggable = true;
  row.dataset.chatId = c.id;
  row.innerHTML = `${live ? '<span class="chat-live-dot" title="Generating…"></span>' : ''}<span class="ci-title">${esc(c.title)}</span><button class="ci-del" title="Delete chat"><svg><use href="#i-trash"/></svg></button>`;

  row.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-mxcw-chat', c.id);
    e.dataTransfer.setData('text/plain', c.id);
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    $$('.drag-over').forEach((x) => x.classList.remove('drag-over'));
  });
  row.onclick = (e) => {
    if (e.target.closest('.ci-del')) return;
    openChat(c.id);
  };
  row.querySelector('.ci-del').onclick = async (e) => {
    e.stopPropagation();
    if (isChatStreaming(c.id)) CW.stopCowork(c.id).catch(() => {});
    await CW.deleteChat(c.id);
    if (S.chat?.id === c.id) { S.chat = null; S.messages = []; renderMessages(); updateSendButtonState(); }
    loadChats();
  };
  return row;
}

function renderProjectsList() {
  const list = $('#projectsList');
  list.innerHTML = '';
  const q = S.chatSearch.trim().toLowerCase();
  if (S.activeProject?.id) S.expandedProjects.add(S.activeProject.id);

  if (!S.projects.length) {
    list.innerHTML = '<div class="proj-empty">Click <b>+ Add</b> or drop a folder here to organize project chats &amp; Knowledge Graphs.</div>';
    return;
  }

  for (const p of S.projects) {
    const active = S.activeProject?.id === p.id;
    const projChats = S.chats.filter((c) => c.projectId === p.id && (!q || (c.title || '').toLowerCase().includes(q) || (p.name || '').toLowerCase().includes(q)));
    const isOpen = S.expandedProjects.has(p.id) || Boolean(q && projChats.length);

    const group = document.createElement('div');
    group.className = 'proj-group' + (isOpen ? ' open' : '') + (active ? ' active' : '');
    group.style.setProperty('--proj-color', p.color || '#c96442');
    group.draggable = true;
    group.dataset.projId = p.id;

    const row = document.createElement('div');
    row.className = 'proj-item' + (active ? ' active' : '');
    const folderLabel = p.path.split(/[\\/]/).slice(-1)[0] || p.path;
    const pills = [
      p.graphStats?.fileCount ? `<span class="proj-mini-pill">${p.graphStats.fileCount} files</span>` : `<span class="proj-mini-pill" title="${esc(p.path)}">${esc(folderLabel)}</span>`,
      (p.autoAcceptEdits && p.autoRunContainer) ? '<span class="proj-mini-pill accent">auto</span>' : (p.autoAcceptEdits ? '<span class="proj-mini-pill accent">auto-edit</span>' : ''),
      p.codeExecutionTarget === 'host' ? '<span class="proj-mini-pill">host</span>' : '',
    ].filter(Boolean).join('');

    row.innerHTML = `
      <span class="proj-chev"><svg><use href="#i-chevron-right"/></svg></span>
      <span class="proj-dot" style="background:${esc(p.color || '#c96442')}"></span>
      <span class="proj-meta">
        <span class="proj-name" title="${esc(p.path)}">${esc(p.name)}</span>
      </span>
      <span class="proj-cnt" title="${projChats.length} chat(s)">${projChats.length}</span>
      <button type="button" class="proj-act-btn" data-pact="newchat" title="New chat inside ${esc(p.name)}"><svg><use href="#i-plus"/></svg></button>
      <button type="button" class="proj-act-btn" data-pact="settings" title="Project workspace settings"><svg><use href="#i-settings"/></svg></button>`;

    const badgeRow = document.createElement('div');
    badgeRow.className = 'proj-badge-row';
    badgeRow.innerHTML = pills;

    row.onclick = (e) => {
      if (e.target.closest('.proj-act-btn')) return;
      if (active) {
        if (S.expandedProjects.has(p.id)) S.expandedProjects.delete(p.id);
        else S.expandedProjects.add(p.id);
        renderProjectsList();
      } else {
        S.expandedProjects.add(p.id);
        selectProjectById(p.id);
      }
    };
    row.querySelector('[data-pact="newchat"]').onclick = async (e) => {
      e.stopPropagation();
      S.expandedProjects.add(p.id);
      if (S.activeProject?.id !== p.id) await selectProjectById(p.id, true);
      newChat(p.id);
    };
    row.querySelector('[data-pact="settings"]').onclick = (e) => {
      e.stopPropagation();
      openProjectModal(p);
    };

    // Drag project to reorder OR drop a chat onto this project to move it inside!
    group.addEventListener('dragstart', (e) => {
      if (e.target.closest('.chat-item')) return;
      group.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-mxcw-project', p.id);
    });
    group.addEventListener('dragend', () => {
      group.classList.remove('dragging');
      $$('.drag-over').forEach((x) => x.classList.remove('drag-over'));
    });
    group.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      group.classList.add('drag-over');
    });
    group.addEventListener('dragleave', (e) => {
      if (!group.contains(e.relatedTarget)) group.classList.remove('drag-over');
    });
    group.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      group.classList.remove('drag-over');
      const chatId = e.dataTransfer.getData('application/x-mxcw-chat');
      const dragProjId = e.dataTransfer.getData('application/x-mxcw-project');
      if (chatId) {
        const res = await CW.moveChatToProject({ chatId, projectId: p.id });
        S.chats = res.chats || S.chats;
        if (S.chat?.id === chatId) S.chat.projectId = p.id;
        S.expandedProjects.add(p.id);
        renderSidebarTree();
        toast(`Moved chat → ${p.name}`);
      } else if (dragProjId && dragProjId !== p.id) {
        const ids = S.projects.map((x) => x.id).filter((id) => id !== dragProjId);
        const targetIdx = ids.indexOf(p.id);
        ids.splice(targetIdx >= 0 ? targetIdx : ids.length, 0, dragProjId);
        const r = await CW.reorderProjects(ids);
        S.projects = r.projects || S.projects;
        renderSidebarTree();
      }
    });

    const chatsWrap = document.createElement('div');
    chatsWrap.className = 'proj-chats';
    if (!projChats.length) {
      chatsWrap.innerHTML = '<div class="proj-chat-empty">Drop a chat here or click +</div>';
    } else {
      for (const c of projChats) {
        chatsWrap.appendChild(createChatRowEl(c));
      }
    }

    group.append(row, badgeRow, chatsWrap);
    list.appendChild(group);
  }
}

function renderSidebarTree() {
  renderProjectsList();
  renderChatList();
}

async function selectProjectById(id, quiet = false) {
  try {
    const r = await CW.selectProject(id);
    S.activeProject = r.activeProject;
    S.projects = r.projects || S.projects;
    S.settings = r.settings;
    S.cwd = '';
    S.pinnedFiles = [];
    closeFileEditor(true);
    $('#ctExecTarget').value = getEffectiveExecTarget();
    $('#ctImage').value = S.settings.containerImage || 'python:3.12-slim';
    $('#ctNet').value = S.settings.containerNetwork || 'none';
    $('#ctMount').value = S.settings.containerMountMode || 'rw';
    S.expandedProjects.add(id);
    renderSidebarTree();
    renderWorkspaceUI();
    renderExecEnvUI();
    renderAutoAcceptPill();
    renderPinned();
    loadFiles('');
    loadOfficeQuickStrip();
    loadTasks();
    loadKbStats();
    loadUndo();

    if (r.cachedGraph) {
      S.graphData = r.cachedGraph;
      if (S.panelOpen && S.panelTab === 'graph') renderGraphData(r.cachedGraph);
    } else {
      S.graphData = null;
    }

    if (!quiet) toast(`Project → ${S.activeProject.name}`);
    if (S.activeProject.autoMapGraph) {
      const stale = !r.cachedGraph || (Date.now() - (r.cachedGraph.mappedAt || r.cachedGraph.builtAt || 0) > 5 * 60 * 1000);
      if (stale) triggerBackgroundGraphMap(S.activeProject);
    }
  } catch (e) {
    toast(e.message, 4000);
  }
}

async function triggerBackgroundGraphMap(project) {
  try {
    const res = await CW.mapGraphFast({ projectId: project?.id || '', useFastModel: true });
    if (res?.graph) {
      S.graphData = res.graph;
      if (res.projects) S.projects = res.projects;
      if (res.activeProject) S.activeProject = res.activeProject;
      renderProjectsList();
      if (S.panelOpen && S.panelTab === 'graph') renderGraphData(res.graph);
    }
  } catch {}
}

function openProjectModal(proj = null) {
  S.editingProjectId = proj?.id || null;
  $('#projModalTitle').textContent = proj ? `Project Settings · ${proj.name}` : 'New Project';
  $('#projNameInput').value = proj?.name || '';
  $('#projColorInput').value = proj?.color || '#c96442';
  $('#projPathInput').value = proj?.path || S.settings?.workspace || '';
  $('#projAutoMapChk').checked = proj ? proj.autoMapGraph !== false : true;
  $('#projAutoAcceptChk').checked = proj ? Boolean(proj.autoAcceptEdits) : Boolean(S.settings?.autoApproveFileActions);
  $('#projAutoContainerChk').checked = proj ? Boolean(proj.autoRunContainer) : Boolean(S.settings?.autoApproveContainerRuns);
  $('#projCodeExecTarget').value = proj?.codeExecutionTarget || S.settings?.codeExecutionTarget || 'container';
  $('#projContainerImgInput').value = proj?.containerImage || S.settings?.containerImage || 'python:3.12-slim';
  $('#projContainerNetInput').value = proj?.containerNetwork || S.settings?.containerNetwork || 'none';
  $('#projContainerMountInput').value = proj?.containerMountMode || S.settings?.containerMountMode || 'rw';
  $('#projInstrInput').value = proj?.instructions || '';
  $('#deleteProjectBtn').hidden = !proj;
  $('#projectModal').hidden = false;
  setTimeout(() => $('#projNameInput').focus(), 30);
}

// ---- Workspace & OS Folder Navigation
function renderWorkspaceUI() {
  const ws = S.activeProject?.path || S.settings?.workspace || '';
  const base = S.activeProject?.name || ws.split(/[\\/]/).filter(Boolean).pop() || ws || '/';
  $('#wsTopLabel').textContent = base;
  $('#wsTopPill').title = S.activeProject
    ? `Project: ${S.activeProject.name} (${ws})`
    : `OS Folder: ${ws}`;
  const sep = ws.includes('\\') ? '\\' : '/';
  const cleanCwd = S.cwd ? S.cwd.replace(/\//g, sep) : '';
  $('#osPathInput').value = cleanCwd ? `${ws.replace(/[\\/]+$/, '')}${sep}${cleanCwd}` : ws;

  const q = $('#wsQuick');
  q.innerHTML = '';
  for (const f of S.quickFolders) {
    const btn = document.createElement('button');
    btn.textContent = f.label;
    btn.title = f.path;
    btn.className = ws === f.path ? 'on' : '';
    btn.onclick = () => navigateOsTo(f.path);
    q.appendChild(btn);
  }
}

async function navigateOsTo(targetPath) {
  try {
    const res = await CW.navigateOs(targetPath);
    S.settings = res.settings;
    if (!S.settings.activeProjectId) S.activeProject = null;
    S.cwd = '';
    S.pinnedFiles = [];
    S.searchActive = false;
    $('#fileSearchInput').value = '';
    $('#fileSearchClearBtn').hidden = true;
    closeFileEditor(true);
    renderSidebarTree();
    renderWorkspaceUI();
    renderExecEnvUI();
    renderAutoAcceptPill();
    renderPinned();
    await loadFiles('');
    loadOfficeQuickStrip();
  } catch (e) {
    toast(e.message, 3500);
  }
}

async function pickWorkspaceFolder() {
  const res = await CW.pickFolder();
  if (res.canceled) return;
  S.settings = res.settings;
  S.cwd = '';
  S.pinnedFiles = [];
  closeFileEditor(true);
  renderWorkspaceUI();
  renderPinned();
  openPanel('files');
  await loadFiles('');
  toast(`Workspace → ${res.workspace}`);
}

// ---- Chats Sidebar (grouped like mx-GPT webapp)
function chatGroupLabel(ts) {
  const d = new Date(ts || 0);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= startToday) return 'Today';
  if (d.getTime() >= startToday - 86400000) return 'Yesterday';
  return 'Earlier';
}

async function loadChats() {
  const d = await CW.listChats();
  S.chats = d.chats || [];
  renderSidebarTree();
}

function renderChatList() {
  const list = $('#chatList');
  const q = S.chatSearch.trim().toLowerCase();
  const projectIds = new Set(S.projects.map((p) => p.id));
  // Show chats not assigned to any existing project in the General Chats section
  const unassigned = S.chats.filter((c) => !c.projectId || !projectIds.has(c.projectId));
  const filtered = q ? unassigned.filter((c) => (c.title || '').toLowerCase().includes(q)) : unassigned;
  list.innerHTML = '';

  const hdr = document.createElement('div');
  hdr.className = 'sb-label';
  hdr.textContent = 'General Chats';
  list.appendChild(hdr);

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'sb-empty';
    empty.textContent = q ? 'No matching general chats' : 'Drop a chat here to unassign from a project';
    list.appendChild(empty);
    return;
  }

  let lastGroup = '';
  for (const c of filtered) {
    const grp = chatGroupLabel(c.updated);
    if (grp !== lastGroup) {
      lastGroup = grp;
      const lbl = document.createElement('div');
      lbl.className = 'sb-label';
      lbl.textContent = grp;
      list.appendChild(lbl);
    }
    list.appendChild(createChatRowEl(c));
  }
}

function reattachActiveStreamDom(st) {
  if (!st) return;
  const live = mountLiveAssistantDom(st.assistant.livePhase || 'Working…');
  st.live = live;
  if (!st.assistant.livePhase) live.phaseEl.hidden = true;
  if (st.assistant.queuePos) live.phaseEl.className = 'loading-state queued';
  if (st.assistant.plan || st.assistant.workers?.length) {
    const cp = renderCopilotPanel(st.assistant);
    if (cp) { live.planSlot.hidden = false; live.planSlot.appendChild(cp); }
  }
  if (st.assistant.thinking) {
    live.thinkEl.hidden = false;
    live.thinkSummary.textContent = `Thinking (${st.assistant.thinking.length} chars)`;
    live.thinkPre.textContent = st.assistant.thinking;
    live.thinkPre.scrollTop = live.thinkPre.scrollHeight;
  }
  if (st.assistant.content) {
    live.proseEl.hidden = false;
    live.proseEl.innerHTML = renderMd(st.assistant.content, { msgKey: st.streamId, isStreaming: true });
  }
  scrollFeedIfNearBottom(true);
}

async function openChat(id) {
  closeVaultMainView();
  // Detach live DOM pointers on any background streams without stopping them!
  for (const st of S.activeStreams.values()) st.live = null;
  S.viewingTempStreamId = null;

  const d = await CW.getChat(id);
  S.chat = d.chat;
  // If this chat belongs to a project, quietly activate that project so workspace & graph stay in sync
  if (d.chat.projectId && S.activeProject?.id !== d.chat.projectId && S.projects.some((p) => p.id === d.chat.projectId)) {
    await selectProjectById(d.chat.projectId, true);
  }
  S.messages = [...(d.chat.messages || [])];
  $('#chatTitle').textContent = d.chat.title || 'New chat';
  if (d.chat.mode) setMode(d.chat.mode);

  const activeSt = [...S.activeStreams.values()].find((x) => x.chatId === id);
  renderMessages(true);
  if (activeSt) {
    reattachActiveStreamDom(activeSt);
  }
  renderSidebarTree();
  updateSendButtonState();
}

function setSidebarScope(scope, persist = false) {
  const sc = scope === 'quick' ? 'quick' : 'projects';
  S.sidebarScope = sc;
  const sw = $('#sidebarScopeSwitch');
  if (sw) {
    sw.dataset.scope = sc;
    sw.querySelectorAll('button[data-scope]').forEach((b) => {
      const on = b.dataset.scope === sc;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  const projZone = $('#sbProjectsZone');
  const chatList = $('#chatList');
  if (projZone) projZone.hidden = sc === 'quick';
  if (chatList) chatList.hidden = sc === 'projects';
  const lbl = $('#newChatLabel');
  if (lbl) lbl.textContent = sc === 'quick' ? 'New quick chat' : 'New project chat';
  if (persist) CW.saveSettings({ sidebarScope: sc }).catch(() => {});
}

function newChat(projectIdOverride = undefined) {
  for (const st of S.activeStreams.values()) st.live = null;
  S.viewingTempStreamId = null;
  let pid;
  if (typeof projectIdOverride === 'string') {
    pid = projectIdOverride;
  } else if (S.sidebarScope === 'quick') {
    pid = '';
  } else {
    pid = S.activeProject?.id || '';
  }
  S.chat = { id: null, projectId: pid };
  S.messages = [];
  $('#chatTitle').textContent = pid ? 'New project chat' : 'New quick chat';
  renderMessages(true);
  renderSidebarTree();
  updateSendButtonState();
  $('#promptInput').focus();
}

function getActiveViewContext() {
  if (!S.editor) {
    return { activePanel: S.panelOpen ? S.panelTab : '', openFile: null };
  }
  return {
    activePanel: S.panelOpen ? S.panelTab : 'files',
    openFile: {
      path: S.editor.path,
      name: S.editor.name,
      isTabular: Boolean(S.editorTable),
      sheetIndex: S.editorSheetIndex || 0,
      selectedCell: S.selectedCell ? { ...S.selectedCell } : null,
    },
  };
}

// ---- Messages Rendering (exact mx-GPT webapp layout)
function renderPinned() {
  const bar = $('#pinnedBar');
  const hasOpenCtx = Boolean(S.editor && S.editor.path);
  if (!S.pinnedFiles.length && !S.attachedImages.length && !hasOpenCtx) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const ctxPill = hasOpenCtx
    ? `<span class="ctx-view-pill" title="Copilot automatically sees this open sidebar file &amp; selected cell"><span class="chat-live-dot"></span><span>Live Context: ${esc(S.editor.name)}${S.editorTable && S.selectedCell ? ` · ${esc(S.selectedCell.colLetter)}${S.selectedCell.row + 1}` : ''}</span></span>`
    : '';
  const filePills = S.pinnedFiles.map((p) =>
    `<span class="attach-pill"><svg style="width:14px;height:14px;color:var(--accent)"><use href="#i-file"/></svg><span title="${esc(p)}">${esc(p)}</span><button data-unpin="${esc(p)}" title="Remove"><svg style="width:12px;height:12px"><use href="#i-x"/></svg></button></span>`
  ).join('');
  const imgPills = S.attachedImages.map((im) =>
    `<span class="img-attach-pill"><img src="data:${esc(im.mimeType)};base64,${im.data}" alt="screenshot" /><span>${esc(im.name)}</span><button data-unimg="${esc(im.id)}" title="Remove screenshot"><svg style="width:12px;height:12px"><use href="#i-x"/></svg></button></span>`
  ).join('');
  bar.innerHTML = ctxPill + filePills + imgPills;
  $$('[data-unpin]', bar).forEach((b) => {
    b.onclick = () => {
      S.pinnedFiles = S.pinnedFiles.filter((x) => x !== b.dataset.unpin);
      renderPinned();
      if (S.panelOpen && S.panelTab === 'files' && !S.editor) loadFiles(S.cwd);
    };
  });
  $$('[data-unimg]', bar).forEach((b) => {
    b.onclick = () => {
      S.attachedImages = S.attachedImages.filter((x) => x.id !== b.dataset.unimg);
      renderPinned();
    };
  });
}

function renderDiffLinesHtml(diff) {
  if (!diff) return '';
  if (diff.identical) return '<div class="muted-note" style="padding:10px">Files are identical (0 changes).</div>';
  const rows = (diff.lines || []).map((l) => {
    if (l.type === 'sep') return `<div class="diff-line sep">${esc(l.text)}</div>`;
    const sign = l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' ';
    return `<div class="diff-line ${esc(l.type)}"><span class="ln">${l.oldLine ?? ''}</span><span class="ln">${l.newLine ?? ''}</span><span class="sg">${sign}</span><span>${esc(l.text)}</span></div>`;
  }).join('');
  return rows || '<div class="muted-note" style="padding:10px">No visible diff lines.</div>';
}

function renderCopilotPanel(msg) {
  if (!msg.plan && !(msg.workers && msg.workers.length)) return null;
  const workers = msg.workers || [];
  const running = workers.filter((w) => w.status === 'running').length;
  const failed = workers.filter((w) => w.status === 'error' || w.ok === false).length;
  const done = workers.filter((w) => w.status !== 'running' && !w.error && w.ok !== false).length;
  const totalMs = workers.reduce((acc, w) => acc + (Number(w.elapsedMs) || 0), 0);
  const pct = workers.length ? Math.round(((done + failed) / workers.length) * 100) : 100;

  const panel = document.createElement('details');
  panel.className = 'subagents-panel';
  panel.open = Boolean(running > 0 || failed > 0 || workers.length <= 4);

  const head = document.createElement('summary');
  head.className = 'subagents-header';
  const statChips = [];
  if (running) statChips.push(`<span class="sa-stat-chip running">● ${running} running</span>`);
  if (done) statChips.push(`<span class="sa-stat-chip done">✓ ${done}/${workers.length}</span>`);
  if (failed) statChips.push(`<span class="sa-stat-chip error">✗ ${failed} failed</span>`);
  if (!workers.length) statChips.push(`<span class="sa-stat-chip">Direct</span>`);
  if (totalMs > 0) statChips.push(`<span class="sa-stat-chip">${(totalMs / 1000).toFixed(1)}s</span>`);

  head.innerHTML = `
    <span class="sa-h-icon"><svg><use href="#i-agents"/></svg></span>
    <span class="sa-h-title">${esc(msg.plan?.goal || (workers.length ? 'Subagents & Local Tools' : 'Copilot Orchestration'))}</span>
    <span class="sa-h-stats">${statChips.join('')}</span>`;

  if (workers.length > 1) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'sa-toggle-all';
    toggleBtn.textContent = 'Expand all';
    toggleBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      panel.open = true;
      const cards = panel.querySelectorAll('.subagent-card');
      const allOpen = [...cards].every((c) => c.classList.contains('open'));
      cards.forEach((c) => c.classList.toggle('open', !allOpen));
      toggleBtn.textContent = allOpen ? 'Expand all' : 'Collapse all';
    };
    head.appendChild(toggleBtn);
  }
  panel.appendChild(head);

  if (workers.length) {
    const prog = document.createElement('div');
    prog.className = 'sa-progress-track';
    prog.innerHTML = `<div class="sa-progress-fill${running === 0 && failed === 0 ? ' complete' : ''}" style="width:${pct}%"></div>`;
    panel.appendChild(prog);

    const grid = document.createElement('div');
    grid.className = 'subagents-grid';
    for (const w of workers) {
      const card = document.createElement('div');
      const isRun = w.status === 'running';
      const isErr = w.status === 'error' || w.ok === false;
      const roleClass = w.role ? ` role-${esc(w.role)}` : '';
      card.className = 'subagent-card' + (isRun ? ' running open' : isErr ? ' error open' : '');
      const stat = isRun
        ? `<span class="sa-pill running">Running</span>`
        : isErr
          ? `<span class="sa-pill error">Failed</span>`
          : `<span class="sa-pill done">${w.elapsedMs ? (w.elapsedMs / 1000).toFixed(1) + 's' : 'Done'}${w.tokensPerSec ? ' · ' + w.tokensPerSec + ' t/s' : ''}</span>`;
      const previewTxt = String(w.summary || w.brief || w.stream || w.error || '').replace(/\s+/g, ' ').trim();
      card.innerHTML = `
        <button type="button" class="subagent-head">
          <div class="subagent-top">
            <span class="subagent-role${roleClass}">${esc(w.label || 'Worker')}</span>
            <span class="subagent-model">${esc((w.model || 'fast').replace(/:latest$/, ''))}</span>
            ${stat}
          </div>
          <div class="subagent-task" title="${esc(w.task || '')}">${esc(w.task || '')}</div>
          ${previewTxt ? `<div class="subagent-preview">${esc(previewTxt.slice(0, 140))}</div>` : ''}
        </button>
        <div class="subagent-body" data-worker-body="${esc(w.id || '')}">${esc(w.brief || w.stream || w.error || 'Retrieving…')}</div>`;
      card.querySelector('.subagent-head').onclick = () => card.classList.toggle('open');
      grid.appendChild(card);
    }
    panel.appendChild(grid);
  }
  return panel;
}

function renderEmailCard(draft) {
  const card = document.createElement('div');
  card.className = 'action-card';
  card.innerHTML = `
    <div class="ac-head">
      <div class="ac-title">Email Draft Ready</div>
      <div class="row-gap">
        <button class="btn tiny" data-em="copy">Copy</button>
        <button class="btn tiny" data-em="open">Open in Mail</button>
        <button class="btn tiny" data-em="eml">Save .eml</button>
        <button class="btn tiny primary" data-em="edit">Edit in Studio</button>
      </div>
    </div>
    <div class="ac-row">
      <div class="ac-desc">
        ${draft.to ? `<div><b>To:</b> ${esc(draft.to)}</div>` : ''}
        <div><b>Subject:</b> ${esc(draft.subject || '(No subject)')}</div>
        <div class="ac-reason" style="white-space:pre-wrap;margin-top:5px;color:var(--text-2)">${esc((draft.body || '').slice(0, 300))}${(draft.body || '').length > 300 ? '…' : ''}</div>
      </div>
    </div>`;
  card.querySelector('[data-em="copy"]').onclick = () => {
    navigator.clipboard?.writeText(`To: ${draft.to || ''}\nSubject: ${draft.subject || ''}\n\n${draft.body || ''}`);
    toast('Email copied');
  };
  card.querySelector('[data-em="open"]').onclick = () => CW.openEmlInMail(draft);
  card.querySelector('[data-em="eml"]').onclick = async () => {
    const r = await CW.saveEml(draft);
    if (!r.canceled) toast(`Saved ${r.filePath}`);
  };
  card.querySelector('[data-em="edit"]').onclick = () => {
    loadDraftIntoStudio(draft);
    openPanel('email');
  };
  return card;
}

function renderFileActionsCard(actions) {
  const card = document.createElement('div');
  card.className = 'action-card';
  const pendingCount = actions.filter((a) => a.status === 'pending').length;
  card.innerHTML = `
    <div class="ac-head">
      <div class="ac-title">Proposed Local File Actions (${actions.length})</div>
      ${pendingCount > 0 ? `<button class="btn tiny primary" data-apply-all>Apply All (${pendingCount})</button>` : '<span class="ac-stat">Processed</span>'}
    </div>`;

  for (const act of actions) {
    const row = document.createElement('div');
    row.className = 'ac-row';
    const desc = act.from && act.to
      ? `<code>${esc(act.from)}</code> → <code>${esc(act.to)}</code>`
      : `<code>${esc(act.path || act.to || act.from || '')}</code>`;
    row.innerHTML = `
      <span class="ac-verb ${esc(act.type)}">${esc(act.type)}</span>
      <div class="ac-desc">
        <div>${desc}</div>
        ${act.reason ? `<div class="ac-reason">${esc(act.reason)}</div>` : ''}
        ${act.result ? `<div class="ac-reason">${esc(act.result)}</div>` : ''}
        ${act.diff ? `<details class="diff-box"><summary><span>${act.diff.exists ? 'Diff Preview' : 'New File Preview'}</span><span class="diff-stat-add">+${act.diff.added || 0}</span><span class="diff-stat-del">−${act.diff.removed || 0}</span></summary><div class="diff-viewer">${renderDiffLinesHtml(act.diff)}</div></details>` : ''}
      </div>
      <div class="row-gap"></div>`;
    const btns = row.querySelector('.row-gap');
    if (act.status === 'pending') {
      const appBtn = document.createElement('button');
      appBtn.className = 'btn tiny primary';
      appBtn.textContent = 'Apply';
      appBtn.onclick = async () => {
        appBtn.disabled = true;
        try {
          const r = await CW.executeFileAction(act);
          act.status = 'applied'; act.result = r.summary; act.undoId = r.undoId;
          toast(r.summary);
          loadFiles(S.cwd); loadUndo(); renderMessages();
        } catch (e) {
          act.status = 'error'; act.result = e.message;
          toast(e.message); renderMessages();
        }
      };
      const skBtn = document.createElement('button');
      skBtn.className = 'btn tiny';
      skBtn.textContent = 'Skip';
      skBtn.onclick = () => { act.status = 'skipped'; renderMessages(); };
      btns.append(appBtn, skBtn);
    } else if (act.status === 'applied') {
      const st = document.createElement('span');
      st.className = 'ac-stat'; st.textContent = 'Applied';
      btns.appendChild(st);
      if (act.undoId) {
        const uBtn = document.createElement('button');
        uBtn.className = 'btn tiny'; uBtn.textContent = 'Undo';
        uBtn.onclick = async () => {
          const r = await CW.undoFileAction(act.undoId);
          act.status = 'pending'; act.undoId = null; act.result = r.summary;
          toast(r.summary); loadFiles(S.cwd); loadUndo(); renderMessages();
        };
        btns.appendChild(uBtn);
      }
    } else if (act.status === 'skipped') {
      btns.innerHTML = '<span style="font-size:11px;color:var(--muted)">Skipped</span>';
    } else if (act.status === 'error') {
      btns.innerHTML = '<span class="ac-stat err">Failed</span>';
    }
    card.appendChild(row);
  }

  const allBtn = card.querySelector('[data-apply-all]');
  if (allBtn) {
    allBtn.onclick = async () => {
      allBtn.disabled = true;
      for (const act of actions) {
        if (act.status !== 'pending') continue;
        try {
          const r = await CW.executeFileAction(act);
          act.status = 'applied'; act.result = r.summary; act.undoId = r.undoId;
        } catch (e) {
          act.status = 'error'; act.result = e.message;
        }
      }
      toast('Applied file actions');
      loadFiles(S.cwd); loadUndo(); renderMessages();
    };
  }
  return card;
}

function renderCodeRunsCard(runs) {
  const card = document.createElement('div');
  card.className = 'action-card';
  const hostCount = runs.filter((r) => (r.execTarget || getEffectiveExecTarget()) === 'host').length;
  const allHost = hostCount === runs.length;
  const headerTitle = allHost
    ? `Local Code Execution (${runs.length})`
    : hostCount > 0
      ? `Code Execution (${runs.length})`
      : `Container Code Execution (${runs.length})`;
  const headerBadge = allHost
    ? 'On-Machine Host'
    : hostCount > 0
      ? 'Host & Container'
      : '/workspace mounted';
  card.innerHTML = `<div class="ac-head"><div class="ac-title">${headerTitle}</div><span class="cr-badge${allHost ? ' host' : ''}">${headerBadge}</span></div>`;

  for (const run of runs) {
    const box = document.createElement('div');
    box.style.display = 'flex';
    box.style.flexDirection = 'column';
    box.style.gap = '6px';
    box.style.padding = '9px 10px';
    box.style.borderRadius = '10px';
    box.style.background = 'var(--code-bg)';

    const script = run.code || run.command || '';
    const liveOut = S.containerRunOutputs[run.id] ?? run.output ?? '';
    const isRunning = run.status === 'running';

    const isHost = (run.execTarget || getEffectiveExecTarget()) === 'host';
    if (S.autoContinueAfterCode === undefined) S.autoContinueAfterCode = true;
    box.innerHTML = `
      <div class="ac-head">
        <div class="cr-badges">
          <b style="font-size:12.5px">${esc(run.title || 'Code Run')}</b>
          <span class="cr-badge${isHost ? ' host' : ''}">${isHost ? 'HOST (On-Machine)' : 'CONTAINER'}</span>
          <span class="cr-badge">${esc(run.language || 'bash')}</span>
          ${isHost ? '' : `<span class="cr-badge">${esc(run.image || 'python:3.12-slim')}</span><span class="cr-badge">net:${esc(run.network || 'none')}</span>`}
        </div>
        <div class="row-gap">
          <label class="cr-autocont" title="Automatically continue the AI conversation with the code execution output">
            <input type="checkbox" data-cr-autocont ${S.autoContinueAfterCode ? 'checked' : ''} />
            <span>Auto-continue</span>
          </label>
          ${isRunning
            ? `<button class="btn tiny danger" data-cr-stop>Stop</button>`
            : `<button class="btn tiny primary" data-cr-run>${run.status === 'done' || run.status === 'error' ? 'Re-run' : (isHost ? 'Run on Host' : 'Run in Container')}</button>
               <button class="btn tiny" data-cr-toggle-target title="Switch between Container and On-Machine Host execution">${isHost ? 'Use Container' : 'Run on Host'}</button>`}
          ${liveOut ? `<button class="btn tiny" data-cr-send>Send Output</button>` : ''}
        </div>
      </div>
      ${run.reason ? `<div class="ac-reason">${esc(run.reason)}</div>` : ''}
      <pre class="cr-code">${esc(script)}</pre>
      ${run.status === 'done' ? `<span class="ac-stat">✓ Exit 0 (${run.elapsedMs ? (run.elapsedMs / 1000).toFixed(1) + 's' : 'done'})</span>` : ''}
      ${run.status === 'error' ? `<span class="ac-stat err">✗ Exit ${run.exitCode ?? 1}</span>` : ''}
      ${(liveOut || isRunning) ? `<pre class="cr-term" data-term-id="${esc(run.id)}">${esc(liveOut || (isHost ? 'Running on local host…' : 'Starting container…'))}</pre>` : ''}`;

    const autoContChk = box.querySelector('[data-cr-autocont]');
    if (autoContChk) {
      autoContChk.onchange = () => {
        S.autoContinueAfterCode = autoContChk.checked;
      };
    }

    const togTargetBtn = box.querySelector('[data-cr-toggle-target]');
    if (togTargetBtn) {
      togTargetBtn.onclick = () => {
        run.execTarget = isHost ? 'container' : 'host';
        renderMessages(false);
      };
    }

    const runBtn = box.querySelector('[data-cr-run]');
    if (runBtn) {
      runBtn.onclick = async () => {
        const chosenTarget = run.execTarget || getEffectiveExecTarget();
        run.execTarget = chosenTarget;
        run.status = 'running';
        S.containerRunOutputs[run.id] = '';
        renderMessages(false);
        try {
          const r = await CW.runInContainer({
            runId: run.id,
            title: run.title,
            language: run.language,
            code: run.code,
            command: run.command,
            image: run.image,
            network: run.network,
            mountMode: run.mountMode,
            execTarget: chosenTarget,
          });
          run.status = r.ok ? 'done' : 'error';
          run.exitCode = r.exitCode;
          run.elapsedMs = r.elapsedMs;
          run.output = [r.stdout, r.stderr].filter(Boolean).join('\n').trim() || '(no output)';
          S.containerRunOutputs[run.id] = run.output;
          loadContainerHistory();
          loadFiles(S.cwd);
          loadOfficeQuickStrip();
          renderMessages();

          // Automatically continue AI turn with execution output (rendered as Harness message, not user bubble)
          if (!r.stopped && S.autoContinueAfterCode && !isChatStreaming(S.chat?.id)) {
            const tgtLabel = chosenTarget === 'host' ? 'Host (On-Machine)' : 'Container';
            const out = (run.output || '(no output)').slice(0, 6000);
            const follow = r.ok
              ? `Code executed on ${tgtLabel} for "${run.title || run.language}" (exit 0, ${(r.elapsedMs / 1000).toFixed(1)}s):\n\`\`\`\n${out}\n\`\`\`\nContinue from this result — present the outcome or take the next step (do not re-run the same script if done).`
              : `Code execution failed on ${tgtLabel} for "${run.title || run.language}" (exit ${r.exitCode ?? 1}):\n\`\`\`\n${out}\n\`\`\`\nDiagnose the error, fix it, and continue.`;
            const harnessMeta = {
              status: r.ok ? 'ok' : 'error',
              label: r.ok ? 'Execution Succeeded' : 'Execution Failed',
              title: `${run.title || run.language} · ${chosenTarget === 'host' ? 'Host' : 'Container'} · Exit ${r.exitCode ?? (r.ok ? 0 : 1)}`,
              output: out,
            };
            setTimeout(() => {
              sendPrompt(follow, { forceChatId: S.chat?.id || null, forceProjectId: S.chat?.projectId, isHarness: true, harnessMeta });
            }, 120);
          }
        } catch (e) {
          run.status = 'error';
          run.output = e.message;
          S.containerRunOutputs[run.id] = e.message;
          toast(e.message, 4500);
          renderMessages();
        }
      };
    }

    const stopBtn = box.querySelector('[data-cr-stop]');
    if (stopBtn) {
      stopBtn.onclick = () => CW.stopContainerRun(run.id);
    }

    const sendBtn = box.querySelector('[data-cr-send]');
    if (sendBtn) {
      sendBtn.onclick = () => {
        const out = (S.containerRunOutputs[run.id] || run.output || '').slice(0, 6000);
        const ok = (run.exitCode ?? 0) === 0 && run.status !== 'error';
        sendPrompt(
          `Here is the execution output for "${run.title}" (exit ${run.exitCode ?? '?'}):\n\`\`\`\n${out}\n\`\`\`\nPlease analyze the result and suggest or take the next step.`,
          {
            isHarness: true,
            harnessMeta: {
              status: ok ? 'ok' : 'error',
              label: ok ? 'Execution Output' : 'Execution Error',
              title: `${run.title || run.language} · Exit ${run.exitCode ?? '?'}`,
              output: out,
            },
          }
        );
      };
    }

    card.appendChild(box);
  }
  return card;
}

function isNearBottom(el, threshold = 100) {
  return (el.scrollHeight - el.scrollTop - el.clientHeight) <= threshold;
}

function scrollFeedIfNearBottom(force = false) {
  const sc = $('#scrollArea');
  if (force || isNearBottom(sc, 110)) {
    sc.scrollTop = sc.scrollHeight;
  }
}

function isHarnessMessage(m) {
  if (!m || m.role !== 'user') return false;
  if (m.isHarness) return true;
  return /^(Code execution (finished|failed)|Code executed on |File actions applied automatically|Here is the (container |host )?execution output)/i.test(String(m.content || '').trim());
}

function renderHarnessMessage(m) {
  const raw = String(m.content || '');
  const meta = m.harnessMeta || {};
  const isErr = meta.status === 'error'
    || /failed|with an error|exit [1-9]/i.test(meta.title || raw.slice(0, 220));
  const statusLabel = meta.label || (isErr ? 'Execution Failed' : 'Execution Succeeded');
  let title = meta.title || '';
  if (!title) {
    const bracket = raw.match(/\[([^\]]+)\]/);
    if (bracket) title = bracket[1];
    else title = raw.split('\n')[0].replace(/:$/, '').slice(0, 96);
  }
  let output = meta.output || '';
  if (!output) {
    const fenced = raw.match(/```(?:\w*)\n([\s\S]*?)```/);
    output = fenced ? fenced[1].trim() : raw;
  }

  const el = document.createElement('div');
  el.className = 'msg harness';
  el.innerHTML = `
    <details class="harness-card ${isErr ? 'err' : 'ok'}">
      <summary class="harness-head">
        <span class="harness-badge">HARNESS</span>
        <span class="harness-status ${isErr ? 'err' : 'ok'}">${isErr ? '✗' : '✓'} ${esc(statusLabel)}</span>
        <span class="harness-title">${esc(title)}</span>
        <span class="harness-toggle">Output ▾</span>
      </summary>
      <pre class="harness-pre">${esc(output || '(no output)')}</pre>
    </details>`;
  return el;
}

function renderAgentTraceGroup(steps) {
  let stepNum = 0;
  let codeRunCount = 0;
  let fileActCount = 0;
  let tableEditCount = 0;
  let workerCount = 0;
  let failCount = 0;

  for (const item of steps) {
    if (item.role === 'assistant') {
      stepNum++;
      codeRunCount += item.codeRuns?.length || 0;
      fileActCount += item.fileActions?.length || 0;
      tableEditCount += item.tableEdits?.length || 0;
      workerCount += item.workers?.length || 0;
      if (item.codeRuns?.some((r) => r.status === 'error')) failCount++;
      if (item.fileActions?.some((a) => a.status === 'error')) failCount++;
    } else if (isHarnessMessage(item)) {
      const meta = item.harnessMeta || {};
      if (meta.status === 'error' || /failed|with an error|exit [1-9]/i.test(meta.title || String(item.content || '').slice(0, 200))) {
        if (!failCount) failCount++;
      }
    }
  }

  const summaryBits = [];
  if (stepNum) summaryBits.push(`${stepNum} step${stepNum > 1 ? 's' : ''}`);
  if (codeRunCount) summaryBits.push(`${codeRunCount} code run${codeRunCount > 1 ? 's' : ''}`);
  if (fileActCount) summaryBits.push(`${fileActCount} file action${fileActCount > 1 ? 's' : ''}`);
  if (tableEditCount) summaryBits.push(`${tableEditCount} sheet edit${tableEditCount > 1 ? 's' : ''}`);
  if (workerCount) summaryBits.push(`${workerCount} worker${workerCount > 1 ? 's' : ''}`);

  const details = document.createElement('details');
  details.className = 'agent-trace' + (failCount ? ' has-err' : '');

  const sum = document.createElement('summary');
  sum.className = 'at-head';
  sum.innerHTML = `
    <span class="harness-badge">HARNESS</span>
    <span class="at-title">${esc(summaryBits.join(' · ') || 'Agent steps')}</span>
    <span class="harness-status ${failCount ? 'err' : 'ok'}">${failCount ? `✗ ${failCount} issue${failCount > 1 ? 's' : ''}` : '✓ Completed'}</span>
    <span class="harness-toggle">Steps ▾</span>`;
  details.appendChild(sum);

  const list = document.createElement('div');
  list.className = 'at-body';

  let idx = 0;
  let prevHadCodeRuns = false;
  for (let i = 0; i < steps.length; i++) {
    const item = steps[i];
    if (isHarnessMessage(item)) {
      const meta = item.harnessMeta || {};
      const raw = String(item.content || '');
      const isErr = meta.status === 'error' || /failed|with an error|exit [1-9]/i.test(meta.title || raw.slice(0, 220));
      // If the previous step already showed the full code run output card, show a compact handoff pill instead of duplicating stdout
      if (prevHadCodeRuns) {
        const pill = document.createElement('div');
        pill.className = 'at-handoff ' + (isErr ? 'err' : 'ok');
        pill.innerHTML = `<span>↪ Harness ${isErr ? 'reported error to Copilot for recovery' : 'fed output to Copilot'}</span>`;
        list.appendChild(pill);
      } else {
        list.appendChild(renderHarnessMessage(item));
      }
      prevHadCodeRuns = false;
      continue;
    }

    idx++;
    prevHadCodeRuns = Boolean(item.codeRuns?.length);
    const stepEl = document.createElement('div');
    stepEl.className = 'at-step';

    const firstLabel = item.codeRuns?.[0]?.title
      || (item.fileActions?.length ? `File edits (${item.fileActions.map((a) => a.path || a.to).filter(Boolean).slice(0, 2).join(', ')})` : '')
      || item.plan?.goal
      || `Step ${idx}`;
    const stepErr = item.codeRuns?.some((r) => r.status === 'error') || item.fileActions?.some((a) => a.status === 'error');
    const tps = item.usage?.tokensPerSec ? `${item.usage.tokensPerSec} t/s` : '';

    const sHead = document.createElement('div');
    sHead.className = 'at-step-head';
    sHead.innerHTML = `
      <span class="at-step-num">${idx}</span>
      <span class="at-step-label">${esc(firstLabel)}</span>
      ${tps ? `<span class="at-step-meta">${esc(tps)}</span>` : ''}
      <span class="harness-status ${stepErr ? 'err' : 'ok'}">${stepErr ? '✗' : '✓'}</span>`;
    stepEl.appendChild(sHead);

    const cp = renderCopilotPanel(item);
    if (cp) stepEl.appendChild(cp);

    if (item.thinking) {
      const th = document.createElement('details');
      th.className = 'think-box';
      th.innerHTML = `<summary>Thinking (${item.thinking.length} chars)</summary><pre>${esc(item.thinking)}</pre>`;
      stepEl.appendChild(th);
    }

    // Omit boilerplate "Prepared 1 code run: ..." text inside trace when cards already show full details
    const cleanProse = String(item.content || '').trim();
    const isBoilerplate = /^Prepared \*\*\d+\*\*/i.test(cleanProse) && (item.codeRuns?.length || item.fileActions?.length || item.tableEdits?.length);
    if (cleanProse && !isBoilerplate) {
      const pr = document.createElement('div');
      pr.className = 'prose at-prose';
      pr.innerHTML = renderMd(cleanProse, { msgKey: item.id || `step_${i}`, isStreaming: false });
      stepEl.appendChild(pr);
    }

    if (item.fileActions?.length) stepEl.appendChild(renderFileActionsCard(item.fileActions));
    if (item.tableEdits?.length) stepEl.appendChild(renderTableEditsCard(item.tableEdits));
    if (item.codeRuns?.length) stepEl.appendChild(renderCodeRunsCard(item.codeRuns));
    list.appendChild(stepEl);
  }

  details.appendChild(list);
  return details;
}

function renderPacificCouncilCard(council, isLive = false) {
  const det = document.createElement('details');
  det.className = 'pacific-card';
  if (isLive || council.phase !== 'executing') det.open = true;

  const winner = council.tally?.winner;
  const totalVotes = council.tally?.totalVotes || 0;
  const agents = Array.isArray(council.agents) ? council.agents : [];
  const proposedCount = agents.filter((a) => a.status === 'proposed' || a.status === 'voted').length;
  const votedCount = agents.filter((a) => a.status === 'voted').length;
  const elapsedSec = council.elapsedMs ? `${(council.elapsedMs / 1000).toFixed(1)}s` : '';

  const statusLbl = council.phase === 'proposals'
    ? `Proposals (${proposedCount}/${agents.length})`
    : council.phase === 'voting'
      ? `Debating & Voting (${votedCount}/${agents.length})`
      : winner
        ? `Winner: ${winner.optionTitle} (${winner.votes}/${totalVotes} votes)`
        : 'Executing winning mandate';

  const sum = document.createElement('summary');
  sum.innerHTML = `
    <span class="pacific-head-left">
      <span class="pacific-badge">Pacific Council</span>
      <span>${esc(statusLbl)}</span>
    </span>
    <span class="pacific-head-right">
      ${elapsedSec ? `<span class="exec-pill">${esc(elapsedSec)}</span>` : ''}
      <span class="pacific-chief-pill">${council.agentCount || agents.length} Agents · Chief ×${council.chiefWeight || 3}</span>
    </span>`;
  det.appendChild(sum);

  const body = document.createElement('div');
  body.className = 'pacific-body';

  // 4-Stage Pipeline Overview Stepper
  const phaseOrder = { proposals: 0, voting: 1, executing: 3 };
  const curStep = council.chief?.status === 'deciding' ? 2 : (phaseOrder[council.phase] ?? 0);
  const steps = [
    { label: `1. Proposals (${proposedCount}/${agents.length})` },
    { label: `2. Debate & Vote (${votedCount}/${agents.length})` },
    { label: `3. Chief ×${council.chiefWeight || 3}` },
    { label: '4. Execute' },
  ];
  const stepper = document.createElement('div');
  stepper.className = 'pacific-stepper';
  steps.forEach((st, idx) => {
    const cls = idx < curStep ? 'done' : idx === curStep ? (council.phase === 'executing' && !isLive ? 'done' : 'active') : '';
    const sEl = document.createElement('div');
    sEl.className = `pacific-step ${cls}`;
    sEl.innerHTML = `<span class="pacific-step-dot"></span><span>${esc(st.label)}</span>`;
    stepper.appendChild(sEl);
  });
  body.appendChild(stepper);

  // Weighted Vote Tally + Voter Chips
  if (council.tally?.ranked?.length) {
    const tallyEl = document.createElement('div');
    tallyEl.className = 'pacific-tally';
    for (const r of council.tally.ranked.filter((x) => x.votes > 0)) {
      const pct = totalVotes > 0 ? Math.round((r.votes / totalVotes) * 100) : 0;
      const isWin = r.id === winner?.id;
      const votersHtml = (r.voters || []).map((v) =>
        `<span class="pacific-voter-chip${v.isChief ? ' chief' : ''}" title="${esc(v.rationale || '')}">${esc(v.isChief ? `Chief ×${v.weight}` : `${v.voterName} (+${v.weight})`)}</span>`
      ).join('');
      const row = document.createElement('div');
      row.className = 'pacific-tally-row';
      row.innerHTML = `
        <span><strong>${esc(r.optionTitle)}</strong>${isWin ? ' <span class="pacific-badge">Winner</span>' : ''}</span>
        <span><strong>${r.votes}</strong>/${totalVotes} (${pct}%)</span>
        <div class="pacific-bar-track"><div class="pacific-bar-fill${isWin ? ' winner' : ''}" style="width:${pct}%"></div></div>
        ${votersHtml ? `<div class="pacific-voters">${votersHtml}</div>` : ''}`;
      tallyEl.appendChild(row);
    }
    body.appendChild(tallyEl);
  }

  // Chief Decision & Collapsible Merged Execution Plan
  if (council.chief?.rationale || council.chief?.mergedPlan) {
    const vd = document.createElement('div');
    vd.className = 'pacific-verdict';
    vd.innerHTML = `
      <div><strong>Pacific Chief (${council.chiefWeight || 3} votes → ${esc(council.chief.voteFor || 'winner')}):</strong> ${esc(council.chief.rationale || '')}</div>
      ${council.chief.mergedPlan ? `<details class="pacific-plan-box"><summary>View Chief's Merged Execution Plan</summary><pre>${esc(council.chief.mergedPlan)}</pre></details>` : ''}`;
    body.appendChild(vd);
  }

  // Click-to-Expand Specialist Cards
  if (agents.length) {
    const grid = document.createElement('div');
    grid.className = 'pacific-grid';
    for (const a of agents) {
      const card = document.createElement('div');
      const isWinnerPick = winner?.id && a.voteFor === winner.id;
      card.className = 'pacific-agent' + (isWinnerPick ? ' winner-pick' : '');
      const voteBadge = a.voteFor ? `1v → ${a.voteFor}` : (a.status === 'proposed' ? 'Proposed' : a.status === 'error' ? 'Error' : 'Thinking…');
      card.innerHTML = `
        <div class="pacific-agent-head">
          <span><span class="pacific-role-tag">${esc(a.badge || 'AGENT')}</span> ${esc(a.name)}</span>
          <span class="exec-pill">${esc(voteBadge)}</span>
        </div>
        ${a.optionTitle ? `<div><strong>${esc(a.optionTitle)}</strong></div>` : ''}
        <div class="pacific-agent-short">
          ${a.proposal ? `<div class="pacific-agent-crit">${esc(a.proposal.slice(0, 120))}${a.proposal.length > 120 ? '…' : ''}</div>` : ''}
          ${a.critique ? `<div class="pacific-agent-crit"><em>Critique:</em> ${esc(a.critique.slice(0, 100))}${a.critique.length > 100 ? '…' : ''}</div>` : ''}
        </div>
        <div class="pacific-agent-full">
          ${a.proposal ? `<div><strong>Proposal:</strong> ${esc(a.proposal)}</div>` : ''}
          ${a.critique ? `<div style="margin-top:4px"><strong>Critique:</strong> ${esc(a.critique)}</div>` : ''}
        </div>`;
      card.onclick = () => card.classList.toggle('open');
      grid.appendChild(card);
    }
    body.appendChild(grid);
  }

  det.appendChild(body);
  return det;
}

function renderInteractivePromptsCard(prompts = []) {
  const wrap = document.createElement('div');
  for (const p of prompts || []) {
    if (!p?.question) continue;
    const card = document.createElement('div');
    card.className = 'ask-card';
    card.innerHTML = `
      <div class="ask-q">${esc(p.question)}</div>
      ${p.context ? `<div class="ask-ctx">${esc(p.context)}</div>` : ''}
      <div class="ask-opts"></div>
      <div class="ask-custom-row">
        <input type="text" placeholder="Or type a custom answer…" />
        <button type="button" class="btn tiny primary">Reply</button>
      </div>`;
    const optsEl = card.querySelector('.ask-opts');
    const sendChoice = (choice) => {
      const txt = String(choice || '').trim();
      if (!txt) return;
      card.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
      sendPrompt(txt);
    };
    for (const opt of p.options || []) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ask-opt-btn';
      b.textContent = opt;
      b.onclick = () => sendChoice(opt);
      optsEl.appendChild(b);
    }
    const inp = card.querySelector('input');
    const btn = card.querySelector('.ask-custom-row button');
    btn.onclick = () => sendChoice(inp.value);
    inp.onkeydown = (e) => { if (e.key === 'Enter') sendChoice(inp.value); };
    wrap.appendChild(card);
  }
  return wrap;
}

function renderStreamlinedActionGroup(m) {
  const fCount = m.fileActions?.length || 0;
  const tCount = m.tableEdits?.length || 0;
  const rCount = m.codeRuns?.length || 0;
  const total = fCount + tCount + rCount;
  if (!total) return null;

  const hasPending = (m.fileActions || []).some((a) => a.status === 'pending')
    || (m.tableEdits || []).some((t) => t.status === 'pending')
    || (m.codeRuns || []).some((r) => r.status === 'pending' || r.status === 'running');
  const hasErrors = (m.fileActions || []).some((a) => a.status === 'error')
    || (m.tableEdits || []).some((t) => t.status === 'error')
    || (m.codeRuns || []).some((r) => r.status === 'error');

  if (total <= 2 && hasPending) {
    const frag = document.createDocumentFragment();
    if (fCount) frag.appendChild(renderFileActionsCard(m.fileActions));
    if (tCount) frag.appendChild(renderTableEditsCard(m.tableEdits));
    if (rCount) frag.appendChild(renderCodeRunsCard(m.codeRuns));
    return frag;
  }

  const det = document.createElement('details');
  det.className = 'exec-activity';
  if (hasPending || hasErrors) det.open = true;

  const pills = [];
  if (fCount) pills.push(`<span class="exec-pill">${fCount} file${fCount > 1 ? 's' : ''}</span>`);
  if (tCount) pills.push(`<span class="exec-pill">${tCount} sheet${tCount > 1 ? 's' : ''}</span>`);
  if (rCount) pills.push(`<span class="exec-pill${hasErrors ? ' err' : ''}">${rCount} run${rCount > 1 ? 's' : ''}</span>`);

  const sum = document.createElement('summary');
  sum.innerHTML = `
    <span>${hasPending ? 'Action Approval / Live Activity' : (hasErrors ? 'Execution Activity (with errors)' : 'Execution Activity')}</span>
    <span class="exec-activity-pills">${pills.join('')}</span>`;
  det.appendChild(sum);

  const inner = document.createElement('div');
  inner.className = 'exec-activity-body';
  if (fCount) inner.appendChild(renderFileActionsCard(m.fileActions));
  if (tCount) inner.appendChild(renderTableEditsCard(m.tableEdits));
  if (rCount) inner.appendChild(renderCodeRunsCard(m.codeRuns));
  det.appendChild(inner);
  return det;
}

function renderMessages(forceScroll = true) {
  const wrap = $('#messages');
  $('#welcome').classList.toggle('hidden', S.messages.length > 0);
  wrap.innerHTML = '';

  let mi = 0;
  while (mi < S.messages.length) {
    const first = S.messages[mi];
    if (first.role === 'user' && !isHarnessMessage(first)) {
      const el = document.createElement('div');
      el.className = 'msg user';
      el.innerHTML = `<div class="bubble">${esc(first.content)}</div>`;
      wrap.appendChild(el);
      mi++;
      continue;
    }

    // Collect all consecutive assistant + harness messages into ONE unified Copilot turn!
    const group = [];
    while (mi < S.messages.length) {
      const cur = S.messages[mi];
      if (cur.role === 'user' && !isHarnessMessage(cur)) break;
      group.push({ msg: cur, idx: mi });
      mi++;
    }

    // Standalone harness message with no assistant message at all
    const lastAssistantPos = group.map((g) => g.msg.role).lastIndexOf('assistant');
    if (lastAssistantPos < 0) {
      for (const g of group) wrap.appendChild(renderHarnessMessage(g.msg));
      continue;
    }

    const priorSteps = group.slice(0, lastAssistantPos).map((g) => g.msg);
    const trailingHarness = group.slice(lastAssistantPos + 1).map((g) => g.msg);
    const { msg: m, idx: finalIdx } = group[lastAssistantPos];
    const msgKey = m.id || `m_${finalIdx}`;

    const el = document.createElement('div');
    el.className = 'msg assistant';

    const av = document.createElement('div');
    av.className = 'msg-avatar';
    av.innerHTML = '<svg><use href="#i-star"/></svg>';
    el.appendChild(av);

    const body = document.createElement('div');
    body.className = 'msg-body';

    // Grouped collapsible Agent + Harness timeline for all prior intermediate steps
    if (priorSteps.length) {
      body.appendChild(renderAgentTraceGroup(priorSteps));
    }

    if (m.livePhase) {
      const ph = document.createElement('div');
      ph.className = 'loading-state' + (m.queuePos ? ' queued' : '');
      ph.innerHTML = `<span class="mini-spin"></span><span>${esc(m.livePhase)}</span>`;
      body.appendChild(ph);
    }

    const cp = renderCopilotPanel(m);
    if (cp) body.appendChild(cp);

    if (m.pacific) body.appendChild(renderPacificCouncilCard(m.pacific, Boolean(m.streaming)));
    if (m.thinking) {
      const th = document.createElement('details');
      th.className = 'think-box';
      th.innerHTML = `<summary>Thinking (${m.thinking.length} chars)</summary><pre>${esc(m.thinking)}</pre>`;
      body.appendChild(th);
    }

    // Tool calls, file/spreadsheet edits, code runs & harness activity render ABOVE final output text
    const actGroup = renderStreamlinedActionGroup(m);
    if (actGroup) body.appendChild(actGroup);
    if (trailingHarness.length) {
      for (const hm of trailingHarness) body.appendChild(renderHarnessMessage(hm));
    }

    if (m.content) {
      const pr = document.createElement('div');
      pr.className = 'prose';
      pr.innerHTML = renderMd(m.content, { msgKey, isStreaming: Boolean(m.streaming) });
      body.appendChild(pr);
    }
    if (m.interactivePrompts?.length) {
      body.appendChild(renderInteractivePromptsCard(m.interactivePrompts));
    }
    if (m.graphReady) {
      const gb = document.createElement('div');
      gb.className = 'action-card';
      gb.innerHTML = `
        <div class="ac-head">
          <div class="ac-title">Project Knowledge Graph Mapped (${esc(m.graphReady.projectName || 'Workspace')})</div>
          <button class="btn tiny primary" data-open-graph>Open Interactive Graph</button>
        </div>
        <div class="ac-reason">${m.graphReady.stats?.fileCount || 0} files · ${m.graphReady.stats?.importEdges || 0} dependency links · ${m.graphReady.stats?.packageCount || 0} packages</div>`;
      gb.querySelector('[data-open-graph]').onclick = () => openPanel('graph');
      body.appendChild(gb);
    }

    if (m.sources?.length) {
      const sr = document.createElement('div');
      sr.className = 'sources';
      for (const s of m.sources.slice(0, 10)) {
        if (s.type === 'url' && s.url) {
          const b = document.createElement('button');
          b.className = 'src-chip';
          b.innerHTML = `<svg style="width:13px;height:13px;color:var(--accent)"><use href="#i-globe"/></svg><span>${esc(s.title || s.url)}</span>`;
          b.onclick = () => CW.openExternal(s.url);
          sr.appendChild(b);
        } else if (s.path) {
          const b = document.createElement('button');
          b.className = 'src-chip';
          b.innerHTML = `<svg style="width:13px;height:13px;color:var(--accent)"><use href="#i-file"/></svg><span>${esc(s.path)}</span>`;
          b.onclick = () => { openPanel('files'); openFileInEditor(s.path); };
          sr.appendChild(b);
        }
      }
      body.appendChild(sr);
    }

    if (m.shieldSummary?.total > 0) {
      const sh = document.createElement('div');
      sh.className = 'shield-pill';
      sh.innerHTML = `<svg><use href="#i-shield"/></svg><span>Privacy Shield masked ${m.shieldSummary.total} sensitive item${m.shieldSummary.total === 1 ? '' : 's'} &amp; restored locally</span>`;
      body.appendChild(sh);
    }

    if (!m.streaming && m.content) {
      const foot = document.createElement('div');
      foot.className = 'msg-foot-bar';
      const spd = m.usage?.tokensPerSec ? `${m.usage.tokensPerSec} t/s` : '';
      const modeLbl = m.mode === 'copilot_b' ? 'Copilot (B)' : m.mode === 'pacific' ? 'Pacific Council' : (m.mode || 'copilot');
      const info = [modeLbl, m.model ? m.model.replace(/:latest$/, '') : '', spd].filter(Boolean).join(' · ');
      const span = document.createElement('span');
      span.textContent = info;
      const docTitle = (m.plan?.goal || S.chat?.title || 'mx-Cowork Report').slice(0, 80);

      const cpBtn = document.createElement('button');
      cpBtn.textContent = 'Copy';
      cpBtn.onclick = () => { navigator.clipboard?.writeText(m.content); toast('Copied'); };

      const docxBtn = document.createElement('button');
      docxBtn.textContent = 'Word';
      docxBtn.title = 'Export as formatted Microsoft Word (.docx)';
      docxBtn.onclick = async () => {
        try {
          const r = await CW.exportDocx({ title: docTitle, markdown: m.content });
          if (!r.canceled) toast(`Exported Word → ${r.filePath}`);
        } catch (e) { toast(e.message, 4000); }
      };

      const xlsxBtn = document.createElement('button');
      xlsxBtn.textContent = 'Excel';
      xlsxBtn.title = 'Export tables as Excel workbook (.xlsx)';
      xlsxBtn.onclick = async () => {
        try {
          const r = await CW.exportXlsx({ title: docTitle, markdown: m.content });
          if (!r.canceled) toast(`Exported Excel → ${r.filePath}`);
        } catch (e) { toast(e.message, 4000); }
      };

      const pdfBtn = document.createElement('button');
      pdfBtn.textContent = 'PDF';
      pdfBtn.title = 'Export as print-ready PDF';
      pdfBtn.onclick = async () => {
        try {
          const r = await CW.exportPdf({ title: docTitle, markdown: m.content });
          if (!r.canceled) toast(`Exported PDF → ${r.filePath}`);
        } catch (e) { toast(e.message, 4000); }
      };

      const svBtn = document.createElement('button');
      svBtn.textContent = 'Save Brief';
      svBtn.onclick = async () => {
        await CW.saveBrief({
          title: docTitle,
          markdown: m.content,
          sources: m.sources || [],
        });
        toast('Saved to Research Desk');
        loadBriefs();
      };
      foot.append(span, cpBtn, docxBtn, xlsxBtn, pdfBtn, svBtn);
      body.appendChild(foot);
    }

    el.appendChild(body);
    wrap.appendChild(el);
  }
  scrollFeedIfNearBottom(forceScroll);
}

// Create a dedicated, non-rebuilt DOM container for the active streaming turn (zero jitter!)
function mountLiveAssistantDom(initialPhase) {
  const wrap = $('#messages');
  $('#welcome').classList.add('hidden');
  const el = document.createElement('div');
  el.className = 'msg assistant';

  const av = document.createElement('div');
  av.className = 'msg-avatar';
  av.innerHTML = '<svg><use href="#i-star"/></svg>';
  el.appendChild(av);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const phaseEl = document.createElement('div');
  phaseEl.className = 'loading-state';
  phaseEl.innerHTML = `<span class="mini-spin"></span><span class="phase-txt">${esc(initialPhase)}</span>`;
  body.appendChild(phaseEl);

  const planSlot = document.createElement('div');
  planSlot.hidden = true;
  body.appendChild(planSlot);

  const thinkEl = document.createElement('details');
  thinkEl.className = 'think-box';
  thinkEl.hidden = true;
  const thinkSummary = document.createElement('summary');
  thinkSummary.textContent = 'Thinking…';
  const thinkPre = document.createElement('pre');
  thinkEl.append(thinkSummary, thinkPre);
  body.appendChild(thinkEl);

  const cardsSlot = document.createElement('div');
  cardsSlot.style.display = 'flex';
  cardsSlot.style.flexDirection = 'column';
  cardsSlot.style.gap = '10px';
  body.appendChild(cardsSlot);

  const proseEl = document.createElement('div');
  proseEl.className = 'prose';
  proseEl.hidden = true;
  body.appendChild(proseEl);

  el.appendChild(body);
  wrap.appendChild(el);
  scrollFeedIfNearBottom(true);

  return {
    el,
    phaseEl,
    phaseTxt: phaseEl.querySelector('.phase-txt'),
    planSlot,
    thinkEl,
    thinkSummary,
    thinkPre,
    proseEl,
    cardsSlot,
  };
}

// ---- Concurrent Multi-Model Stream Router (switching chats/tabs never interrupts or mixes streams!)
function isViewingStream(st) {
  if (!st) return false;
  if (st.chatId) return S.chat?.id === st.chatId;
  return S.viewingTempStreamId === st.streamId;
}

function syncStreamArtifacts(st, isStillStreaming) {
  if (!isViewingStream(st)) return;
  const msgKey = isStillStreaming ? st.streamId : (st.assistant.id || st.streamId);
  const arts = extractArtifactsFromText(st.assistant.content, msgKey, isStillStreaming);
  if (!arts.length) return;
  for (const a of arts) S.artifacts.set(a.id, a);
  const latest = arts[arts.length - 1];

  if (latest.streaming) {
    if (st.autoOpenedArtId !== latest.id) {
      st.autoOpenedArtId = latest.id;
      S.artifactUserPickedTab = false;
      openArtifact(latest, 'code', { isAuto: true });
    } else if (S.panelOpen && S.panelTab === 'artifact' && S.activeArtifactId === latest.id) {
      renderArtifactPane();
    }
  } else if (!st.completedArtIds.has(latest.id)) {
    st.completedArtIds.add(latest.id);
    const wasStreamingThis = Boolean(st.autoOpenedArtId);
    st.autoOpenedArtId = latest.id;
    if (wasStreamingThis) {
      S.activeArtifactId = latest.id;
      if (!S.artifactUserPickedTab) S.artifactTab = 'preview';
      openPanel('artifact', false);
      renderArtifactPane();
    } else {
      openArtifact(latest, 'preview', { isAuto: true });
    }
  }
}

function flushStreamProse(st) {
  st.proseTimer = null;
  if (!st.assistant.content || !isViewingStream(st) || !st.live?.el?.isConnected) return;
  const sc = $('#scrollArea');
  const stick = isNearBottom(sc, 110);
  st.live.proseEl.hidden = false;
  st.live.proseEl.innerHTML = renderMd(st.assistant.content, { msgKey: st.streamId, isStreaming: true });
  syncStreamArtifacts(st, true);
  if (stick) sc.scrollTop = sc.scrollHeight;
}

function flushStreamThink(st) {
  st.thinkTimer = null;
  if (!st.pendingThink) return;
  const chunk = st.pendingThink;
  st.pendingThink = '';
  if (!isViewingStream(st) || !st.live?.el?.isConnected) return;
  st.live.thinkEl.hidden = false;
  st.live.thinkSummary.textContent = `Thinking (${st.assistant.thinking.length} chars)`;
  const preNearBot = isNearBottom(st.live.thinkPre, 40);
  st.live.thinkPre.append(document.createTextNode(chunk));
  if (preNearBot) st.live.thinkPre.scrollTop = st.live.thinkPre.scrollHeight;
}

function refreshStreamPlanPanel(st) {
  if (!isViewingStream(st) || !st.live?.el?.isConnected) return;
  st.live.planSlot.innerHTML = '';
  let hasAny = false;
  if (st.assistant.pacific) {
    st.live.planSlot.appendChild(renderPacificCouncilCard(st.assistant.pacific, true));
    hasAny = true;
  }
  const cp = renderCopilotPanel(st.assistant);
  if (cp) {
    st.live.planSlot.appendChild(cp);
    hasAny = true;
  }
  st.live.planSlot.hidden = !hasAny;
}

function handleGlobalCoworkEvent({ streamId: sid, event: ev, data: d }) {
  const st = S.activeStreams.get(sid);
  if (!st) return;
  const viewing = isViewingStream(st);
  const live = viewing && st.live?.el?.isConnected ? st.live : null;

  if (ev === 'chat' && d.chat) {
    // Migrate any pre-sent queued messages from temp streamId to real chat.id
    const tmpQ = S.queuedPrompts.get(sid);
    if (tmpQ?.length) {
      const existing = S.queuedPrompts.get(d.chat.id) || [];
      S.queuedPrompts.set(d.chat.id, [...existing, ...tmpQ]);
      S.queuedPrompts.delete(sid);
    }
    st.chatId = d.chat.id;
    if (viewing) {
      S.chat = d.chat;
      S.viewingTempStreamId = null;
      $('#chatTitle').textContent = d.chat.title || 'New chat';
      renderQueuedBar();
    }
    loadChats();
  } else if (ev === 'copilot_cursor') {
    if (viewing && d?.path) {
      startCopilotReadingCursor(d.path, d.label || `Reading ${d.path}…`);
    }
  } else if (ev === 'phase') {
    st.assistant.queuePos = 0;
    st.assistant.livePhase = d.label || d.phase;
    if (live) {
      live.phaseEl.hidden = false;
      live.phaseEl.className = 'loading-state';
      live.phaseTxt.textContent = st.assistant.livePhase;
    }
  } else if (ev === 'queue') {
    if (d.acquired || !d.position) {
      st.assistant.queuePos = 0;
      st.assistant.livePhase = 'Preparing response…';
      if (live) live.phaseEl.className = 'loading-state';
    } else {
      st.assistant.queuePos = d.position;
      st.assistant.livePhase = `Queued #${d.position}${d.runningLabel ? ` · waiting for ${d.runningLabel}` : ''}`;
      if (live) live.phaseEl.className = 'loading-state queued';
    }
    if (live) {
      live.phaseEl.hidden = false;
      live.phaseTxt.textContent = st.assistant.livePhase;
    }
  } else if (ev === 'shield') {
    st.assistant.shieldSummary = d;
    if (viewing && d?.total > 0) {
      toast(`Privacy Shield masked ${d.total} sensitive item${d.total === 1 ? '' : 's'} locally`);
    }
  } else if (ev === 'pacific_state') {
    st.assistant.pacific = d;
    refreshStreamPlanPanel(st);
    scrollFeedIfNearBottom(true);
  } else if (ev === 'copilot_plan') {
    st.assistant.plan = d;
    refreshStreamPlanPanel(st);
  } else if (ev === 'worker_start') {
    st.assistant.workers.push({ ...d, status: 'running', stream: '' });
    refreshStreamPlanPanel(st);
  } else if (ev === 'worker_delta') {
    const w = st.assistant.workers.find((x) => x.id === d.id);
    if (w) {
      w.stream = (w.stream || '') + (d.delta || '');
      if (live) {
        const bodyEl = live.planSlot.querySelector(`[data-worker-body="${CSS.escape(d.id)}"]`);
        if (bodyEl) bodyEl.textContent = w.stream;
      }
    }
  } else if (ev === 'worker_done') {
    const w = st.assistant.workers.find((x) => x.id === d.id);
    if (w) { Object.assign(w, d, { status: d.ok ? 'done' : 'error' }); refreshStreamPlanPanel(st); }
  } else if (ev === 'thinking') {
    st.assistant.queuePos = 0;
    st.assistant.livePhase = 'Thinking…';
    if (live) {
      live.phaseEl.hidden = false;
      live.phaseEl.className = 'loading-state';
      live.phaseTxt.textContent = 'Thinking…';
    }
    const delta = d.delta || '';
    if (delta) {
      st.assistant.thinking += delta;
      st.pendingThink += delta;
      if (!st.thinkTimer) st.thinkTimer = setTimeout(() => flushStreamThink(st), 90);
    }
  } else if (ev === 'text') {
    st.assistant.livePhase = '';
    if (live) live.phaseEl.hidden = true;
    st.assistant.content += d.delta || '';
    if (!st.proseTimer) st.proseTimer = setTimeout(() => flushStreamProse(st), 75);
  } else if (ev === 'file_actions') {
    st.assistant.fileActions = d;
    if (isViewingStream(st) && st.live?.cardsSlot?.isConnected) {
      st.live.cardsSlot.innerHTML = '';
      const g = renderStreamlinedActionGroup(st.assistant);
      if (g) st.live.cardsSlot.appendChild(g);
      scrollFeedIfNearBottom(true);
    }
  } else if (ev === 'table_edits') {
    st.assistant.tableEdits = d;
    if (viewing && Array.isArray(d) && d.length) {
      const first = d[0];
      if (first.status === 'applied') {
        playCopilotTableEditsLive(first, { applyToDisk: false });
      }
    }
    if (isViewingStream(st) && st.live?.cardsSlot?.isConnected) {
      st.live.cardsSlot.innerHTML = '';
      const g = renderStreamlinedActionGroup(st.assistant);
      if (g) st.live.cardsSlot.appendChild(g);
    }
  } else if (ev === 'code_runs') {
    st.assistant.codeRuns = d;
    if (isViewingStream(st) && st.live?.cardsSlot?.isConnected) {
      const running = (d || []).find((r) => r.status === 'running');
      if (running && st.live.phaseTxt) {
        const tgt = (running.execTarget || getEffectiveExecTarget()) === 'host' ? 'Host' : 'Container';
        st.live.phaseEl.hidden = false;
        st.live.phaseTxt.textContent = `Auto-running ${running.language || 'code'} on ${tgt}…`;
      }
      st.live.cardsSlot.innerHTML = '';
      const g = renderStreamlinedActionGroup(st.assistant);
      if (g) st.live.cardsSlot.appendChild(g);
      scrollFeedIfNearBottom(true);
    }
  } else if (ev === 'interactive_prompt') {
    st.assistant.interactivePrompts = d;
    if (isViewingStream(st) && st.live?.cardsSlot?.isConnected) {
      st.live.cardsSlot.appendChild(renderInteractivePromptsCard(d));
      scrollFeedIfNearBottom(true);
    }
  } else if (ev === 'ui_action') {
    if (viewing && d?.action === 'open_in_sidebar') {
      const panel = d.panel || 'files';
      openPanel(panel, false);
      if (panel === 'files' && d.path) {
        openFileInEditor(d.path);
      }
    } else if (viewing && d?.action === 'open_url' && d.url) {
      toast(`Opened ${d.url} in browser`);
    }
  } else if (ev === 'graph_ready') {
    st.assistant.graphReady = d;
  } else if (ev === 'notes_saved') {
    loadNotes();
    toast(`Saved ${d.length} memory note${d.length > 1 ? 's' : ''}`);
  } else if (ev === 'tasks_saved') {
    loadTasks();
    toast(`Added ${d.length} action item${d.length > 1 ? 's' : ''} to Tasks`);
  } else if (ev === 'sources') {
    st.assistant.sources = d;
  } else if (ev === 'done') {
    if (st.proseTimer) { clearTimeout(st.proseTimer); st.proseTimer = null; }
    if (st.thinkTimer) { clearTimeout(st.thinkTimer); st.thinkTimer = null; }
    stopCopilotReadingCursor();
    Object.assign(st.assistant, d.message || {}, { streaming: false, livePhase: '' });
    S.activeStreams.delete(sid);
    if (isViewingStream(st)) {
      if (!S.messages.includes(st.assistant)) {
        openChat(st.chatId).then(() => syncStreamArtifacts(st, false));
      } else {
        renderMessages(false);
        syncStreamArtifacts(st, false);
      }
      updateSendButtonState();
    } else {
      toast(`Finished: ${d.chat?.title || 'Background chat'}`);
    }
    loadChats();
    const userAskedOpenExcel = /\b(open|öffne|oeffne|zeig|show)\b/i.test(st.userMsg?.content || '')
      && /\b(excel|xlsx|csv|tabelle|spreadsheet)\b/i.test(st.userMsg?.content || '');
    if (d.message?.codeRuns?.some((r) => r.status === 'done' || r.status === 'error')) {
      loadContainerHistory();
      loadFiles(S.cwd);
      loadOfficeQuickStrip().then(() => {
        if (userAskedOpenExcel && isViewingStream(st)) {
          CW.listOfficeFiles().then((res) => {
            const newest = (res?.files || []).find((f) => /\.(xlsx|csv|tsv)$/i.test(f.relPath));
            if (newest) {
              openPanel('files', false);
              openFileInEditor(newest.relPath);
            }
          }).catch(() => {});
        }
      });
    } else if (d.message?.fileActions?.some((a) => a.status === 'applied') || d.message?.tableEdits?.some((t) => t.status === 'applied')) {
      loadFiles(S.cwd);
      loadOfficeQuickStrip();
      loadUndoList();
    }
    // Closed-loop Auto-Continue when Auto Mode executed code blocks in this turn (rendered as Harness message)
    if (d.autoContinuePrompt) {
      setTimeout(() => {
        sendPrompt(d.autoContinuePrompt, {
          forceChatId: st.chatId,
          forceProjectId: st.projectId,
          autoRound: d.nextAutoRound || 1,
          isHarness: true,
          harnessMeta: d.autoContinueHarnessMeta || null,
        });
      }, 150);
      return;
    }
    // Auto-dispatch next pre-sent queued follow-up message for this chat!
    const qKey = st.chatId || sid;
    const qList = S.queuedPrompts.get(qKey);
    if (qList && qList.length) {
      const next = qList.shift();
      if (!qList.length) S.queuedPrompts.delete(qKey);
      renderQueuedBar();
      setTimeout(() => {
        if (next?.text) sendPrompt(next.text, { forceChatId: st.chatId, forceProjectId: st.projectId });
      }, 120);
    }
  } else if (ev === 'stopped') {
    if (st.proseTimer) clearTimeout(st.proseTimer);
    if (st.thinkTimer) clearTimeout(st.thinkTimer);
    stopCopilotReadingCursor();
    st.assistant.streaming = false;
    st.assistant.livePhase = '';
    S.activeStreams.delete(sid);
    if (isViewingStream(st)) {
      renderMessages(false);
      updateSendButtonState();
    }
    loadChats();
  } else if (ev === 'error') {
    if (st.proseTimer) clearTimeout(st.proseTimer);
    if (st.thinkTimer) clearTimeout(st.thinkTimer);
    stopCopilotReadingCursor();
    st.assistant.livePhase = '';
    st.assistant.streaming = false;
    st.assistant.content += `\n\n> **Error:** ${d.message}`;
    S.activeStreams.delete(sid);
    toast(d.message, 5000);
    if (isViewingStream(st)) {
      renderMessages(false);
      updateSendButtonState();
    }
    loadChats();
  }
}

// ---- Send / Stream Cowork Turn (Concurrent Multi-Model Safe + Pre-Send Queue!)
async function sendPrompt(overrideText = null, opts = {}) {
  const { forceChatId = null, forceProjectId = undefined } = opts;
  const curStream = !forceChatId ? getStreamForCurrentView() : null;
  if (curStream && overrideText === null) {
    // Clicking Stop button stops current chat; if user typed text & hit Queue/Enter, queue instead!
    if (curStream.chatId) CW.stopCowork(curStream.chatId).catch(() => {});
    return;
  }
  const input = $('#promptInput');
  const prompt = (overrideText !== null ? overrideText : input.value).trim();
  if (!prompt) return;
  hideSlashMenu();
  $('#quickClipBar').hidden = true;
  if (overrideText === null) { input.value = ''; input.style.height = 'auto'; }

  const streamId = 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const imagesToSend = S.attachedImages.map(({ mimeType, data, name }) => ({ mimeType, data, name }));
  const pinnedToSend = [...S.pinnedFiles];
  const targetChatId = forceChatId || S.chat?.id || null;
  const targetProjectId = forceProjectId !== undefined
    ? forceProjectId
    : (S.chat?.projectId !== undefined
      ? S.chat.projectId
      : (S.sidebarScope === 'quick' ? '' : (S.activeProject?.id || '')));
  const chosenMode = S.mode;
  const chosenThink = S.think;
  const shieldOn = S.piiShield;
  const activeContext = getActiveViewContext();
  const isViewingTarget = !forceChatId || S.chat?.id === forceChatId;

  if (S.attachedImages.length) {
    S.attachedImages = [];
    renderPinned();
  }

  const userMsg = {
    id: 'tmp-u-' + streamId,
    role: 'user',
    content: prompt,
    ...(opts.isHarness ? { isHarness: true, harnessMeta: opts.harnessMeta || null } : {}),
  };
  const initialPhase = chosenMode === 'copilot_b'
    ? 'Copilot (B) planning…'
    : chosenMode === 'copilot'
      ? 'Copilot planning…'
      : 'Connecting…';

  const assistant = {
    id: 'tmp-a-' + streamId,
    role: 'assistant',
    mode: chosenMode,
    content: '',
    thinking: '',
    plan: null,
    workers: [],
    sources: [],
    fileActions: [],
    tableEdits: [],
    codeRuns: [],
    shieldSummary: null,
    livePhase: initialPhase,
    queuePos: 0,
    streaming: true,
  };

  let live = null;
  if (isViewingTarget) {
    S.messages.push(userMsg);
    renderMessages(true);
    S.messages.push(assistant);
    live = mountLiveAssistantDom(initialPhase);
  }

  const st = {
    streamId,
    chatId: targetChatId,
    projectId: targetProjectId,
    userMsg,
    assistant,
    live,
    proseTimer: null,
    thinkTimer: null,
    pendingThink: '',
    autoOpenedArtId: null,
    completedArtIds: new Set(),
  };
  S.activeStreams.set(streamId, st);
  if (!targetChatId && isViewingTarget) S.viewingTempStreamId = streamId;
  updateSendButtonState();
  renderSidebarTree();

  // If user has a file/spreadsheet open right now, immediately start the gentle live reading cursor!
  if (isViewingTarget && activeContext.openFile?.path) {
    startCopilotReadingCursor(activeContext.openFile.path, `Reading ${activeContext.openFile.name}…`);
  }

  // Fire concurrently — user can pre-send follow-ups OR switch chats & run another model!
  CW.runCowork({
    streamId,
    chatId: targetChatId,
    projectId: targetProjectId,
    chatScope: targetProjectId ? 'project' : 'quick',
    mode: chosenMode,
    think: chosenThink,
    prompt,
    pinnedFiles: pinnedToSend,
    images: imagesToSend,
    activeContext,
    piiShield: shieldOn,
    execTarget: getEffectiveExecTarget(),
    autoRound: opts.autoRound || 0,
    isHarness: Boolean(opts.isHarness),
    harnessMeta: opts.harnessMeta || null,
    simple: Boolean(S.simpleMode) && !opts.isHarness,
    toolOverrides: {
      toolWebSearch: S.toolWebSearch,
      toolOsFiles: S.toolOsFiles,
      toolContainer: S.containerEnabled,
    },
  }).catch((e) => {
    if (S.activeStreams.has(streamId)) {
      handleGlobalCoworkEvent({ streamId, event: 'error', data: { message: e.message } });
    }
  });
}

// ---- OS File Browser + Find + Live File Editor
function renderFileCrumbs() {
  const wrap = $('#fileCrumbs');
  wrap.innerHTML = '';
  const rootBtn = document.createElement('button');
  const wsName = (S.settings?.workspace || '/').split(/[\\/]/).filter(Boolean).pop() || '/';
  rootBtn.textContent = wsName;
  rootBtn.onclick = () => loadFiles('');
  wrap.appendChild(rootBtn);

  if (S.cwd) {
    const parts = S.cwd.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const target = acc;
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '/';
      const b = document.createElement('button');
      b.textContent = part;
      b.onclick = () => loadFiles(target);
      wrap.append(sep, b);
    }
  }
}

async function loadFiles(relPath = '') {
  try {
    const d = await CW.listFiles(relPath);
    S.cwd = d.path || '';
    S.searchActive = false;
    $('#fileSearchClearBtn').hidden = true;
    renderWorkspaceUI();
    renderFileCrumbs();

    const list = $('#fileList');
    list.innerHTML = '';
    if (!d.items.length) {
      list.innerHTML = '<div class="sb-empty" style="padding:24px;text-align:center">This folder is empty.</div>';
      return;
    }

    for (const it of d.items) {
      const row = document.createElement('div');
      row.className = 'file-row' + (it.isDir ? ' dir' : '');
      const pinned = S.pinnedFiles.includes(it.relPath);
      row.innerHTML = `
        <span class="file-ico"><svg><use href="${it.isDir ? '#i-folder' : '#i-file'}"/></svg></span>
        <span class="file-main">
          <span class="file-name" title="${esc(it.relPath)}">${esc(it.name)}</span>
        </span>
        ${it.isDir ? '' : `<span class="file-sub">${esc(it.sizeLabel)}</span>`}
        <span class="file-acts ${pinned ? 'pinned' : ''}">
          ${it.isDir ? '' : `<button data-act="pin" class="${pinned ? 'on' : ''}" title="${pinned ? 'Unpin' : 'Pin to chat'}"><svg><use href="#i-pin"/></svg></button>`}
          ${it.isDir ? '' : `<button data-act="edit" title="Edit file"><svg><use href="#i-edit"/></svg></button>`}
          <button data-act="rename" title="Rename"><svg><use href="#i-external"/></svg></button>
          <button data-act="del" class="danger" title="Move to safe trash"><svg><use href="#i-trash"/></svg></button>
        </span>`;

      row.onclick = (e) => {
        if (e.target.closest('.file-acts')) return;
        if (it.isDir) loadFiles(it.relPath);
        else openFileInEditor(it.relPath);
      };
      const pinBtn = row.querySelector('[data-act="pin"]');
      if (pinBtn) pinBtn.onclick = (e) => { e.stopPropagation(); togglePin(it.relPath); };
      const editBtn = row.querySelector('[data-act="edit"]');
      if (editBtn) editBtn.onclick = (e) => { e.stopPropagation(); openFileInEditor(it.relPath); };
      row.querySelector('[data-act="rename"]').onclick = (e) => { e.stopPropagation(); renameItem(it.relPath, it.name); };
      row.querySelector('[data-act="del"]').onclick = async (e) => {
        e.stopPropagation();
        try {
          const r = await CW.deleteFile(it.relPath);
          toast(r.summary);
          loadFiles(S.cwd); loadUndo();
        } catch (err) { toast(err.message); }
      };
      list.appendChild(row);
    }
  } catch (e) {
    $('#fileList').innerHTML = `<div class="sb-empty">Could not read folder: ${esc(e.message)}</div>`;
  }
}

function togglePin(relPath) {
  if (S.pinnedFiles.includes(relPath)) S.pinnedFiles = S.pinnedFiles.filter((x) => x !== relPath);
  else S.pinnedFiles.push(relPath);
  renderPinned();
  if (!S.editor && !S.searchActive) loadFiles(S.cwd);
  updateEditorPinBtn();
}

async function searchLocalFiles() {
  const q = $('#fileSearchInput').value.trim();
  if (!q) { loadFiles(S.cwd); return; }
  S.searchActive = true;
  $('#fileSearchClearBtn').hidden = false;
  $('#fileList').innerHTML = '<div class="sb-empty" style="padding:18px">Searching filenames &amp; file contents…</div>';
  try {
    const d = await CW.searchFiles({ query: q, relPath: S.cwd });
    const list = $('#fileList');
    list.innerHTML = `<div class="sb-label" style="padding:4px 8px 8px">${d.results.length} matches (scanned ${d.scanned} files)</div>`;
    for (const hit of d.results) {
      const row = document.createElement('div');
      row.className = 'file-row';
      const pinned = S.pinnedFiles.includes(hit.relPath);
      row.innerHTML = `
        <span class="file-ico"><svg><use href="#i-file"/></svg></span>
        <span class="file-main">
          <span class="file-name" title="${esc(hit.relPath)}">${esc(hit.relPath)}</span>
          ${hit.snippet ? `<span class="file-snip">${esc(hit.snippet)}</span>` : ''}
        </span>
        <span class="file-sub">${esc(hit.sizeLabel)}</span>
        <span class="file-acts ${pinned ? 'pinned' : ''}">
          <button data-act="pin" class="${pinned ? 'on' : ''}" title="Pin to chat"><svg><use href="#i-pin"/></svg></button>
          <button data-act="edit" title="Open in editor"><svg><use href="#i-edit"/></svg></button>
        </span>`;
      row.onclick = (e) => {
        if (e.target.closest('.file-acts')) return;
        openFileInEditor(hit.relPath);
      };
      row.querySelector('[data-act="pin"]').onclick = (e) => { e.stopPropagation(); togglePin(hit.relPath); searchLocalFiles(); };
      row.querySelector('[data-act="edit"]').onclick = (e) => { e.stopPropagation(); openFileInEditor(hit.relPath); };
      list.appendChild(row);
    }
  } catch (e) { toast(e.message); }
}

// ---- Live OS File Editor
function updateEditorStats() {
  const txt = $('#edTextarea').value;
  const lines = txt ? txt.split('\n').length : 0;
  $('#edStats').textContent = `${lines} lines · ${txt.length} chars`;
  const dirty = S.editor && S.editor.editable && txt !== S.editor.savedContent;
  $('#edDirtyDot').hidden = !dirty;
}

function updateEditorPinBtn() {
  if (!S.editor) return;
  const pinned = S.pinnedFiles.includes(S.editor.path);
  $('#edPinBtn').classList.toggle('primary', pinned);
}

function colToLetter(n) {
  let s = '';
  let idx = n + 1;
  while (idx > 0) {
    const rem = (idx - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    idx = Math.floor((idx - 1) / 26);
  }
  return s;
}

async function loadOfficeQuickStrip() {
  const bar = $('#officeQuickBar');
  if (!bar) return;
  try {
    const d = await CW.listOfficeFiles();
    S.officeFiles = d.files || [];
    if (!S.officeFiles.length) { bar.hidden = true; bar.innerHTML = ''; return; }
    bar.hidden = false;
    bar.innerHTML = '<span class="office-quick-lbl">Office Docs</span>';
    for (const f of S.officeFiles.slice(0, 12)) {
      const extClean = (f.ext || '').replace(/^\./, '').toLowerCase();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'office-chip';
      btn.title = `Open ${f.relPath} (${f.sizeLabel}) in Live Sidebar`;
      btn.innerHTML = `<span class="office-ext ${esc(extClean)}">${esc(extClean.toUpperCase())}</span><span>${esc(f.name)}</span>`;
      btn.onclick = () => openFileInEditor(f.relPath);
      bar.appendChild(btn);
    }
  } catch {
    bar.hidden = true;
  }
}

function getCurrentSheetObj() {
  if (!S.editorTable) return null;
  if (Array.isArray(S.editorTable.sheets) && S.editorTable.sheets.length) {
    const idx = Math.max(0, Math.min(S.editorTable.sheets.length - 1, S.editorSheetIndex || 0));
    return S.editorTable.sheets[idx];
  }
  return { name: 'Sheet1', rows: S.editorTable.rows || [] };
}

function renderSheetTabs() {
  const wrap = $('#edSheetTabs');
  if (!wrap) return;
  const sheets = S.editorTable?.sheets || [];
  if (sheets.length <= 1) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  wrap.hidden = false;
  wrap.innerHTML = '';
  sheets.forEach((sh, idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ed-sheet-tab' + (idx === S.editorSheetIndex ? ' active' : '');
    b.textContent = sh.name || `Sheet${idx + 1}`;
    b.onclick = () => {
      S.editorSheetIndex = idx;
      S.selectedCell = null;
      renderSheetTabs();
      renderEditorTable($('#edTableFilter').value);
      renderPinned();
    };
    wrap.appendChild(b);
  });
}

function renderEditorTable(filterText = '') {
  const sheet = getCurrentSheetObj();
  const grid = $('#edTableGrid');
  if (!sheet || !sheet.rows?.length) {
    grid.innerHTML = '<tbody><tr><td style="color:var(--muted);padding:12px">No table rows found.</td></tr></tbody>';
    $('#edTableStats').textContent = '0 rows';
    return;
  }
  const q = filterText.trim().toLowerCase();
  const allRows = sheet.rows;
  const colCount = Math.max(1, ...allRows.slice(0, 60).map((r) => r.length));
  const indexed = allRows.map((r, rIdx) => ({ r, rIdx }));
  const filtered = q
    ? indexed.filter(({ r, rIdx }) => rIdx === 0 || r.some((c) => String(c || '').toLowerCase().includes(q)))
    : indexed;
  const visible = filtered.slice(0, 260);
  $('#edTableStats').textContent = `${Math.max(0, filtered.length - 1)} rows · ${colCount} cols`;

  const colHdrs = Array.from({ length: colCount }, (_, i) => `<th class="col-hdr">${colToLetter(i)}</th>`).join('');
  const bodyHtml = visible.map(({ r, rIdx }) => {
    const cells = Array.from({ length: colCount }, (_, cIdx) => {
      const val = r[cIdx] ?? '';
      const sel = S.selectedCell && S.selectedCell.row === rIdx && S.selectedCell.col === cIdx ? ' cell-selected' : '';
      const hdrCls = rIdx === 0 ? ' style="font-weight:600;background:color-mix(in srgb, var(--code-bg) 65%, var(--bg-elev))"' : '';
      return `<td data-row="${rIdx}" data-col="${cIdx}" class="${sel}"${hdrCls} title="${colToLetter(cIdx)}${rIdx + 1}: ${esc(val)}">${esc(val)}</td>`;
    }).join('');
    return `<tr><td class="row-num">${rIdx + 1}</td>${cells}</tr>`;
  }).join('');

  grid.innerHTML = `<thead><tr><th class="row-num">#</th>${colHdrs}</tr></thead><tbody>${bodyHtml}</tbody>`;
}

// Click to select cell (shared live with Copilot!) + Double-click for inline editing
$('#edTableGrid').addEventListener('click', (e) => {
  const td = e.target.closest('td[data-row][data-col]');
  if (!td) return;
  const row = Number(td.dataset.row);
  const col = Number(td.dataset.col);
  const sheet = getCurrentSheetObj();
  const val = sheet?.rows?.[row]?.[col] ?? '';
  S.selectedCell = { row, col, colLetter: colToLetter(col), value: String(val) };
  $$('#edTableGrid td.cell-selected').forEach((x) => x.classList.remove('cell-selected'));
  td.classList.add('cell-selected');
  $('#edCellRef').textContent = `${S.selectedCell.colLetter}${row + 1}`;
  renderPinned();
});

$('#edTableGrid').addEventListener('dblclick', (e) => {
  const td = e.target.closest('td[data-row][data-col]');
  if (!td || td.querySelector('input')) return;
  const row = Number(td.dataset.row);
  const col = Number(td.dataset.col);
  const sheet = getCurrentSheetObj();
  if (!sheet?.rows?.[row]) return;
  const prevVal = String(sheet.rows[row][col] ?? '');
  const inp = document.createElement('input');
  inp.className = 'cell-edit-inp';
  inp.value = prevVal;
  td.textContent = '';
  td.appendChild(inp);
  inp.focus();
  inp.select();

  const commit = () => {
    const nextVal = inp.value;
    sheet.rows[row][col] = nextVal;
    td.textContent = nextVal;
    td.title = `${colToLetter(col)}${row + 1}: ${nextVal}`;
    if (nextVal !== prevVal) {
      S.editorTableDirty = true;
      $('#edDirtyDot').hidden = false;
      $('#edSaveBtn').disabled = false;
    }
    if (S.selectedCell && S.selectedCell.row === row && S.selectedCell.col === col) {
      S.selectedCell.value = nextVal;
    }
  };
  inp.onblur = commit;
  inp.onkeydown = (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape') { inp.value = prevVal; inp.blur(); }
  };
});

// ---- Live Animated Copilot Cursor Engine (glides live across .xlsx / .csv cells!)
function moveCopilotCursorToCell(rowIdx, colIdx, label = 'Copilot', editing = false) {
  const cursor = $('#copilotCursor');
  const scroll = $('#edTableScroll');
  const grid = $('#edTableGrid');
  if (!cursor || !scroll || !grid) return;
  const td = grid.querySelector(`td[data-row="${rowIdx}"][data-col="${colIdx}"]`);
  if (!td) return;

  td.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  const scrollRect = scroll.getBoundingClientRect();
  const tdRect = td.getBoundingClientRect();
  const x = Math.max(8, (tdRect.left - scrollRect.left) + scroll.scrollLeft + Math.min(26, tdRect.width * 0.35));
  const y = Math.max(8, (tdRect.top - scrollRect.top) + scroll.scrollTop + Math.min(14, tdRect.height * 0.45));

  cursor.hidden = false;
  cursor.classList.toggle('editing', Boolean(editing));
  $('#copilotCursorLabel').textContent = label;
  cursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;

  $$('#edTableGrid td.cell-ai-scan').forEach((c) => c.classList.remove('cell-ai-scan'));
  if (editing) {
    td.classList.add('cell-ai-edited');
    setTimeout(() => td.classList.remove('cell-ai-edited'), 2200);
  } else {
    td.classList.add('cell-ai-scan');
  }
}

function startCopilotReadingCursor(filePath, label = 'Copilot is inspecting…') {
  if (!S.editor || S.editor.path !== filePath) return;
  const banner = $('#edLiveBanner');
  if (banner) {
    banner.hidden = false;
    $('#edLiveBannerTxt').textContent = label;
  }
  if (!S.editorTable || !S.editorTableMode) return;
  stopCopilotReadingCursor(true);

  const sheet = getCurrentSheetObj();
  const maxR = Math.min(14, (sheet?.rows?.length || 1) - 1);
  const maxC = Math.min(7, Math.max(1, (sheet?.rows?.[0]?.length || 1)) - 1);
  let step = 0;

  const tick = () => {
    if (!S.editor || S.editor.path !== filePath || !S.editorTableMode) {
      stopCopilotReadingCursor();
      return;
    }
    const r = step <= maxC ? 0 : Math.min(maxR, 1 + ((step - maxC) % Math.max(1, maxR)));
    const c = step <= maxC ? step : ((step * 3) % Math.max(1, maxC + 1));
    const ref = `${colToLetter(c)}${r + 1}`;
    moveCopilotCursorToCell(r, c, `Copilot · Reading ${ref}`, false);
    step++;
  };
  tick();
  S.copilotScanTimer = setInterval(tick, 680);
}

function stopCopilotReadingCursor(keepBanner = false) {
  if (S.copilotScanTimer) {
    clearInterval(S.copilotScanTimer);
    S.copilotScanTimer = null;
  }
  $$('#edTableGrid td.cell-ai-scan').forEach((c) => c.classList.remove('cell-ai-scan'));
  const cursor = $('#copilotCursor');
  if (cursor && !keepBanner) cursor.hidden = true;
  const banner = $('#edLiveBanner');
  if (banner && !keepBanner) banner.hidden = true;
}

async function playCopilotTableEditsLive(te, { applyToDisk = true } = {}) {
  if (!te || !te.path || !Array.isArray(te.operations)) return;
  stopCopilotReadingCursor(true);

  // Open the spreadsheet in the right sidebar automatically so the user watches Copilot work live!
  openPanel('files', false);
  if (!S.editor || S.editor.path !== te.path || !S.editorTable) {
    await openFileInEditor(te.path);
  }
  if (!S.editorTable) return;
  if (typeof te.sheetIndex === 'number' && te.sheetIndex !== S.editorSheetIndex) {
    S.editorSheetIndex = Math.max(0, Math.min((S.editorTable.sheets?.length || 1) - 1, te.sheetIndex));
    renderSheetTabs();
    renderEditorTable('');
  }
  setEditorTableMode(true);
  $('#edLiveBanner').hidden = false;
  $('#edLiveBannerTxt').textContent = `Copilot live editing ${te.path} (${te.operations.length} change${te.operations.length === 1 ? '' : 's'})…`;

  const sheet = getCurrentSheetObj();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ensureSize = (rIdx, cIdx) => {
    const colCount = Math.max(cIdx + 1, sheet.rows[0]?.length || 1);
    while (sheet.rows.length <= rIdx) sheet.rows.push(new Array(colCount).fill(''));
    for (const r of sheet.rows) while (r.length < colCount) r.push('');
  };

  for (const op of te.operations) {
    if (!op || !op.op) continue;
    const kind = String(op.op).toLowerCase();
    if (kind === 'set_cell' || kind === 'update_cell') {
      const rIdx = Math.max(0, Number(op.row) || 0);
      const cIdx = Math.max(0, Number(op.col) || 0);
      ensureSize(rIdx, cIdx);
      const ref = `${colToLetter(cIdx)}${rIdx + 1}`;
      moveCopilotCursorToCell(rIdx, cIdx, `Copilot · ${ref} → ${String(op.value ?? '').slice(0, 22)}`, true);
      await sleep(220);
      sheet.rows[rIdx][cIdx] = String(op.value ?? '');
      renderEditorTable($('#edTableFilter').value);
      moveCopilotCursorToCell(rIdx, cIdx, `Copilot · Updated ${ref}`, true);
      await sleep(240);
    } else if (kind === 'add_column') {
      const cIdx = sheet.rows[0]?.length || 0;
      const header = String(op.header || `Col ${cIdx + 1}`);
      const vals = Array.isArray(op.values) ? op.values : [];
      if (!sheet.rows.length) sheet.rows.push([]);
      sheet.rows[0][cIdx] = header;
      renderEditorTable($('#edTableFilter').value);
      moveCopilotCursorToCell(0, cIdx, `Copilot · + Column "${header}"`, true);
      await sleep(260);
      for (let i = 0; i < Math.min(vals.length, 25); i++) {
        const rIdx = i + 1;
        ensureSize(rIdx, cIdx);
        sheet.rows[rIdx][cIdx] = String(vals[i] ?? '');
        renderEditorTable($('#edTableFilter').value);
        moveCopilotCursorToCell(rIdx, cIdx, `Copilot · ${colToLetter(cIdx)}${rIdx + 1} = ${String(vals[i] ?? '').slice(0, 18)}`, true);
        await sleep(160);
      }
      for (let i = 25; i < vals.length; i++) {
        ensureSize(i + 1, cIdx);
        sheet.rows[i + 1][cIdx] = String(vals[i] ?? '');
      }
      if (vals.length > 25) renderEditorTable($('#edTableFilter').value);
    } else if (kind === 'add_row') {
      const vals = Array.isArray(op.values) ? op.values.map((v) => String(v ?? '')) : [];
      const rIdx = sheet.rows.length;
      const cols = Math.max(sheet.rows[0]?.length || 1, vals.length);
      const newRow = new Array(cols).fill('');
      vals.forEach((v, i) => { newRow[i] = v; });
      sheet.rows.push(newRow);
      renderEditorTable($('#edTableFilter').value);
      moveCopilotCursorToCell(rIdx, 0, `Copilot · + Row ${rIdx + 1}`, true);
      await sleep(260);
    }
  }

  if (applyToDisk) {
    try {
      const r = await CW.applyTableEdits(te);
      te.status = 'applied';
      te.undoId = r.undoId;
      te.result = r.summary;
      loadUndo();
      renderMessages(false);
      toast(`Copilot saved ${te.path} (1-click Undo available)`);
    } catch (e) {
      te.status = 'error';
      te.result = e.message;
      toast(e.message, 4000);
    }
  } else {
    // Reload exact persisted spreadsheet from disk so view matches saved file
    try {
      const fresh = await CW.parseTableFile(te.path);
      if (fresh?.sheets?.length) {
        S.editorTable = fresh;
        renderSheetTabs();
        renderEditorTable($('#edTableFilter').value);
      }
    } catch {}
    loadUndo();
  }

  setTimeout(() => stopCopilotReadingCursor(), 1400);
}

function renderTableEditsCard(edits) {
  const card = document.createElement('div');
  card.className = 'action-card';
  card.innerHTML = `<div class="ac-head"><div class="ac-title">Live Spreadsheet Edits (${edits.length})</div><span class="cr-badge">Copilot Cursor</span></div>`;

  for (const te of edits) {
    const row = document.createElement('div');
    row.className = 'ac-row';
    const opPreview = (te.operations || []).slice(0, 4).map((o) => {
      if (o.op === 'set_cell') return `${colToLetter(Number(o.col) || 0)}${(Number(o.row) || 0) + 1}→${o.value}`;
      if (o.op === 'add_column') return `+Col "${o.header}"`;
      if (o.op === 'add_row') return '+Row';
      return o.op;
    }).join(' · ');

    row.innerHTML = `
      <span class="ac-verb write">sheet</span>
      <div class="ac-desc">
        <div><code>${esc(te.path)}</code> · ${esc(te.summary || `${te.operations.length} edits`)}</div>
        <div class="ac-reason">${esc(opPreview)}${te.operations.length > 4 ? ` (+${te.operations.length - 4} more)` : ''}</div>
        ${te.result ? `<div class="ac-reason">${esc(te.result)}</div>` : ''}
      </div>
      <div class="row-gap"></div>`;
    const btns = row.querySelector('.row-gap');

    if (te.status !== 'applied') {
      const liveBtn = document.createElement('button');
      liveBtn.className = 'btn tiny primary';
      liveBtn.textContent = 'Watch & Apply Live';
      liveBtn.onclick = () => playCopilotTableEditsLive(te, { applyToDisk: true });
      btns.appendChild(liveBtn);
    } else {
      const st = document.createElement('span');
      st.className = 'ac-stat'; st.textContent = 'Applied';
      const replayBtn = document.createElement('button');
      replayBtn.className = 'btn tiny';
      replayBtn.textContent = 'Open Sheet';
      replayBtn.onclick = () => { openPanel('files', false); openFileInEditor(te.path); };
      const nativeBtn = document.createElement('button');
      nativeBtn.className = 'btn tiny';
      nativeBtn.textContent = 'Open in Excel/App';
      nativeBtn.title = 'Open directly in Microsoft Excel, LibreOffice Calc, or default OS app';
      nativeBtn.onclick = async () => {
        try { await CW.openFileNative(te.path); } catch (e) { toast(e.message, 4000); }
      };
      btns.append(st, replayBtn, nativeBtn);
      if (te.undoId) {
        const uBtn = document.createElement('button');
        uBtn.className = 'btn tiny'; uBtn.textContent = 'Undo';
        uBtn.onclick = async () => {
          const r = await CW.undoFileAction(te.undoId);
          te.status = 'pending'; te.undoId = null; te.result = r.summary;
          toast(r.summary);
          if (S.editor?.path === te.path) openFileInEditor(te.path);
          loadUndo(); renderMessages(false);
        };
        btns.appendChild(uBtn);
      }
    }
    card.appendChild(row);
  }
  return card;
}

function setEditorTableMode(on) {
  S.editorTableMode = Boolean(on && S.editorTable);
  $('#edTableWrap').hidden = !S.editorTableMode;
  $('#edTextarea').hidden = S.editorTableMode;
  $('#edTableToggleBtn').classList.toggle('primary', S.editorTableMode);
  $('#edTableToggleBtn').innerHTML = `<svg><use href="#i-table"/></svg>${S.editorTableMode ? 'Raw Text' : 'Table'}`;
  if (S.editorTableMode) $('#edSaveBtn').disabled = false;
}

async function openFileInEditor(relPath) {
  try {
    const f = await CW.readFileForEdit(relPath);
    S.editor = { ...f, savedContent: f.content };
    S.editorTable = null;
    S.editorTableMode = false;
    S.editorSheetIndex = 0;
    S.editorTableDirty = false;
    S.selectedCell = { row: 0, col: 0, colLetter: 'A', value: '' };
    stopCopilotReadingCursor();
    $('#filesBrowserView').hidden = true;
    $('#fileEditorView').hidden = false;
    $('#edFileName').textContent = f.name;
    $('#edFilePath').textContent = f.absPath;
    $('#edTextarea').value = f.content;
    $('#edTextarea').readOnly = !f.editable;
    $('#edSaveBtn').disabled = !f.editable;
    $('#edReadonlyNote').hidden = f.editable;

    const isTabular = /\.(csv|tsv|xlsx)$/i.test(f.name || '');
    $('#edTableToggleBtn').hidden = !isTabular;
    $('#edExportXlsxBtn').hidden = !isTabular;
    $('#edTableWrap').hidden = true;
    $('#edTextarea').hidden = false;
    $('#edTableFilter').value = '';
    $('#edCellRef').textContent = 'A1';

    if (isTabular) {
      try {
        const tbl = await CW.parseTableFile(relPath);
        if (tbl?.rows?.length) {
          S.editorTable = tbl;
          S.editor.editable = true; // .xlsx & .csv are both directly editable in the live grid!
          $('#edReadonlyNote').hidden = true;
          $('#edSaveBtn').disabled = false;
          renderSheetTabs();
          renderEditorTable('');
          setEditorTableMode(true);
        }
      } catch {}
    }

    updateEditorStats();
    updateEditorPinBtn();
    renderPinned();
  } catch (e) {
    toast(e.message, 4000);
  }
}

function closeFileEditor(force = false) {
  if (!force && S.editor?.editable && ($('#edTextarea').value !== S.editor.savedContent || S.editorTableDirty)) {
    toast('Closed without saving (use Undo or re-open)');
  }
  stopCopilotReadingCursor();
  S.editor = null;
  S.editorTable = null;
  S.editorTableMode = false;
  S.editorTableDirty = false;
  S.selectedCell = null;
  $('#edTableWrap').hidden = true;
  $('#edTextarea').hidden = false;
  $('#fileEditorView').hidden = true;
  $('#filesBrowserView').hidden = false;
  renderPinned();
}

async function saveEditorFile() {
  if (!S.editor) return;
  try {
    if (S.editorTable && (S.editorTableMode || /\.xlsx$/i.test(S.editor.name || ''))) {
      const sheet = getCurrentSheetObj();
      const r = await CW.saveTableFile({
        path: S.editor.path,
        rows: sheet.rows,
        sheets: S.editorTable.sheets,
        sheetIndex: S.editorSheetIndex,
        delimiter: S.editorTable.delimiter,
      });
      S.editorTableDirty = false;
      $('#edDirtyDot').hidden = true;
      loadUndo();
      toast(r.summary || `Saved ${S.editor.name}`);
      return;
    }
    if (!S.editor.editable) return;
    const content = $('#edTextarea').value;
    const r = await CW.writeFile({ path: S.editor.path, content });
    S.editor.savedContent = content;
    updateEditorStats();
    loadUndo();
    toast(r.summary || `Saved ${S.editor.name}`);
    if (S.activeProject?.autoMapGraph) {
      CW.mapGraphFast({ projectId: S.activeProject.id, useFastModel: false }).then((res) => {
        if (res?.graph) {
          S.graphData = res.graph;
          if (S.panelOpen && S.panelTab === 'graph') renderGraphData(res.graph);
        }
      }).catch(() => {});
    }
  } catch (e) {
    toast(e.message, 4000);
  }
}

async function createNewFile() {
  const name = await askText({
    title: 'New File',
    label: `Create file inside /${S.cwd}`,
    placeholder: 'notes.md',
  });
  if (!name) return;
  const rel = S.cwd ? `${S.cwd}/${name}` : name;
  try {
    await CW.writeFile({ path: rel, content: '' });
    await loadFiles(S.cwd);
    loadUndo();
    openFileInEditor(rel);
    toast(`Created ${rel}`);
  } catch (e) { toast(e.message); }
}

async function createNewFolder() {
  const name = await askText({
    title: 'New Folder',
    label: `Create folder inside /${S.cwd}`,
    placeholder: 'project-docs',
  });
  if (!name) return;
  const rel = S.cwd ? `${S.cwd}/${name}` : name;
  try {
    await CW.mkdir(rel);
    await loadFiles(S.cwd);
    loadUndo();
    toast(`Created folder ${rel}`);
  } catch (e) { toast(e.message); }
}

async function renameItem(relPath, currentName) {
  const nextName = await askText({
    title: 'Rename',
    label: `Rename "${currentName}"`,
    value: currentName,
  });
  if (!nextName || nextName === currentName) return;
  const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  const to = dir ? `${dir}/${nextName}` : nextName;
  try {
    const r = await CW.renameFile({ from: relPath, to });
    toast(r.summary);
    if (S.editor && S.editor.path === relPath) {
      openFileInEditor(to);
    } else {
      loadFiles(S.cwd);
    }
    loadUndo();
  } catch (e) { toast(e.message); }
}

// ---- Persistent Memory Notes & Quick Local Tools
async function loadNotes() {
  try {
    const d = await CW.listNotes();
    S.notes = d.notes || [];
    const list = $('#notesList');
    list.innerHTML = S.notes.length ? '' : '<div class="muted-note">No saved memory notes yet. Add notes here or ask Copilot to "remember" something.</div>';
    for (const n of S.notes) {
      const card = document.createElement('div');
      card.className = 'saved-card';
      card.innerHTML = `
        <div class="sc-row"><b>${esc(n.title)}</b><button class="btn tiny danger">✕</button></div>
        <small style="white-space:pre-wrap;color:var(--text-2)">${esc(n.content.slice(0, 260))}${n.content.length > 260 ? '…' : ''}</small>
        ${n.tags?.length ? `<small>${esc(n.tags.join(' · '))}</small>` : ''}`;
      card.querySelector('button').onclick = async (e) => {
        e.stopPropagation();
        await CW.deleteNote(n.id);
        loadNotes();
      };
      list.appendChild(card);
    }
  } catch {}
}

// ---- Research Desk
async function loadBriefs() {
  const d = await CW.listBriefs();
  S.briefs = d.briefs || [];
  const list = $('#briefsList');
  list.innerHTML = S.briefs.length ? '' : '<div class="muted-note">Save any Copilot answer as a research brief or export to Markdown.</div>';
  for (const b of S.briefs) {
    const card = document.createElement('div');
    card.className = 'saved-card';
    card.innerHTML = `
      <div class="sc-row"><b>${esc(b.title)}</b><button class="btn tiny danger" data-del>✕</button></div>
      <small>${new Date(b.updatedAt).toLocaleString()}</small>
      <div class="row-gap" style="margin-top:4px">
        <button class="btn tiny" data-save-md>Save .md…</button>
      </div>`;
    card.querySelector('[data-del]').onclick = async () => { await CW.deleteBrief(b.id); loadBriefs(); };
    card.querySelector('[data-save-md]').onclick = async () => {
      const r = await CW.exportBriefMd(b);
      if (!r.canceled) { toast(`Saved ${r.filePath}`); loadFiles(S.cwd); }
    };
    list.appendChild(card);
  }
}

async function quickResearch() {
  const q = $('#resSearchInput').value.trim();
  if (!q) return;
  const out = $('#resLive');
  out.innerHTML = '<div class="muted-note">Searching DuckDuckGo + Wikipedia…</div>';
  try {
    const d = await CW.researchSearch(q);
    out.innerHTML = '';
    if (d.wiki) {
      const w = document.createElement('div');
      w.className = 'saved-card';
      w.innerHTML = `<b>Wikipedia: ${esc(d.wiki.title)}</b><small>${esc(d.wiki.extract.slice(0, 200))}…</small>`;
      w.onclick = () => CW.openExternal(d.wiki.url);
      out.appendChild(w);
    }
    for (const r of d.results || []) {
      const c = document.createElement('div');
      c.className = 'saved-card';
      c.innerHTML = `<b>${esc(r.title)}</b><small>${esc(r.snippet.slice(0, 150))}</small>`;
      c.onclick = () => CW.openExternal(r.url);
      out.appendChild(c);
    }
    const askBtn = document.createElement('button');
    askBtn.className = 'btn tiny primary';
    askBtn.textContent = 'Run Copilot Deep Research';
    askBtn.onclick = () => { setMode('copilot'); sendPrompt(`Research "${q}" thoroughly and write a clear, cited executive brief.`); };
    out.appendChild(askBtn);
  } catch (e) {
    out.innerHTML = `<div class="muted-note">Search failed: ${esc(e.message)}</div>`;
  }
}

// ---- Project Git Change Tree & Project-Specific File Undo
const GIT_LANE_COLORS = ['#c96442', '#2563eb', '#7c3aed', '#16a34a', '#d97706', '#0891b2', '#db2777', '#65a30d'];

function renderGitDiffText(diffText) {
  return String(diffText || '').split('\n').map((line) => {
    const safe = esc(line);
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) return `<span class="git-diff-hunk">${safe}</span>`;
    if (line.startsWith('@@')) return `<span class="git-diff-hunk">${safe}</span>`;
    if (line.startsWith('+')) return `<span class="git-diff-add">${safe}</span>`;
    if (line.startsWith('-')) return `<span class="git-diff-del">${safe}</span>`;
    return `${safe}\n`;
  }).join('');
}

async function openGitDiff(ref, label) {
  const box = $('#gitDiffBox');
  const pre = $('#gitDiffPre');
  const title = $('#gitDiffTitle');
  if (!box || !pre) return;
  title.textContent = label || `Diff: ${ref}`;
  pre.textContent = 'Loading diff…';
  box.hidden = false;
  try {
    const r = await CW.gitDiff(ref);
    pre.innerHTML = renderGitDiffText(r.diff || '(No diff)');
  } catch (e) {
    pre.textContent = `Failed to load diff: ${e.message}`;
  }
}

function buildCommitLaneSvg(commit, laneCount) {
  const colW = 14;
  const h = 48;
  const midY = 24;
  const cols = Math.max(laneCount || 1, (commit.lane || 0) + 1);
  const w = Math.max(24, cols * colW + 10);
  const cx = (lane) => 9 + lane * colW;
  const colColor = (idx) => GIT_LANE_COLORS[Math.abs(Number(idx || 0)) % GIT_LANE_COLORS.length];

  let shapes = '';
  // Pass-through vertical lines
  for (const pt of commit.passThrough || []) {
    const x = cx(pt.lane);
    shapes += `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="${colColor(pt.colorIdx)}" stroke-width="2" stroke-opacity="0.7"/>`;
  }
  // Incoming lines from top into this commit's lane
  const myX = cx(commit.lane || 0);
  const myCol = colColor(commit.colorIdx);
  if (!commit.isHead) {
    shapes += `<line x1="${myX}" y1="0" x2="${myX}" y2="${midY}" stroke="${myCol}" stroke-width="2"/>`;
  }
  for (const inLane of commit.incomingLanes || []) {
    const ix = cx(inLane);
    shapes += `<path d="M${ix},0 C${ix},${midY * 0.65} ${myX},${midY * 0.45} ${myX},${midY}" fill="none" stroke="${colColor(inLane)}" stroke-width="2"/>`;
  }
  // Outgoing edges to parent commits
  for (const e of commit.edges || []) {
    const x1 = cx(e.fromLane);
    const x2 = cx(e.toLane);
    const ec = colColor(e.colorIdx);
    if (x1 === x2) {
      shapes += `<line x1="${x1}" y1="${midY}" x2="${x2}" y2="${h}" stroke="${ec}" stroke-width="2"/>`;
    } else {
      shapes += `<path d="M${x1},${midY} C${x1},${midY + 14} ${x2},${midY + 8} ${x2},${h}" fill="none" stroke="${ec}" stroke-width="2"/>`;
    }
  }
  // Commit node circle (double ring for HEAD or merge)
  if (commit.isHead) {
    shapes += `<circle cx="${myX}" cy="${midY}" r="5.5" fill="var(--bg-elev)" stroke="${myCol}" stroke-width="2.4"/>`;
    shapes += `<circle cx="${myX}" cy="${midY}" r="2.6" fill="${myCol}"/>`;
  } else if (commit.isMerge) {
    shapes += `<circle cx="${myX}" cy="${midY}" r="4.8" fill="var(--bg-elev)" stroke="${myCol}" stroke-width="2.2"/>`;
  } else {
    shapes += `<circle cx="${myX}" cy="${midY}" r="4" fill="${myCol}"/>`;
  }
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${shapes}</svg>`;
}

function wireGitTreeControlsOnce() {
  if (S._gitWired) return;
  S._gitWired = true;
  $('#gitInitBtn')?.addEventListener('click', async () => {
    try {
      await CW.gitInit();
      toast('Initialized project Git Change Tree');
      loadUndo();
    } catch (e) { toast(e.message); }
  });
  $('#gitCommitBtn')?.addEventListener('click', async () => {
    const input = $('#gitCommitMsg');
    const msg = (input?.value || '').trim() || 'Manual checkpoint';
    try {
      const r = await CW.gitCommit({ message: msg, agent: 'user' });
      if (r.skipped) toast(r.reason || 'Nothing to commit');
      else {
        if (input) input.value = '';
        toast(`Committed ${r.hash || ''}`);
        loadUndo();
      }
    } catch (e) { toast(e.message); }
  });
  $('#gitWorkingDiffBtn')?.addEventListener('click', () => openGitDiff('WORKING', 'Uncommitted Working Tree Diff'));
  $('#gitDiffCloseBtn')?.addEventListener('click', () => { $('#gitDiffBox').hidden = true; });
  $('#gitNewBranchBtn')?.addEventListener('click', async () => {
    const name = window.prompt('New branch name (prefix with "subagent/" for an agent lane):', `subagent/work-${Date.now().toString(36).slice(-3)}`);
    if (!name || !name.trim()) return;
    try {
      const r = await CW.gitCreateBranch({ name: name.trim(), checkout: true });
      toast(`Switched to branch ${r.branch}`);
      loadUndo();
    } catch (e) { toast(e.message); }
  });
}

async function loadUndo() {
  wireGitTreeControlsOnce();
  const [tree, d] = await Promise.all([
    CW.gitTree({ limit: 60 }).catch(() => ({ isRepo: false, workingTree: { dirtyCount: 0 }, commits: [], branches: [] })),
    CW.listUndo().catch(() => ({ history: [] })),
  ]);
  S.gitTree = tree;
  S.undo = d.history || [];

  const dirtyCount = tree?.workingTree?.dirtyCount || 0;
  const badgeVal = tree?.isRepo ? dirtyCount : S.undo.length;
  const cnt = $('#undoCount');
  if (cnt) {
    cnt.textContent = String(badgeVal);
    cnt.hidden = badgeVal === 0;
  }
  const qCnt = $('#quickUndoCnt');
  if (qCnt) qCnt.textContent = String(S.undo.length);

  // Project scope header
  const projName = tree?.projectName || S.activeProject?.name || d?.projectName || 'Workspace';
  if ($('#gitProjectLabel')) $('#gitProjectLabel').textContent = projName;
  const brPill = $('#gitBranchPill');
  if (brPill) {
    brPill.textContent = tree?.currentBranch || 'main';
    brPill.hidden = !tree?.isRepo;
  }
  if ($('#gitNewBranchBtn')) $('#gitNewBranchBtn').hidden = !tree?.isRepo;
  if ($('#gitInitCard')) $('#gitInitCard').hidden = Boolean(tree?.isRepo);

  // Branches bar (shows main + subagent/* lanes with Switch / Merge)
  const brBar = $('#gitBranchBar');
  if (brBar) {
    if (!tree?.isRepo || !(tree.branches || []).length) {
      brBar.hidden = true;
      brBar.innerHTML = '';
    } else {
      brBar.hidden = false;
      brBar.innerHTML = '';
      for (const br of tree.branches) {
        const chip = document.createElement('div');
        chip.className = 'git-br-chip' + (br.isCurrent ? ' current' : '') + (br.isSubagent ? ' subagent' : '');
        chip.innerHTML = `<span>${esc(br.name)}</span>`;
        if (!br.isCurrent) {
          const sw = document.createElement('button');
          sw.textContent = 'Switch';
          sw.onclick = async () => {
            try { await CW.gitCheckout(br.name); toast(`Switched to ${br.name}`); loadUndo(); loadFiles(S.cwd); }
            catch (e) { toast(e.message); }
          };
          const mg = document.createElement('button');
          mg.textContent = 'Merge';
          mg.title = `Merge ${br.name} into ${tree.currentBranch}`;
          mg.onclick = async () => {
            try { const r = await CW.gitMergeBranch(br.name); toast(r.summary || `Merged ${br.name}`); loadUndo(); loadFiles(S.cwd); }
            catch (e) { toast(e.message); }
          };
          chip.append(sw, mg);
        }
        brBar.appendChild(chip);
      }
    }
  }

  // Working tree uncommitted changes card
  const dirtyCard = $('#gitDirtyCard');
  if (dirtyCard) {
    if (!tree?.isRepo || dirtyCount === 0) {
      dirtyCard.hidden = true;
    } else {
      dirtyCard.hidden = false;
      $('#gitDirtyTitle').textContent = `${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} on ${tree.currentBranch}`;
      const wt = tree.workingTree;
      const allDirty = [
        ...(wt.staged || []).map((f) => ({ st: f.status, path: f.path })),
        ...(wt.unstaged || []).map((f) => ({ st: f.status, path: f.path })),
        ...(wt.untracked || []).map((f) => ({ st: 'U', path: f.path })),
      ];
      $('#gitDirtyFiles').innerHTML = allDirty.slice(0, 30).map((f) => {
        const cls = f.st === 'D' ? 'st-d' : (f.st === 'A' || f.st === 'U' ? 'st-a' : 'st-m');
        return `<div class="git-dirty-file"><span class="git-st-badge ${cls}">${esc(f.st)}</span><span>${esc(f.path)}</span></div>`;
      }).join('');
    }
  }

  // Visual Multi-Lane SVG Git Commit Tree
  const treeWrap = $('#gitTreeWrap');
  const treeList = $('#gitTreeList');
  if (treeWrap && treeList) {
    if (!tree?.isRepo) {
      treeWrap.hidden = true;
    } else {
      treeWrap.hidden = false;
      treeList.innerHTML = (tree.commits || []).length ? '' : '<div class="muted-note" style="padding:12px">No commits in this project yet.</div>';
      for (const c of tree.commits || []) {
        const row = document.createElement('div');
        row.className = 'git-tree-row' + (c.isHead ? ' head' : '');
        const refPills = (c.refs || []).map((ref) => {
          const isSub = /^(subagent|agent|pi|pacific)\//i.test(ref);
          return `<span class="git-ref-pill${isSub ? ' subagent' : ''}">${esc(ref)}</span>`;
        }).join('');
        const agentPill = c.agent ? `<span class="git-agent-pill">${esc(c.agent)}</span>` : '';
        const cleanSubject = String(c.subject || '').replace(/^\[[a-z0-9_.:-]+\]\s*/i, '');
        row.innerHTML = `
          <div class="git-svg-col">${buildCommitLaneSvg(c, tree.laneCount)}</div>
          <div class="git-commit-body">
            <div class="git-commit-top">
              ${refPills}${agentPill}
              <span class="git-commit-msg" title="${esc(c.subject)}">${esc(cleanSubject || c.subject)}</span>
            </div>
            <div class="git-commit-meta">
              <span class="git-hash">${esc(c.shortHash)}</span>
              <span>${esc(c.author)}</span>
              <span>${new Date(c.ts).toLocaleString()}</span>
              <div class="git-commit-acts">
                <button class="btn tiny" data-act="diff">Diff</button>
                <button class="btn tiny" data-act="revert" title="Safely revert this commit">Revert</button>
              </div>
            </div>
          </div>`;
        row.querySelector('[data-act="diff"]').onclick = () => openGitDiff(c.hash, `Commit ${c.shortHash} — ${cleanSubject}`);
        row.querySelector('[data-act="revert"]').onclick = async () => {
          if (!confirm(`Safely revert commit ${c.shortHash} (${cleanSubject})?`)) return;
          try {
            const r = await CW.gitRevert(c.hash);
            toast(r.summary || `Reverted ${c.shortHash}`);
            loadUndo();
            if (S.editor) openFileInEditor(S.editor.path);
            else loadFiles(S.cwd);
          } catch (e) { toast(e.message); }
        };
        treeList.appendChild(row);
      }
    }
  }

  // Project-Specific Quick File Undo list
  const list = $('#undoList');
  if (list) {
    list.innerHTML = S.undo.length ? '' : '<div class="muted-note">No single-file undo snapshots for this project yet.</div>';
    for (const u of S.undo) {
      const card = document.createElement('div');
      card.className = 'saved-card';
      card.innerHTML = `<div class="sc-row"><b>${esc(u.summary)}</b><button class="btn tiny">Undo</button></div><small>${new Date(u.ts).toLocaleString()}</small>`;
      card.querySelector('button').onclick = async () => {
        try {
          const r = await CW.undoFileAction(u.id);
          toast(r.summary);
          loadUndo();
          if (S.editor) openFileInEditor(S.editor.path);
          else loadFiles(S.cwd);
        } catch (e) { toast(e.message); }
      };
      list.appendChild(card);
    }
  }
}

// ---- Interactive Project Knowledge Graph Controller
function initGraphViewIfNeeded() {
  if (S.graphView || typeof window.KnowledgeGraphView !== 'function') return;
  const canvas = $('#graphCanvas');
  if (!canvas) return;
  S.graphView = new window.KnowledgeGraphView(canvas, {
    onSelect: (node, neighbors) => renderGraphInspector(node, neighbors),
    onOpenFile: (relPath) => {
      S.graphExpanded = false;
      $('#panel').classList.remove('graph-expanded');
      openPanel('files');
      openFileInEditor(relPath);
    },
  });
  window.addEventListener('resize', () => {
    if (S.panelOpen && S.panelTab === 'graph') S.graphView?.resize();
  });
}

async function ensureGraphLoaded() {
  initGraphViewIfNeeded();
  setTimeout(() => S.graphView?.resize(), 60);
  if (S.graphData && S.graphData.workspace === S.settings?.workspace) {
    renderGraphData(S.graphData);
    setTimeout(() => S.graphView?.fitToView(), 90);
    return;
  }
  if (S.activeProject) {
    const cached = await CW.getCachedGraph(S.activeProject.id).catch(() => ({ graph: null }));
    if (cached?.graph && cached.graph.workspace === S.settings?.workspace) {
      S.graphData = cached.graph;
      renderGraphData(cached.graph);
      return;
    }
  }
  await buildAndRenderGraph(true);
}

function renderGraphData(g) {
  if (!g) return;
  const st = g.stats || {};
  const mappedNote = g.mappedByModel
    ? ` · Fast AI (${g.mappedByModel.replace(/:latest$/, '')})`
    : '';
  $('#graphStats').textContent = `${g.projectName} · ${st.fileCount || 0} files · ${st.importEdges || 0} imports${st.semanticEdges ? ` + ${st.semanticEdges} AI links` : ''} · ${st.packageCount || 0} pkgs · ${(st.totalLines || 0).toLocaleString()} lines${mappedNote}`;

  // Fast-model summary box
  const aiBox = $('#graphAiBox');
  if (g.aiSummary) {
    aiBox.hidden = false;
    aiBox.innerHTML = `<b style="font-size:11px;color:var(--accent-ink);text-transform:uppercase;letter-spacing:.05em">Fast Model Map</b><div style="margin-top:3px">${esc(g.aiSummary)}</div>`;
  } else {
    aiBox.hidden = true;
  }

  // Clickable Cluster & Core Hub spotlight bar
  const bar = $('#graphClustersBar');
  const clusters = g.aiClusters || [];
  const hubs = (g.topHubs || []).slice(0, 5);
  if (clusters.length || hubs.length) {
    bar.hidden = false;
    bar.innerHTML = '';
    for (const c of clusters) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gc-pill';
      b.textContent = `◈ ${c.name}`;
      b.title = c.description || c.name;
      b.onclick = () => {
        S.graphView?.setClusterFocus(c.name);
        $$('.gc-pill', bar).forEach((x) => x.classList.toggle('on', x === b && S.graphView?.activeCluster === c.name));
      };
      bar.appendChild(b);
    }
    for (const h of hubs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gc-pill';
      b.textContent = `● ${h.label}`;
      b.title = `Core Hub: ${h.path} (${h.inDegree} in · ${h.outDegree} out)`;
      b.onclick = () => S.graphView?.centerOnNode(h.id);
      bar.appendChild(b);
    }
  } else {
    bar.hidden = true;
  }

  $('#graphInspector').hidden = true;
  S.graphView?.resize();
  S.graphView?.setShowTreeEdges(S.graphTreeEdges);
  S.graphView?.setFilters(S.graphFilters);
  S.graphView?.setData(g);
}

async function buildAndRenderGraph(useFastModel = true) {
  initGraphViewIfNeeded();
  $('#graphStats').textContent = useFastModel
    ? 'Scanning workspace & mapping semantics with Fast model…'
    : 'Scanning workspace…';
  $('#graphBuildBtn').disabled = true;
  try {
    const res = await CW.mapGraphFast({
      projectId: S.activeProject?.id || '',
      useFastModel,
    });
    const g = res.graph;
    S.graphData = g;
    if (res.projects) S.projects = res.projects;
    if (res.activeProject) S.activeProject = res.activeProject;
    renderProjectsList();
    renderGraphData(g);
    if (g.aiError && useFastModel) {
      toast(`Structural graph built (Fast model note: ${g.aiError})`, 3500);
    }
  } catch (e) {
    $('#graphStats').textContent = `Graph map failed: ${e.message}`;
    toast(e.message, 4000);
  } finally {
    $('#graphBuildBtn').disabled = false;
  }
}

function renderGraphInspector(node, { incoming = [], outgoing = [] } = {}) {
  const box = $('#graphInspector');
  if (!node) { box.hidden = true; return; }
  box.hidden = false;
  $('#giTitle').textContent = node.label || node.id;
  $('#giPath').textContent = node.path || (node.kind === 'package' ? `Package ${node.version || ''}` : S.graphData?.workspace || '');
  const roleEl = $('#giRole');
  if (node.aiRole) {
    roleEl.hidden = false;
    roleEl.textContent = node.aiRole;
  } else {
    roleEl.hidden = true;
  }

  const isFile = Boolean(node.path) && node.kind !== 'folder';
  $('#giEditBtn').hidden = !isFile;
  $('#giPinBtn').hidden = !isFile;
  $('#giEditBtn').onclick = () => {
    S.graphExpanded = false;
    $('#panel').classList.remove('graph-expanded');
    openPanel('files');
    openFileInEditor(node.path);
  };
  $('#giPinBtn').onclick = () => {
    if (!S.pinnedFiles.includes(node.path)) {
      S.pinnedFiles.push(node.path);
      renderPinned();
      toast(`Pinned ${node.path}`);
    }
  };
  $('#giAskBtn').onclick = () => {
    if (isFile && !S.pinnedFiles.includes(node.path)) {
      S.pinnedFiles.push(node.path);
      renderPinned();
    }
    S.graphExpanded = false;
    $('#panel').classList.remove('graph-expanded');
    const neighbors = [...outgoing.map((x) => x.node.path || x.node.label), ...incoming.map((x) => x.node.path || x.node.label)].slice(0, 8);
    setMode('copilot');
    sendPrompt(`Explain the role of "${node.path || node.label}" in this project (connected to: ${neighbors.join(', ') || 'none'}) and suggest any improvements.`);
  };

  const metaParts = [
    `<span class="gi-pill">${esc(node.kind || 'file')}</span>`,
    node._cluster ? `<span class="gi-pill">${esc(node._cluster)}</span>` : '',
    node.lines ? `<span class="gi-pill">${node.lines} lines</span>` : '',
    node.sizeLabel ? `<span class="gi-pill">${esc(node.sizeLabel)}</span>` : '',
    `<span class="gi-pill">${incoming.length} in · ${outgoing.length} out</span>`,
  ].filter(Boolean);
  $('#giMeta').innerHTML = metaParts.join('');

  const links = $('#giLinks');
  links.innerHTML = '';

  if (node.symbols?.length) {
    const grp = document.createElement('div');
    grp.className = 'gi-group';
    grp.innerHTML = `<span>Symbols:</span>` + node.symbols.slice(0, 10).map((s) => `<span class="gi-pill">${esc(s.kind)}:${esc(s.name)}</span>`).join('');
    links.appendChild(grp);
  }

  const addNeighborGroup = (label, list) => {
    if (!list.length) return;
    const grp = document.createElement('div');
    grp.className = 'gi-group';
    const lbl = document.createElement('span');
    lbl.textContent = label;
    grp.appendChild(lbl);
    for (const item of list.slice(0, 12)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gi-link-btn';
      b.textContent = item.label ? `${item.node.label} (${item.label})` : item.node.label;
      b.title = `${item.type}: ${item.node.path || item.node.label}`;
      b.onclick = () => S.graphView?.centerOnNode(item.node);
      grp.appendChild(b);
    }
    links.appendChild(grp);
  };
  addNeighborGroup('Imports / Links →', outgoing.filter((x) => x.type !== 'contains'));
  addNeighborGroup('Imported By ←', incoming.filter((x) => x.type !== 'contains'));
}

// ---- Container Sandbox Controller
async function loadContainerStatus(force = false) {
  const banner = $('#ctStatusBanner');
  const txt = $('#ctStatusText');
  try {
    const st = await CW.containerStatus({ force });
    S.containerStatus = st;
    if (st.available) {
      banner.className = 'ct-status ok';
      const info = st.activeRuntime === 'docker' ? st.docker : st.podman;
      txt.textContent = `✓ ${st.activeRuntime.toUpperCase()} ready (${info.serverVersion || info.version})`;
    } else {
      banner.className = 'ct-status err';
      txt.textContent = st.docker?.installed
        ? 'Docker installed — start Docker daemon to run containers'
        : 'Install Docker or Podman to execute code in containers';
    }
    const presetsWrap = $('#ctImagePresets');
    presetsWrap.innerHTML = '';
    for (const p of st.presets || []) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn';
      b.textContent = p.label;
      b.title = `${p.id} — ${p.desc}`;
      b.onclick = () => {
        $('#ctImage').value = p.id;
        $('#ctLang').value = p.lang;
      };
      presetsWrap.appendChild(b);
    }
  } catch (e) {
    banner.className = 'ct-status err';
    txt.textContent = `Container check error: ${e.message}`;
  }
}

function handleContainerOutputChunk(ev) {
  if (!ev || !ev.runId) return;
  const chunk = ev.chunk || '';
  S.containerRunOutputs[ev.runId] = (S.containerRunOutputs[ev.runId] || '') + chunk;

  // Live-update sandbox terminal if this is the active sandbox run
  if (ev.runId === S.activeContainerRunId) {
    const term = $('#ctTerminal');
    term.textContent = S.containerRunOutputs[ev.runId];
    term.scrollTop = term.scrollHeight;
  }

  // Live-update inline chat container card terminal if visible
  const inlineTerm = document.querySelector(`[data-term-id="${CSS.escape(ev.runId)}"]`);
  if (inlineTerm) {
    inlineTerm.textContent = S.containerRunOutputs[ev.runId];
    inlineTerm.scrollTop = inlineTerm.scrollHeight;
  }
}

function syncCodeExecTargetUI() {
  const isHost = $('#ctExecTarget')?.value === 'host';
  $('#ctImage').hidden = isHost;
  $('#ctNet').hidden = isHost;
  $('#ctMount').hidden = isHost;
  $('#ctImagePresets').hidden = isHost;
  const lbl = $('#ctRunBtnLabel');
  if (lbl) lbl.textContent = isHost ? 'Run on Host (On-Machine)' : 'Run in Container';
}

async function runSandboxContainer() {
  const code = $('#ctCodeInput').value.trim();
  if (!code) { toast('Enter code or a shell command first'); return; }
  const execTarget = $('#ctExecTarget')?.value || 'container';
  const runId = 'sb_' + Date.now().toString(36);
  S.activeContainerRunId = runId;
  S.containerRunOutputs[runId] = '';
  $('#ctTerminal').textContent = execTarget === 'host' ? 'Running on local host…\n' : 'Starting container…\n';
  $('#ctRunMeta').textContent = 'Running…';
  $('#ctRunBtn').disabled = true;
  $('#ctStopBtn').hidden = false;

  try {
    const r = await CW.runInContainer({
      runId,
      title: `${execTarget === 'host' ? 'Host' : 'Container'} (${$('#ctLang').value})`,
      language: $('#ctLang').value,
      code,
      execTarget,
      image: $('#ctImage').value.trim() || 'python:3.12-slim',
      network: $('#ctNet').value,
      mountMode: $('#ctMount').value,
    });
    const combined = [r.stdout, r.stderr].filter(Boolean).join('\n').trim() || '(completed with no output)';
    $('#ctTerminal').textContent = combined;
    $('#ctRunMeta').textContent = `Exit ${r.exitCode} · ${(r.elapsedMs / 1000).toFixed(1)}s`;
    loadContainerHistory();
    loadFiles(S.cwd);
  } catch (e) {
    $('#ctTerminal').textContent = `Error: ${e.message}`;
    $('#ctRunMeta').textContent = 'Failed';
    toast(e.message, 4500);
  } finally {
    S.activeContainerRunId = null;
    $('#ctRunBtn').disabled = false;
    $('#ctStopBtn').hidden = true;
  }
}

async function loadContainerHistory() {
  try {
    const d = await CW.listContainerRuns();
    const list = $('#ctHistoryList');
    const runs = d.runs || [];
    list.innerHTML = runs.length ? '' : '<div class="muted-note">No container executions yet.</div>';
    for (const r of runs.slice(0, 15)) {
      const card = document.createElement('div');
      card.className = 'saved-card';
      card.innerHTML = `
        <div class="sc-row"><b>${esc(r.title || r.language)}</b><span class="ac-stat ${r.ok ? '' : 'err'}">${r.ok ? '✓ 0' : '✗ ' + r.exitCode}</span></div>
        <small>${esc(r.image)} · ${(r.elapsedMs / 1000).toFixed(1)}s · ${new Date(r.ts).toLocaleTimeString()}</small>`;
      card.onclick = () => {
        $('#ctLang').value = r.language || 'python';
        $('#ctImage').value = r.image || 'python:3.12-slim';
        $('#ctCodeInput').value = r.code || '';
        $('#ctTerminal').textContent = [r.stdout, r.stderr].filter(Boolean).join('\n').trim() || '(no output)';
        $('#ctRunMeta').textContent = `Exit ${r.exitCode} · ${(r.elapsedMs / 1000).toFixed(1)}s`;
      };
      list.appendChild(card);
    }
  } catch {}
}

// ---- Settings & Multi-Provider Modal
function syncProviderAuthUI(endpointType) {
  $('#authFields').style.display = endpointType === 'mxgpt' ? 'flex' : 'none';
  $('#apiKeyField').hidden = !(endpointType === 'openai' || endpointType === 'anthropic');
  const discBox = $('#ollamaDiscoverBox');
  if (discBox) discBox.hidden = endpointType !== 'ollama';
}

async function runOllamaDiscovery({ statusEl, listEl, btnEl, onPick }) {
  if (!CW.discoverOllama || !statusEl || !listEl) return;
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Scanning…'; }
  statusEl.textContent = 'Scanning localhost & LAN subnets for Ollama servers (port 11434)…';
  listEl.innerHTML = '';
  try {
    const res = await CW.discoverOllama({ scanLan: true });
    const servers = Array.isArray(res?.servers) ? res.servers : [];
    const subInfo = res?.subnets?.length ? ` · subnets: ${res.subnets.join(', ')}` : '';
    if (!servers.length) {
      statusEl.textContent = `No Ollama servers found (scanned ${res?.scannedHosts || 0} hosts in ${res?.elapsedMs || 0}ms${subInfo}). Ensure Ollama is running with OLLAMA_HOST=0.0.0.0 for LAN access.`;
      return;
    }
    statusEl.textContent = `Found ${servers.length} Ollama server${servers.length > 1 ? 's' : ''} (scanned ${res.scannedHosts} hosts in ${res.elapsedMs}ms${subInfo}):`;
    for (const srv of servers) {
      const card = document.createElement('div');
      card.className = 'ollama-srv-card';
      const topModels = (srv.models || []).slice(0, 4).map((m) => m.name).join(', ');
      const extraCount = Math.max(0, (srv.models?.length || 0) - 4);
      const badge = srv.isLocal
        ? '<span class="ollama-srv-badge local">Local</span>'
        : '<span class="ollama-srv-badge lan">LAN</span>';
      const hostLabel = srv.hostname && srv.hostname !== srv.host ? `${srv.hostname} (${srv.url})` : srv.url;
      card.innerHTML = `
        <div class="ollama-srv-info">
          <div class="ollama-srv-title">${badge} <strong>${esc(hostLabel)}</strong> <span class="ollama-srv-meta">${srv.latencyMs}ms${srv.version ? ` · v${esc(srv.version)}` : ''} · ${srv.modelCount} model${srv.modelCount === 1 ? '' : 's'}</span></div>
          <div class="ollama-srv-models">${topModels ? esc(topModels) + (extraCount ? ` +${extraCount} more` : '') : 'No models pulled yet'}</div>
        </div>
        <button type="button" class="btn tiny primary">Use</button>
      `;
      card.querySelector('button').onclick = () => onPick?.(srv);
      listEl.appendChild(card);
    }
  } catch (err) {
    statusEl.textContent = `Discovery failed: ${err.message || err}`;
  } finally {
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = 'Scan LAN'; }
  }
}

function pickDiscoveredOllamaInSettings(srv) {
  $('#setEndpointType').value = 'ollama';
  $('#setEndpointUrl').value = srv.url;
  S.selectedPreset = 'ollama';
  syncProviderAuthUI('ollama');
  renderProviderChips();
  if (Array.isArray(srv.models) && srv.models.length) {
    S.availableModels = srv.models;
    renderFetchedModels(srv.models);
    const names = new Set(srv.models.map((m) => m.name));
    const first = srv.models[0].name;
    const { fast: fastPick, smart: smartPick } = pickLocalModels(srv.models);
    if (!names.has($('#setFastModel').value)) $('#setFastModel').value = fastPick;
    if (!names.has($('#setSmartModel').value)) $('#setSmartModel').value = smartPick;
    if ($('#setAgentModel') && !names.has($('#setAgentModel').value)) $('#setAgentModel').value = fastPick;
  }
  toast(`Selected Ollama at ${srv.url} (${srv.modelCount} models) — click Save Settings to apply`);
}

function renderProviderChips() {
  const wrap = $('#providerChips');
  wrap.innerHTML = '';
  for (const p of S.providerPresets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'prov-chip' + (S.selectedPreset === p.id ? ' on' : '');
    btn.innerHTML = `${esc(p.label)}${p.badge ? ` <span class="prov-badge">${esc(p.badge)}</span>` : ''}`;
    btn.onclick = () => selectProviderPreset(p.id, true);
    wrap.appendChild(btn);
  }
}

function selectProviderPreset(presetId, fillFields = true) {
  const p = S.providerPresets.find((x) => x.id === presetId) || S.providerPresets[0];
  if (!p) return;
  S.selectedPreset = p.id;
  $('#providerHint').textContent = p.hint || '';
  if (fillFields) {
    $('#setEndpointType').value = p.endpointType;
    $('#setEndpointUrl').value = p.endpointUrl;
    if (p.fastModel) $('#setFastModel').value = p.fastModel;
    if (p.smartModel) $('#setSmartModel').value = p.smartModel;
  }
  syncProviderAuthUI($('#setEndpointType').value);
  renderProviderChips();
  if (p.endpointType === 'ollama' && !S._settingsOllamaScanned) {
    S._settingsOllamaScanned = true;
    runOllamaDiscovery({
      statusEl: $('#ollamaDiscoverStatus'),
      listEl: $('#ollamaDiscoverList'),
      btnEl: $('#discoverOllamaBtn'),
      onPick: pickDiscoveredOllamaInSettings,
    });
  }
}

function renderFetchedModels(models) {
  const wrap = $('#fetchedModelsWrap');
  const list = $('#fetchedModelsList');
  if (Array.isArray(models) && models.length) {
    S.availableModels = models;
    renderAvailableModelsDropdown();
  }
  const overboost = Boolean(S.settings?.overboostEnabled);
  const shown = (Array.isArray(models) ? models : []).filter((m) =>
    overboost
      ? (isLocalFyreFlyModel(m) || isNebiusModel(m) || isFyreFlyGoModel(m))
      : (isLocalFyreFlyModel(m) || isNebiusModel(m))
  );
  if (!shown.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  list.innerHTML = '';
  for (const m of shown.slice(0, 120)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fm-pill';
    const bKind = isFyreFlyGoModel(m) ? 'go' : (m.badgeKind || (m.cloud ? 'region' : 'local'));
    const bLabel = isFyreFlyGoModel(m) ? 'Go' : (m.badge || (m.cloud ? 'Cloud' : 'Local'));
    const badgeHtml = `<span class="ff-badge ff-${esc(bKind)}">${esc(bLabel)}</span>`;
    const tierHtml = m.tierBadge ? `<span class="ff-badge ff-tier-${esc(m.tierBadge.toLowerCase())}">${esc(m.tierBadge)}</span>` : '';
    btn.innerHTML = `${badgeHtml}${tierHtml}<span>${esc(m.displayName || m.name)}</span>`;
    btn.onclick = () => {
      if (S.assignModelTarget === 'smart') {
        $('#setSmartModel').value = m.name;
        toast(`Smart model → ${m.name}`);
      } else if (S.assignModelTarget === 'copilot_b') {
        $('#setCopilotBModel').value = m.name;
        toast(`Copilot (B) model → ${m.name}`);
      } else if (S.assignModelTarget === 'agent') {
        $('#setAgentModel').value = m.name;
        toast(`Subagent / Worker model → ${m.name}`);
      } else if (S.assignModelTarget === 'graph') {
        $('#setGraphMapperModel').value = m.name;
        toast(`Graph Mapper model → ${m.name}`);
      } else {
        $('#setFastModel').value = m.name;
        toast(`Fast model → ${m.name}`);
      }
    };
    list.appendChild(btn);
  }
}

// ---- Saved Provider Profiles (WebUI-aligned)
async function loadSavedProviders() {
  const list = $('#savedProvidersList');
  if (!list) return;
  try {
    const d = await CW.listProviders();
    S.savedProviders = d.providers || [];
    list.innerHTML = '';
    if (!S.savedProviders.length) {
      list.innerHTML = '<div class="muted-note">No saved provider profiles yet. Configure an endpoint above and click "+ Save as Reusable Provider Profile" to switch between providers in 1 click.</div>';
      return;
    }
    const curUrl = (S.settings?.endpointUrl || '').replace(/\/+$/, '');
    const curType = S.settings?.endpointType || 'ollama';

    for (const p of S.savedProviders) {
      const isActive = curType === p.endpointType && curUrl === (p.endpointUrl || '').replace(/\/+$/, '');
      const card = document.createElement('div');
      card.className = 'provider-card';
      const badges = [
        `<span class="badge-pill">${esc(p.endpointType)}</span>`,
        isActive ? '<span class="badge-pill hot">Active</span>' : '',
        (p.hasApiKey || p.hasPassword) ? '<span class="badge-pill ok">Credentials saved</span>' : '',
        p.models?.length ? `<span class="badge-pill">${p.models.length} models</span>` : '',
      ].filter(Boolean).join(' ');

      card.innerHTML = `
        <div class="pc-top">
          <div class="pc-name"><b>${esc(p.name)}</b> ${badges}</div>
        </div>
        <div class="pc-url">${esc(p.endpointUrl)}${p.fastModel || p.smartModel ? ` · ${esc([p.fastModel, p.smartModel].filter(Boolean).join(' / '))}` : ''}</div>
        <div class="pc-actions">
          ${isActive ? '' : '<button type="button" class="btn tiny primary" data-pact="activate">Activate</button>'}
          <button type="button" class="btn tiny" data-pact="refresh">Fetch Models</button>
          <button type="button" class="btn tiny" data-pact="load">Load into Form</button>
          <button type="button" class="btn tiny danger" data-pact="delete">Remove</button>
        </div>`;

      const actBtn = card.querySelector('[data-pact="activate"]');
      if (actBtn) {
        actBtn.onclick = async () => {
          actBtn.disabled = true;
          try {
            const r = await CW.activateProvider(p.id);
            S.settings = r.settings;
            openSettings('providers');
            renderAccountUI();
            checkConnectionQuiet();
            toast(`Switched active provider → ${p.name}`);
          } catch (e) { toast(e.message, 4000); }
        };
      }
      card.querySelector('[data-pact="refresh"]').onclick = async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = 'Fetching…';
        try {
          const r = await CW.refreshProvider(p.id);
          renderFetchedModels(r.models);
          toast(`${p.name}: ${r.found} models (${r.latencyMs}ms)`);
          loadSavedProviders();
        } catch (err) {
          toast(`Fetch failed: ${err.message}`, 4000);
          b.disabled = false;
          b.textContent = 'Fetch Models';
        }
      };
      card.querySelector('[data-pact="load"]').onclick = () => {
        S.selectedPreset = p.presetId || p.endpointType;
        $('#setEndpointType').value = p.endpointType;
        $('#setEndpointUrl').value = p.endpointUrl;
        $('#setUsername').value = p.username || '';
        $('#setPassword').value = '';
        $('#setApiKey').value = '';
        if (p.fastModel) $('#setFastModel').value = p.fastModel;
        if (p.smartModel) $('#setSmartModel').value = p.smartModel;
        syncProviderAuthUI(p.endpointType);
        renderProviderChips();
        toast(`Loaded "${p.name}" into form`);
      };
      card.querySelector('[data-pact="delete"]').onclick = async () => {
        await CW.deleteProvider(p.id);
        loadSavedProviders();
        toast(`Removed profile "${p.name}"`);
      };
      list.appendChild(card);
    }
  } catch (e) {
    list.innerHTML = `<div class="muted-note">Could not load saved providers: ${esc(e.message)}</div>`;
  }
}

// ---- Token Usage Statistics Dashboard (WebUI-identical)
function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
  if (v >= 10_000) return (v / 1_000).toFixed(1) + 'k';
  return v.toLocaleString();
}

function roleDisplayName(role) {
  if (role === 'main') return 'Main / Copilot';
  if (role === 'worker') return 'Subagent Worker';
  if (role === 'graph') return 'Graph Mapper';
  if (role === 'planner') return 'Planner';
  return role || 'Main';
}

async function renderUsagePanel() {
  const root = $('#usagePanelRoot');
  if (!root) return;
  root.innerHTML = '<div class="muted-note">Loading token usage statistics…</div>';
  try {
    const u = await CW.getUsage();
    const t = u?.totals || { requests: 0, promptTokens: 0, evalTokens: 0, subagentTokens: 0, totalTokens: 0, totalMs: 0, avgTokensPerSec: 0 };

    // Build last 14 calendar days
    const dayMap = new Map((u.byDay || []).map((d) => [d.day, d]));
    const days = [];
    const now = new Date();
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      const rec = dayMap.get(key) || { day: key, requests: 0, totalTokens: 0 };
      days.push({ ...rec, label: `${dt.getMonth() + 1}/${dt.getDate()}` });
    }
    const maxDay = Math.max(1, ...days.map((d) => d.totalTokens));

    const barsHtml = days.map((d) => {
      const pct = d.totalTokens > 0 ? Math.max(4, Math.round((d.totalTokens / maxDay) * 100)) : 2;
      const tip = `${d.day}: ${d.totalTokens.toLocaleString()} tokens (${d.requests} req)`;
      return `<div class="usage-bar" title="${esc(tip)}">
        <div class="usage-bar-fill" style="height:${pct}%;${d.totalTokens === 0 ? 'opacity:.16' : ''}"></div>
        <span>${esc(d.label)}</span>
      </div>`;
    }).join('');

    const modelRows = (u.byModel || []).length
      ? u.byModel.map((m) => `<tr>
          <td class="m" title="${esc(m.model)}">${esc(m.model)}</td>
          <td class="num">${m.requests}</td>
          <td class="num">${fmtTok(m.promptTokens)}</td>
          <td class="num">${fmtTok(m.evalTokens)}</td>
          <td class="num"><b>${fmtTok(m.totalTokens)}</b></td>
          <td class="num">${m.avgTokensPerSec ? m.avgTokensPerSec + ' t/s' : '—'}</td>
        </tr>`).join('')
      : '<tr><td colspan="6" style="color:var(--muted);text-align:center;padding:12px">No model usage recorded yet. Send a prompt to start tracking tokens.</td></tr>';

    const roleRows = (u.byRole || []).length
      ? u.byRole.map((r) => `<tr>
          <td>${esc(roleDisplayName(r.role))}</td>
          <td class="num">${r.requests}</td>
          <td class="num">${fmtTok(r.promptTokens)}</td>
          <td class="num">${fmtTok(r.evalTokens)}</td>
          <td class="num"><b>${fmtTok(r.totalTokens)}</b></td>
          <td class="num">${r.avgTokensPerSec ? r.avgTokensPerSec + ' t/s' : '—'}</td>
        </tr>`).join('')
      : '<tr><td colspan="6" style="color:var(--muted);text-align:center;padding:10px">No role breakdown yet.</td></tr>';

    const chatRows = (u.byChat || []).length
      ? u.byChat.map((c) => `<tr class="usage-chat-row" data-usage-chat="${esc(c.id)}">
          <td class="m" title="${esc(c.title)}">${esc(c.title)}</td>
          <td class="m">${esc((c.model || '').replace(/:latest$/, ''))}</td>
          <td class="num">${c.requests}</td>
          <td class="num"><b>${fmtTok(c.totalTokens)}</b></td>
        </tr>`).join('')
      : '<tr><td colspan="4" style="color:var(--muted);text-align:center;padding:10px">No per-chat usage recorded yet.</td></tr>';

    const lim = u?.limits || { fast: { unlimited: true, totalTokens: 0, requests: 0 }, smart: { limit4h: 150000, used4h: 0, pct4h: 0, reset4hInMs: 0, limitWeekly: 2000000, usedWeekly: 0, pctWeekly: 0, resetWeeklyInMs: 0 } };
    const fmtReset = (ms) => {
      if (!ms || ms <= 0) return 'ready';
      const mins = Math.ceil(ms / 60000);
      const d = Math.floor(mins / 1440);
      const h = Math.floor((mins % 1440) / 60);
      const m = mins % 60;
      if (d > 0) return `resets in ~${d}d ${h}h`;
      return h > 0 ? `resets in ~${h}h ${m}m` : `resets in ~${m}m`;
    };
    const barCls = (pct) => (pct >= 100 ? 'hit' : pct >= 80 ? 'warn' : 'ok');

      const isOverboost = Boolean(lim.overboost || lim.smart?.overboost);
      root.innerHTML = `
      <div class="pane-head-row" style="margin-bottom:10px">
        <span class="muted-note" style="margin:0">${isOverboost
          ? '⚡ Overboost (Energy) Active — all token usage limits are removed for both Fast and Smart tiers.'
          : '2-Tier Token Telemetry &amp; Limits — Fast tier is unlimited; Smart tier enforces rolling 4-hour &amp; 7-day weekly caps.'}</span>
        <div class="row-gap">
          <button type="button" class="btn tiny" id="usageRefreshBtn">Refresh</button>
        </div>
      </div>

      <div class="limit-grid">
        <div class="limit-card unlimited">
          <div class="limit-top"><span>Fast Tier</span><span class="badge-pill ok">Unlimited</span></div>
          <div class="limit-val">${fmtTok(lim.fast.totalTokens)} used</div>
          <div class="limit-bar"><div class="limit-fill ok" style="width:100%"></div></div>
          <div class="limit-sub">${lim.fast.requests} reqs · No cap (Fast, Workers, Graph)</div>
        </div>
        <div class="limit-card${isOverboost ? ' unlimited' : ''}">
          <div class="limit-top"><span>Smart · 4-Hour Window</span><span>${isOverboost ? '<span class="badge-pill ok">⚡ Unlimited</span>' : (lim.smart.limit4h > 0 ? lim.smart.pct4h + '%' : 'Off')}</span></div>
          <div class="limit-val">${isOverboost ? fmtTok(lim.smart.used4h) + ' used' : `${fmtTok(lim.smart.used4h)} / ${lim.smart.limit4h > 0 ? fmtTok(lim.smart.limit4h) : '∞'}`}</div>
          <div class="limit-bar"><div class="limit-fill ${isOverboost ? 'ok' : barCls(lim.smart.pct4h)}" style="width:${isOverboost ? 100 : lim.smart.pct4h}%"></div></div>
          <div class="limit-sub">${isOverboost ? '⚡ Overboost active · No limit' : `${lim.smart.exceeded4h ? 'Limit reached · ' : ''}${fmtReset(lim.smart.reset4hInMs)}`}</div>
        </div>
        <div class="limit-card${isOverboost ? ' unlimited' : ''}">
          <div class="limit-top"><span>Smart · Weekly Limit</span><span>${isOverboost ? '<span class="badge-pill ok">⚡ Unlimited</span>' : (lim.smart.limitWeekly > 0 ? lim.smart.pctWeekly + '%' : 'Off')}</span></div>
          <div class="limit-val">${isOverboost ? fmtTok(lim.smart.usedWeekly) + ' used' : `${fmtTok(lim.smart.usedWeekly)} / ${lim.smart.limitWeekly > 0 ? fmtTok(lim.smart.limitWeekly) : '∞'}`}</div>
          <div class="limit-bar"><div class="limit-fill ${isOverboost ? 'ok' : barCls(lim.smart.pctWeekly)}" style="width:${isOverboost ? 100 : lim.smart.pctWeekly}%"></div></div>
          <div class="limit-sub">${isOverboost ? '⚡ Overboost active · No limit' : `${lim.smart.exceededWeekly ? 'Limit reached · ' : ''}${fmtReset(lim.smart.resetWeeklyInMs)}`}</div>
        </div>
      </div>

      <div class="usage-cards">
        <div class="usage-card">
          <span>Total Tokens</span>
          <b>${fmtTok(t.totalTokens)}</b>
          <small>${fmtTok(t.promptTokens)} in · ${fmtTok(t.evalTokens + t.subagentTokens)} out</small>
        </div>
        <div class="usage-card">
          <span>Requests</span>
          <b>${t.requests.toLocaleString()}</b>
          <small>${t.avgTokensPerSec ? t.avgTokensPerSec + ' t/s avg' : 'No speed data yet'}</small>
        </div>
        <div class="usage-card">
          <span>Main Output</span>
          <b>${fmtTok(t.evalTokens)}</b>
          <small>Direct &amp; Copilot answers</small>
        </div>
        <div class="usage-card">
          <span>Workers &amp; Graph</span>
          <b>${fmtTok(t.subagentTokens)}</b>
          <small>Subagents &amp; Fast mapper</small>
        </div>
      </div>

      <div class="usage-sec">
        <h3><span>Last 14 Days</span><span style="font-weight:400;font-size:11px;color:var(--muted)">Tokens per day</span></h3>
        <div class="usage-bars">${barsHtml}</div>
      </div>

      <div class="usage-sec">
        <h3>By Model</h3>
        <table class="usage-table">
          <thead><tr><th>Model</th><th class="num">Reqs</th><th class="num">Prompt</th><th class="num">Output</th><th class="num">Total</th><th class="num">Speed</th></tr></thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>

      <div class="usage-sec">
        <h3>By Agent Role</h3>
        <table class="usage-table">
          <thead><tr><th>Role</th><th class="num">Reqs</th><th class="num">Prompt</th><th class="num">Output</th><th class="num">Total</th><th class="num">Speed</th></tr></thead>
          <tbody>${roleRows}</tbody>
        </table>
      </div>

      <div class="usage-sec" style="margin-bottom:0">
        <h3><span>Recent Chats</span><span style="font-weight:400;font-size:11px;color:var(--muted)">Click a chat to open</span></h3>
        <table class="usage-table">
          <thead><tr><th>Chat</th><th>Last Model</th><th class="num">Reqs</th><th class="num">Total Tokens</th></tr></thead>
          <tbody>${chatRows}</tbody>
        </table>
      </div>
      <div id="adminUsageMount"></div>`;

    $('#usageRefreshBtn', root).onclick = () => renderUsagePanel();
    $$('[data-usage-chat]', root).forEach((row) => {
      row.onclick = () => {
        const cid = row.dataset.usageChat;
        if (!cid) return;
        $('#settingsModal').hidden = true;
        openChat(cid);
      };
    });

    // Exclusive Company & Per-User Admin Usage Panel for maximiliansp03@gmail.com
    const activeEmail = String(S.settings?.username || '').trim().toLowerCase();
    if (activeEmail === 'maximiliansp03@gmail.com') {
      renderAdminUsageSection($('#adminUsageMount', root));
    }
  } catch (e) {
    root.innerHTML = `<div class="muted-note">Failed to load usage stats: ${esc(e.message)}</div>`;
  }
}

async function renderAdminUsageSection(mount) {
  if (!mount) return;
  const st = S.adminUsageState || (S.adminUsageState = { days: 30, domain: 'grimm.durag.com', user: '', search: '' });
  mount.innerHTML = `
    <div class="admin-usage-box">
      <div class="admin-usage-head">
        <div>
          <h3 style="margin:0;font-size:14.5px;display:flex;align-items:center;gap:7px">
            <span>Admin Company Usage Analytics</span>
            <span class="proj-mini-pill accent">maximiliansp03@gmail.com</span>
          </h3>
          <small class="muted-note">Live server-side telemetry from your mx-GPT server across all users &amp; devices (CET/CEST).</small>
        </div>
        <div class="admin-usage-ctrls">
          <select id="auDays">
            <option value="1" ${st.days === 1 ? 'selected' : ''}>Last 24h</option>
            <option value="7" ${st.days === 7 ? 'selected' : ''}>Last 7d</option>
            <option value="30" ${st.days === 30 ? 'selected' : ''}>Last 30d</option>
            <option value="0" ${st.days === 0 ? 'selected' : ''}>All Time</option>
          </select>
          <select id="auDomain">
            <option value="grimm.durag.com" ${st.domain === 'grimm.durag.com' ? 'selected' : ''}>*@grimm.durag.com</option>
            <option value="" ${st.domain === '' ? 'selected' : ''}>All Domains</option>
          </select>
          <button type="button" class="btn tiny" id="auRefreshBtn">Refresh</button>
          <button type="button" class="btn tiny primary" id="auExportBtn">Export CSV</button>
        </div>
      </div>
      <div id="auBody"><div class="muted-note">Loading live company analytics…</div></div>
    </div>`;

  $('#auDays', mount).onchange = (e) => { st.days = Number(e.target.value); st.user = ''; renderAdminUsageSection(mount); };
  $('#auDomain', mount).onchange = (e) => { st.domain = e.target.value; st.user = ''; renderAdminUsageSection(mount); };
  $('#auRefreshBtn', mount).onclick = () => renderAdminUsageSection(mount);
  $('#auExportBtn', mount).onclick = async () => {
    try {
      const r = await CW.exportAdminUsageCsv({ days: st.days, domain: st.domain });
      if (!r.canceled) toast(`Exported CSV → ${r.filePath}`);
    } catch (e) { toast(`CSV export failed: ${e.message}`); }
  };

  const body = $('#auBody', mount);
  try {
    const data = await CW.getAdminUsage({ days: st.days, domain: st.domain, user: st.user });
    const s = data.summary || {};
    const maxHr = Math.max(1, ...(data.byHour || []).map((h) => h.requests || 0));
    const hrBars = (data.byHour || []).map((h) => {
      const pct = Math.max(h.requests ? 10 : 3, Math.round((h.requests / maxHr) * 100));
      const isWork = h.hour >= 6 && h.hour < 18;
      return `<div class="au-hr-col${isWork ? ' work' : ''}" title="${h.label} CET/CEST: ${h.requests} reqs · ${fmtTok(h.tokens)} tok · ${h.activeUsers} user(s)">
        <div class="au-hr-bar" style="height:${pct}%"></div>
        <span>${h.hour % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}</span>
      </div>`;
    }).join('');

    const q = (st.search || '').trim().toLowerCase();
    const users = (data.byUser || []).filter((u) => !q || u.user.toLowerCase().includes(q) || (u.topModel || '').toLowerCase().includes(q));
    const userRows = users.length ? users.map((u) => `
      <tr class="au-user-row" data-au-user="${esc(u.user)}">
        <td>
          <b>${esc(u.user)}</b>
          ${u.isGrimm ? '<span class="proj-mini-pill accent" style="margin-left:5px">grimm</span>' : ''}
        </td>
        <td class="num">${u.requests.toLocaleString()}</td>
        <td class="num">${fmtTok(u.promptTokens)}</td>
        <td class="num">${fmtTok(u.evalTokens)}</td>
        <td class="num"><b>${fmtTok(u.totalTokens)}</b><div class="au-share-track"><div class="au-share-fill" style="width:${Math.min(100, u.sharePct)}%"></div></div></td>
        <td class="num">${u.avgTps ? `${u.avgTps} t/s` : '—'}</td>
        <td class="num">${u.activeDays}d</td>
        <td style="font-family:var(--font-mono);font-size:11px">${esc(u.topModel)}</td>
        <td style="font-size:11px;color:var(--muted)">${u.lastSeen ? new Date(u.lastSeen).toLocaleString() : '—'}</td>
      </tr>`).join('') : '<tr><td colspan="9" class="muted-note">No requests recorded for this filter yet.</td></tr>';

    const modelRows = (data.byModel || []).slice(0, 10).map((m) => `
      <tr>
        <td style="font-family:var(--font-mono);font-size:11.5px">${esc(m.model)}</td>
        <td><span class="proj-mini-pill">${esc(m.provider)}</span></td>
        <td class="num">${m.activeUsers}</td>
        <td class="num">${m.requests.toLocaleString()}</td>
        <td class="num"><b>${fmtTok(m.totalTokens)}</b></td>
        <td class="num">${m.avgTps ? `${m.avgTps} t/s` : '—'}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted-note">No model usage yet.</td></tr>';

    const recentRows = (data.recent || []).slice(0, 15).map((r) => `
      <tr>
        <td style="font-size:11px;color:var(--muted)">${new Date(r.ts).toLocaleTimeString()}</td>
        <td><b>${esc(r.user)}</b></td>
        <td style="font-family:var(--font-mono);font-size:11px">${esc(r.model)}</td>
        <td class="num">${fmtTok(r.totalTokens)}</td>
        <td class="num">${r.elapsedMs ? `${(r.elapsedMs / 1000).toFixed(1)}s` : '—'}</td>
        <td class="num"><span class="proj-mini-pill${r.ok ? ' accent' : ''}">${r.ok ? 'OK' : `HTTP ${r.status}`}</span></td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted-note">No recent activity yet.</td></tr>';

    const drillBanner = st.user
      ? `<div class="au-drill-banner"><span>Filtering by user: <b>${esc(st.user)}</b></span><button type="button" class="btn tiny" id="auClearUserBtn">Show All Users</button></div>`
      : '';

    body.innerHTML = `
      ${drillBanner}
      <div class="usage-kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr));margin-top:10px">
        <div class="usage-card"><span>Active Users</span><b>${s.activeUsersTotal || 0}</b><small>${s.activeUsers24h || 0} in 24h · ${s.grimmUsersTotal || 0} @grimm</small></div>
        <div class="usage-card"><span>Total Tokens</span><b>${fmtTok(s.totalTokens || 0)}</b><small>${fmtTok(s.promptTokens || 0)} in · ${fmtTok(s.evalTokens || 0)} out</small></div>
        <div class="usage-card"><span>Requests</span><b>${(s.requests || 0).toLocaleString()}</b><small>${s.errorRatePct || 0}% errors · ${s.avgTps || 0} t/s</small></div>
        <div class="usage-card"><span>Peak Hour (CET)</span><b>${esc(s.peakHour || '—')}</b><small>${s.workHoursPct || 0}% in 06–18h</small></div>
        <div class="usage-card"><span>Est. GPU Hrs/Day</span><b>${s.estActiveGpuHoursPerDay || 0}h</b><small>${s.estActiveGpuHoursTotal || 0}h total (10m idle)</small></div>
      </div>

      <div class="usage-sec" style="margin-top:12px">
        <h3><span>24-Hour Workday Activity (Europe/Berlin)</span><span style="font-weight:400;font-size:11px;color:var(--muted)">Highlighted: 06:00–18:00 Work Hours</span></h3>
        <div class="au-hr-chart">${hrBars}</div>
      </div>

      <div class="usage-sec">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <h3 style="margin:0">Per-User Usage Leaderboard <span style="font-weight:400;font-size:11px;color:var(--muted)">(click any user to drill down)</span></h3>
          <input type="search" id="auUserSearch" value="${esc(st.search || '')}" placeholder="Filter by email or model…" style="padding:4px 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg);font-size:11.5px;width:200px" />
        </div>
        <div style="overflow-x:auto">
          <table class="usage-table">
            <thead><tr><th>User</th><th class="num">Reqs</th><th class="num">Prompt</th><th class="num">Output</th><th class="num">Total</th><th class="num">Speed</th><th class="num">Days</th><th>Top Model</th><th>Last Active</th></tr></thead>
            <tbody>${userRows}</tbody>
          </table>
        </div>
      </div>

      <div class="usage-sec">
        <h3>By Model &amp; Provider</h3>
        <table class="usage-table">
          <thead><tr><th>Model</th><th>Provider</th><th class="num">Users</th><th class="num">Reqs</th><th class="num">Total Tokens</th><th class="num">Avg Speed</th></tr></thead>
          <tbody>${modelRows}</tbody>
        </table>
      </div>

      <div class="usage-sec" style="margin-bottom:0">
        <h3>Live Recent Requests</h3>
        <table class="usage-table">
          <thead><tr><th>Time</th><th>User</th><th>Model</th><th class="num">Tokens</th><th class="num">Latency</th><th class="num">Status</th></tr></thead>
          <tbody>${recentRows}</tbody>
        </table>
      </div>`;

    $('#auClearUserBtn', body)?.addEventListener('click', () => { st.user = ''; renderAdminUsageSection(mount); });
    $('#auUserSearch', body)?.addEventListener('input', (e) => { st.search = e.target.value; renderAdminUsageSection(mount); });
    $$('[data-au-user]', body).forEach((tr) => {
      tr.onclick = () => { st.user = tr.dataset.auUser; renderAdminUsageSection(mount); };
    });
  } catch (e) {
    body.innerHTML = `<div class="muted-note">Could not load company analytics: ${esc(e.message)}</div>`;
  }
}

function setSettingsTab(tab) {
  $$('#settingsTabs button').forEach((b) => b.classList.toggle('active', b.dataset.stab === tab));
  $$('.stab-pane').forEach((p) => p.classList.toggle('active', p.dataset.spane === tab));
  if (tab === 'providers') loadSavedProviders();
  if (tab === 'usage') renderUsagePanel();
  if (tab === 'vault') {
    $('#settingsModal').hidden = true;
    openVaultMainView();
  }
}

function openSettings(initialTab = 'models') {
  const tab = typeof initialTab === 'string' ? initialTab : 'models';
  const s = S.settings || {};
  S.selectedPreset = s.providerPreset || s.endpointType || 'ollama';
  // Tab 1: Models & Agent Role Routing
  $('#setFastModel').value = s.fastModel || '';
  $('#setSmartModel').value = s.smartModel || '';
  $('#setAgentModel').value = s.agentModel || s.fastModel || '';
  $('#setGraphMapperModel').value = s.graphMapperModel || s.fastModel || '';
  $('#setDefaultMode').value = ['auto', 'fast', 'smart', 'pacific'].includes(s.defaultMode) ? s.defaultMode : 'auto';
  $('#setDefaultThink').value = s.think || 'low';
  $('#setCustomInstr').value = s.customInstructions || '';
  $('#overboostPwInput').value = '';
  $('#overboostMsg').hidden = true;
  renderOverboostUI();
  // Tab 2: Providers & API Keys
  $('#setEndpointType').value = s.endpointType || 'ollama';
  $('#setEndpointUrl').value = s.endpointUrl || 'http://127.0.0.1:11434';
  $('#setUsername').value = s.username || '';
  $('#setPassword').value = '';
  $('#setPassword').placeholder = s.hasPassword ? '•••••••• (saved — leave blank to keep)' : 'Enter password';
  $('#setApiKey').value = '';
  $('#setApiKey').placeholder = s.hasApiKey ? '•••••••• (saved — leave blank to keep)' : 'sk-... (stored locally)';
  // Tab 4: Tools & Privacy
  $('#setToolWeb').checked = s.toolWebSearch !== false;
  $('#setToolOsFiles').checked = s.toolOsFiles !== false;
  $('#setToolContainer').checked = s.toolContainer !== false && s.containerEnabled !== false;
  $('#setToolGraph').checked = s.toolKnowledgeGraph !== false;
  $('#setToolGit').checked = s.toolGit !== false;
  $('#setToolSystem').checked = s.toolSystem !== false;
  $('#setToolCalc').checked = s.toolCalculator !== false;
  $('#setToolNotes').checked = s.toolNotes !== false;
  $('#setWebMaxResults').value = String(s.toolWebMaxResults || 5);
  $('#setWikiLang').value = s.toolWikiLang || 'en';
  $('#setWebFetchPages').checked = s.toolWebFetchPages !== false;
  $('#setWorkspace').value = s.workspace || '';
  $('#setAutoApprove').checked = !!s.autoApproveFileActions;
  $('#setPiiShield').checked = !!s.piiShieldEnabled;
  $('#setPiiCustomTerms').value = s.piiCustomTerms || '';
  $('#setGlobalHotkey').value = s.globalHotkey || 'Alt+Space';
  // Tab 5: Code Execution (Container & Host)
  $('#setCodeExecTarget').value = s.codeExecutionTarget || 'container';
  $('#setContainerRuntime').value = s.containerRuntime || 'auto';
  $('#setContainerImage').value = s.containerImage || 'python:3.12-slim';
  $('#setContainerNet').value = s.containerNetwork || 'none';
  $('#setContainerMount').value = s.containerMountMode || 'rw';
  $('#setContainerTimeout').value = String(s.containerTimeoutSec || 30);
  $('#setContainerMem').value = String(s.containerMemoryMb || 1024);
  $('#setAutoApproveContainer').checked = !!s.autoApproveContainerRuns;
  // Tab 6: Company, MCP & Local Ollama Privacy
  if ($('#setCompanyName')) $('#setCompanyName').value = s.companyName || '';
  if ($('#setDepartmentProfile')) $('#setDepartmentProfile').value = s.departmentProfile || 'general';
  if ($('#setCompanyPolicy')) $('#setCompanyPolicy').value = s.companyPolicy || '';
  if ($('#setLocalOllamaOnly')) $('#setLocalOllamaOnly').checked = !!s.localOllamaOnly;
  if ($('#setPiEngine')) $('#setPiEngine').value = s.piAgentEngine || 'auto';
  if ($('#setPiCliModel')) $('#setPiCliModel').value = s.piCliModel || '';
  if ($('#piCliStatusBadge') && typeof CW.detectPiCli === 'function') {
    $('#piCliStatusBadge').textContent = 'Checking…';
    CW.detectPiCli().then((r) => {
      if ($('#piCliStatusBadge')) {
        $('#piCliStatusBadge').textContent = r?.installed ? `✓ CLI ready (${r.version || 'pi'})` : 'Built-in 4-tool mode';
      }
    }).catch(() => {});
  }
  renderCompanyMcpAndSkills();

  $('#fetchedModelsWrap').hidden = true;
  if (S.availableModels?.length) renderFetchedModels(S.availableModels);
  $('#testOut').hidden = true;
  selectProviderPreset(S.selectedPreset, false);
  setSettingsTab(tab);
  $('#settingsModal').hidden = false;
}

function collectSettingsForm() {
  const pw = $('#setPassword').value;
  const key = $('#setApiKey').value.trim();
  const containerOn = $('#setToolContainer').checked;
  const fastModel = $('#setFastModel').value.trim() || $('#setSmartModel').value.trim();
  return {
    endpointType: $('#setEndpointType').value,
    providerPreset: S.selectedPreset || $('#setEndpointType').value,
    endpointUrl: $('#setEndpointUrl').value.trim() || 'http://127.0.0.1:11434',
    username: $('#setUsername').value.trim(),
    password: pw ? pw : '__KEEP__',
    apiKey: key ? key : '__KEEP__',
    fastModel,
    smartModel: $('#setSmartModel').value.trim() || fastModel,
    agentModel: $('#setAgentModel').value.trim() || fastModel,
    graphMapperModel: $('#setGraphMapperModel').value.trim() || fastModel,
    defaultMode: $('#setDefaultMode').value || 'copilot',
    think: $('#setDefaultThink').value || 'low',
    customInstructions: $('#setCustomInstr').value.trim(),
    toolWebSearch: $('#setToolWeb').checked,
    toolWebFetchPages: $('#setWebFetchPages').checked,
    toolWebMaxResults: Math.max(2, Math.min(10, Number($('#setWebMaxResults').value) || 5)),
    toolWikiLang: $('#setWikiLang').value || 'en',
    toolOsFiles: $('#setToolOsFiles').checked,
    toolContainer: containerOn,
    containerEnabled: containerOn,
    toolKnowledgeGraph: $('#setToolGraph').checked,
    toolGit: $('#setToolGit').checked,
    toolSystem: $('#setToolSystem').checked,
    toolCalculator: $('#setToolCalc').checked,
    toolNotes: $('#setToolNotes').checked,
    workspace: $('#setWorkspace').value.trim(),
    autoApproveFileActions: $('#setAutoApprove').checked,
    piiShieldEnabled: $('#setPiiShield').checked,
    piiCustomTerms: $('#setPiiCustomTerms').value.trim(),
    globalHotkey: $('#setGlobalHotkey').value.trim() || 'Alt+Space',
    codeExecutionTarget: $('#setCodeExecTarget').value || 'container',
    containerRuntime: $('#setContainerRuntime').value || 'auto',
    containerImage: $('#setContainerImage').value.trim() || 'python:3.12-slim',
    containerNetwork: $('#setContainerNet').value,
    containerMountMode: $('#setContainerMount').value,
    containerTimeoutSec: Math.max(5, Math.min(180, Number($('#setContainerTimeout').value) || 30)),
    containerMemoryMb: Math.max(128, Math.min(8192, Number($('#setContainerMem').value) || 1024)),
    autoApproveContainerRuns: $('#setAutoApproveContainer').checked,
    companyName: $('#setCompanyName')?.value.trim() || '',
    departmentProfile: $('#setDepartmentProfile')?.value || 'general',
    companyPolicy: $('#setCompanyPolicy')?.value.trim() || '',
    localOllamaOnly: Boolean($('#setLocalOllamaOnly')?.checked),
    piAgentEngine: $('#setPiEngine')?.value || 'auto',
    piCliModel: $('#setPiCliModel')?.value.trim() || '',
    signedIn: true,
  };
}

async function renderCompanyMcpAndSkills() {
  const mcpEl = $('#mcpServersList');
  const skillsEl = $('#companySkillsList');
  if (mcpEl && typeof CW.listMcpServers === 'function') {
    try {
      const { servers = [] } = await CW.listMcpServers();
      if (!servers.length) {
        mcpEl.innerHTML = '<div class="muted-note" style="margin:2px 0">No MCP servers configured yet. Add an HTTP/stdio server above or drop <code>.cowork/mcp.json</code> into your project.</div>';
      } else {
        mcpEl.innerHTML = '';
        for (const srv of servers) {
          const row = document.createElement('div');
          row.className = 'mcp-row';
          const target = srv.transport === 'http' ? srv.url : [srv.command, ...(srv.args || [])].join(' ');
          row.innerHTML = `
            <div class="mcp-meta">
              <div><b>${esc(srv.name)}</b> <span class="exec-pill">${esc(srv.transport)}</span> <span class="exec-pill">${srv.mode === 'approval' ? 'Approval' : 'Read-Only'}</span>${srv.source === 'workspace' ? ' <span class="exec-pill">workspace</span>' : ''}</div>
              <small title="${esc(target)}">${esc(target)}</small>
            </div>
            <div class="mcp-actions">
              <span class="exec-pill" data-mcp-status></span>
              <button type="button" class="btn tiny" data-mcp-test>Test</button>
              ${srv.source === 'settings' ? `<button type="button" class="btn tiny" data-mcp-toggle>${srv.enabled ? 'On' : 'Off'}</button><button type="button" class="btn tiny danger" data-mcp-del>×</button>` : ''}
            </div>`;
          const statusEl = row.querySelector('[data-mcp-status]');
          statusEl.hidden = true;
          row.querySelector('[data-mcp-test]').onclick = async () => {
            statusEl.hidden = false;
            statusEl.textContent = 'Testing…';
            try {
              const r = await CW.testMcpServer(srv);
              statusEl.textContent = r.ok ? `✓ ${r.tools.length} tools` : `✗ Error`;
              statusEl.title = r.ok ? r.tools.map((t) => t.toolName).join(', ') : (r.error || 'Failed');
              if (!r.ok) toast(`MCP ${srv.name}: ${r.error}`, 4000);
            } catch (e) {
              statusEl.textContent = '✗ Error';
              toast(e.message, 4000);
            }
          };
          const togBtn = row.querySelector('[data-mcp-toggle]');
          if (togBtn) {
            togBtn.onclick = async () => {
              const list = (S.settings?.mcpServers || []).map((x) => x.id === srv.id ? { ...x, enabled: !x.enabled } : x);
              const d = await CW.saveSettings({ mcpServers: list });
              S.settings = d.settings;
              renderCompanyMcpAndSkills();
            };
          }
          const delBtn = row.querySelector('[data-mcp-del]');
          if (delBtn) {
            delBtn.onclick = async () => {
              const list = (S.settings?.mcpServers || []).filter((x) => x.id !== srv.id);
              const d = await CW.saveSettings({ mcpServers: list });
              S.settings = d.settings;
              renderCompanyMcpAndSkills();
            };
          }
          mcpEl.appendChild(row);
        }
      }
    } catch {}
  }

  if (skillsEl && typeof CW.listCompanySkills === 'function') {
    try {
      const { skills = [] } = await CW.listCompanySkills();
      skillsEl.innerHTML = '';
      for (const sk of skills) {
        const row = document.createElement('div');
        row.className = 'skill-row';
        row.innerHTML = `
          <div class="skill-meta">
            <div><span class="dept-badge d-${esc(sk.department)}">${esc(sk.department)}</span><b>${esc(sk.name)}</b> <span class="exec-pill">${esc(sk.source)}</span></div>
            <small>${esc(sk.description)}</small>
          </div>
          <label class="check-field" style="margin:0;flex:none">
            <input type="checkbox" ${sk.enabled ? 'checked' : ''} />
          </label>`;
        row.querySelector('input').onchange = async (e) => {
          const cur = new Set(S.settings?.disabledSkills || []);
          if (e.target.checked) cur.delete(sk.id);
          else cur.add(sk.id);
          const d = await CW.saveSettings({ disabledSkills: [...cur] });
          S.settings = d.settings;
        };
        skillsEl.appendChild(row);
      }
    } catch {}
  }
}

// ---- Gimel-style Built-in Updater
function fmtBytes(n) {
  if (!n) return '';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

function installKindLabel(kind) {
  if (kind === 'appimage') return 'Linux AppImage (auto-install & restart)';
  if (kind === 'win-portable') return 'Windows App (auto-install & restart)';
  if (kind === 'deb') return 'Linux .deb (pkexec install & restart)';
  if (kind === 'git') return 'Git Checkout (pull & restart)';
  return 'GitHub Release';
}

function updateSidebarUpdateBadge(info) {
  const btn = $('#openUpdatesBtn');
  const dot = $('#updDot');
  const ver = $('#appVersionBadge');
  if (!info) return;
  if (info.updateAvailable) {
    btn.classList.add('has-update');
    dot.hidden = false;
    $('#updBtnLabel').textContent = 'Update available';
    ver.textContent = `v${info.latestVersion}`;
  } else {
    btn.classList.remove('has-update');
    dot.hidden = true;
    $('#updBtnLabel').textContent = 'Updates';
    ver.textContent = `v${info.currentVersion || S.appInfo?.version || '1.3.1'}`;
  }
}

async function checkUpdatesQuiet() {
  try {
    const info = await CW.checkUpdate({ force: false });
    S.updateInfo = info;
    updateSidebarUpdateBadge(info);
    // Auto-install & restart on packaged releases when user enabled autoInstallUpdates
    const autoOn = S.settings?.autoInstallUpdates !== false;
    const isPackagedKind = info?.installKind === 'appimage' || info?.installKind === 'win-portable' || info?.installKind === 'deb';
    if (autoOn && info?.ok && info?.updateAvailable && info?.canAutoApply && isPackagedKind && !S.updating) {
      toast(`Update v${info.latestVersion} found — installing & restarting automatically…`, 4500);
      $('#updAutoInstallChk').checked = true;
      renderUpdateModal(info);
      $('#updatesModal').hidden = false;
      triggerInstallUpdate();
    }
  } catch {}
}

function renderUpdateModal(info) {
  const banner = $('#updBanner');
  $('#updCurVer').textContent = `v${info?.currentVersion || S.appInfo?.version || '—'}`;
  $('#updLatestVer').textContent = info?.ok ? `v${info.latestVersion}` : 'Unavailable';
  $('#updKind').textContent = installKindLabel(info?.installKind);
  $('#updAsset').textContent = info?.asset
    ? `${info.asset.name} (${fmtBytes(info.asset.size)})`
    : (info?.installKind === 'git' ? 'git pull --ff-only' : 'GitHub Releases');

  if (!info?.ok) {
    banner.className = 'upd-banner err';
    banner.textContent = info?.error || 'Could not reach GitHub Releases.';
  } else if (info.updateAvailable) {
    banner.className = 'upd-banner avail';
    banner.textContent = `New version available: ${info.releaseName || 'v' + info.latestVersion}`;
  } else {
    banner.className = 'upd-banner ok';
    banner.textContent = `You are up to date (v${info.currentVersion}).`;
  }

  const notesWrap = $('#updNotesWrap');
  if (info?.releaseNotes) {
    notesWrap.hidden = false;
    $('#updNotes').innerHTML = renderMd(info.releaseNotes);
  } else {
    notesWrap.hidden = true;
  }

  const installBtn = $('#updInstallBtn');
  installBtn.disabled = S.updating || !info?.ok || !info?.updateAvailable;
  installBtn.textContent = S.updating ? 'Installing & Restarting…' : 'Install & Restart';
}

function renderUpdateProgress(p) {
  $('#updProgressWrap').hidden = false;
  const pct = typeof p.percent === 'number' ? p.percent : 0;
  $('#updBarFill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $('#updProgPct').textContent = `${pct}%`;
  if (p.phase === 'downloading') {
    const dl = p.total ? `${fmtBytes(p.downloaded)} / ${fmtBytes(p.total)}` : fmtBytes(p.downloaded);
    $('#updProgText').textContent = `Downloading update… (${dl})`;
  } else {
    $('#updProgText').textContent = p.message || p.phase || 'Updating…';
  }
}

async function runUpdateCheck(force = true) {
  const banner = $('#updBanner');
  banner.className = 'upd-banner';
  banner.textContent = 'Checking GitHub Releases (mxsp/mxgpt)…';
  $('#updCheckBtn').disabled = true;
  $('#updInstallBtn').disabled = true;
  try {
    const info = await CW.checkUpdate({ force });
    S.updateInfo = info;
    updateSidebarUpdateBadge(info);
    renderUpdateModal(info);
  } catch (e) {
    banner.className = 'upd-banner err';
    banner.textContent = `Check failed: ${e.message}`;
  } finally {
    $('#updCheckBtn').disabled = false;
  }
}

function openUpdatesModal() {
  $('#updProgressWrap').hidden = true;
  $('#updCmdHint').hidden = true;
  $('#updAutoInstallChk').checked = S.settings?.autoInstallUpdates !== false;
  $('#updatesModal').hidden = false;
  if (S.updateInfo) renderUpdateModal(S.updateInfo);
  runUpdateCheck(true);
}

async function triggerInstallUpdate() {
  if (S.updating) return;
  S.updating = true;
  $('#updInstallBtn').disabled = true;
  $('#updInstallBtn').textContent = 'Installing & Restarting…';
  $('#updCheckBtn').disabled = true;
  $('#updCmdHint').hidden = true;
  try {
    const res = await CW.applyUpdate();
    const banner = $('#updBanner');
    banner.className = 'upd-banner ok';
    banner.textContent = res.message || 'Update installed — restarting…';
    toast(res.message || 'Update installed — restarting…', 4500);
    if (res.commandHint) {
      $('#updCmdHint').hidden = false;
      $('#updCmdText').textContent = res.commandHint;
    }
  } catch (e) {
    const banner = $('#updBanner');
    banner.className = 'upd-banner err';
    banner.textContent = `Update failed: ${e.message}`;
    toast(e.message, 5000);
  } finally {
    S.updating = false;
    $('#updCheckBtn').disabled = false;
    $('#updInstallBtn').textContent = 'Install & Restart';
    $('#updInstallBtn').disabled = !S.updateInfo?.updateAvailable;
  }
}

async function doLogout() {
  const r = await CW.logout();
  S.settings = r.settings;
  $('#settingsModal').hidden = true;
  renderAccountUI();
  showLoginScreen();
  toast('Signed out');
}

// ---- Event Wiring
$('#collapseBtn').onclick = () => { $('#sidebar').classList.add('collapsed'); $('#expandBtn').hidden = false; };
$('#expandBtn').onclick = () => { $('#sidebar').classList.remove('collapsed'); $('#expandBtn').hidden = true; };
$('#newChatBtn').onclick = () => newChat();
if ($('#sidebarScopeSwitch')) {
  $('#sidebarScopeSwitch').querySelectorAll('button[data-scope]').forEach((btn) => {
    btn.onclick = () => setSidebarScope(btn.dataset.scope, true);
  });
}
if ($('#mcpAddBtn')) {
  $('#mcpAddBtn').onclick = async () => {
    const name = $('#mcpAddName').value.trim();
    const transport = $('#mcpAddTransport').value || 'http';
    const target = $('#mcpAddTarget').value.trim();
    const mode = $('#mcpAddMode').value || 'readonly';
    if (!name || !target) { toast('Enter server name and URL or command'); return; }
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `mcp_${Date.now()}`;
    const entry = transport === 'http'
      ? { id, name, transport: 'http', url: target, mode, enabled: true }
      : { id, name, transport: 'stdio', command: target.split(/\s+/)[0], args: target.split(/\s+/).slice(1), mode, enabled: true };
    const list = [...(S.settings?.mcpServers || []).filter((x) => x.id !== id), entry];
    const d = await CW.saveSettings({ mcpServers: list });
    S.settings = d.settings;
    $('#mcpAddName').value = '';
    $('#mcpAddTarget').value = '';
    renderCompanyMcpAndSkills();
    toast(`Added MCP server "${name}"`);
  };
}
if ($('#refreshMcpBtn')) {
  $('#refreshMcpBtn').onclick = async () => {
    await CW.clearMcpCache?.();
    renderCompanyMcpAndSkills();
    toast('Refreshed MCP servers');
  };
}
if ($('#scaffoldCompanyBtn')) {
  $('#scaffoldCompanyBtn').onclick = async () => {
    try {
      const dept = $('#setDepartmentProfile')?.value || 'obsolescence';
      const r = await CW.scaffoldCompanyWorkspace({ department: dept });
      loadFiles('');
      renderCompanyMcpAndSkills();
      toast(r.created?.length ? `Created: ${r.created.join(', ')}` : '.cowork/ structure already exists');
    } catch (e) { toast(e.message, 4000); }
  };
}
if ($('#quickSwitchOllamaBtn')) {
  $('#quickSwitchOllamaBtn').onclick = () => {
    $('#setEndpointType').value = 'ollama';
    $('#setEndpointUrl').value = 'http://localhost:11434';
    $('#setLocalOllamaOnly').checked = true;
    selectProviderPreset('ollama', false);
    toast('Configured for Local Ollama — scanning LAN for Ollama servers…');
  };
}
if ($('#discoverOllamaBtn')) {
  $('#discoverOllamaBtn').onclick = () => {
    S._settingsOllamaScanned = true;
    runOllamaDiscovery({
      statusEl: $('#ollamaDiscoverStatus'),
      listEl: $('#ollamaDiscoverList'),
      btnEl: $('#discoverOllamaBtn'),
      onPick: pickDiscoveredOllamaInSettings,
    });
  };
}
if ($('#lpDiscoverOllamaBtn')) {
  $('#lpDiscoverOllamaBtn').onclick = () => {
    S._lpOllamaScanned = true;
    runOllamaDiscovery({
      statusEl: $('#lpOllamaDiscoverStatus'),
      listEl: $('#lpOllamaDiscoverList'),
      btnEl: $('#lpDiscoverOllamaBtn'),
      onPick: (srv) => {
        $('#lpUrl').value = srv.url;
        if (srv.models?.length) {
          const { fast, smart } = pickLocalModels(srv.models);
          $('#lpFast').value = fast;
          $('#lpSmart').value = smart;
        }
        toast(`Selected Ollama at ${srv.url} (${srv.modelCount} models)`);
      },
    });
  };
}
$('#chatSearch').oninput = (e) => { S.chatSearch = e.target.value; renderSidebarTree(); };
$('#themeBtn').onclick = toggleTheme;
$('#openSettingsBtn').onclick = () => openSettings('models');
$('#footProviderBtn').onclick = () => openSettings('providers');
$('#footLoginBtn').onclick = showLoginScreen;
$('#logoutBtn').onclick = doLogout;
$('#settingsLogoutBtn').onclick = doLogout;
$('#openUpdatesBtn').onclick = openUpdatesModal;
$('#closeSettingsBtn').onclick = () => { $('#settingsModal').hidden = true; };
$('#closeUpdatesBtn').onclick = () => { if (!S.updating) $('#updatesModal').hidden = true; };

// Login screen wiring
$('#loginTabs').onclick = (e) => {
  const b = e.target.closest('button[data-ltab]');
  if (!b) return;
  const tab = b.dataset.ltab;
  $$('#loginTabs button').forEach((x) => x.classList.toggle('on', x.dataset.ltab === tab));
  $('#loginMxgptForm').hidden = tab !== 'mxgpt';
  $('#loginProviderForm').hidden = tab !== 'provider';
};
$('#loginPwEye').onclick = () => {
  const inp = $('#loginPw');
  inp.type = inp.type === 'password' ? 'text' : 'password';
  inp.focus();
};
$('#lpKeyEye').onclick = () => {
  const inp = $('#lpKey');
  inp.type = inp.type === 'password' ? 'text' : 'password';
  inp.focus();
};
$('#loginSkipBtn').onclick = () => { hideLoginScreen(); openPanel('files'); };

$('#loginMxgptForm').onsubmit = async (e) => {
  e.preventDefault();
  const err = $('#loginErr');
  const btn = $('#loginSubmitBtn');
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  try {
    const r = await CW.login({
      endpointType: 'mxgpt',
      providerPreset: 'mxgpt',
      endpointUrl: $('#loginUrl').value.trim(),
      username: $('#loginUser').value.trim(),
      password: $('#loginPw').value,
    });
    S.settings = r.settings;
    renderAccountUI();
    hideLoginScreen();
    checkConnectionQuiet();
    toast(`Signed in to ${new URL(S.settings.endpointUrl).host}`);
  } catch (ex) {
    err.textContent = ex.message || 'Sign in failed';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Continue';
  }
};

$('#loginProviderForm').onsubmit = async (e) => {
  e.preventDefault();
  const err = $('#lpErr');
  const btn = $('#lpSubmitBtn');
  const preset = S.providerPresets.find((x) => x.id === S.loginPreset) || S.providerPresets.find((x) => x.id === 'ollama');
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  try {
    const r = await CW.login({
      endpointType: preset.endpointType,
      providerPreset: preset.id,
      endpointUrl: $('#lpUrl').value.trim() || preset.endpointUrl,
      apiKey: $('#lpKey').value.trim(),
      fastModel: $('#lpFast').value.trim() || preset.fastModel,
      smartModel: $('#lpSmart').value.trim() || preset.smartModel,
    });
    S.settings = r.settings;
    renderAccountUI();
    hideLoginScreen();
    checkConnectionQuiet();
    toast(`Connected to ${preset.label}`);
  } catch (ex) {
    err.textContent = ex.message || 'Connection failed';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect & Continue';
  }
};

// Topbar & Composer controls
$$('.top-actions .ghost-btn[data-panel]').forEach((b) => {
  b.onclick = () => openPanel(b.dataset.panel, true);
});
$('#panelClose').onclick = closePanel;
$('#wsTopPill').onclick = () => openPanel('files', false);
$('#webToggleBtn').onclick = async () => {
  S.toolWebSearch = !S.toolWebSearch;
  $('#webToggleBtn').classList.toggle('on', S.toolWebSearch);
  await CW.saveSettings({ toolWebSearch: S.toolWebSearch });
  toast(S.toolWebSearch ? 'Web Search enabled' : 'Web Search disabled');
};
$('#filesToggleBtn').onclick = async () => {
  S.toolOsFiles = !S.toolOsFiles;
  $('#filesToggleBtn').classList.toggle('on', S.toolOsFiles);
  await CW.saveSettings({ toolOsFiles: S.toolOsFiles });
  toast(S.toolOsFiles ? 'OS File Access enabled' : 'OS File Access disabled');
};
$('#simpleToggleBtn').onclick = async () => {
  S.simpleMode = !S.simpleMode;
  renderSimpleToggle();
  await CW.saveSettings({ simpleChat: S.simpleMode }).catch(() => {});
  toast(S.simpleMode ? 'Simple chat ON — web, files, code & tools are off for faster replies' : 'Simple chat OFF — full tools enabled');
};
$('#containerToggleBtn').onclick = async () => {
  S.containerEnabled = !S.containerEnabled;
  $('#containerToggleBtn').classList.toggle('on', S.containerEnabled);
  await CW.saveSettings({ toolContainer: S.containerEnabled, containerEnabled: S.containerEnabled });
  toast(S.containerEnabled ? 'Container code execution enabled' : 'Container code execution paused');
};

// Projects & Auto-Accept Edits Wiring
$('#addProjectBtn').onclick = () => openProjectModal(null);
$('#closeProjectModalBtn').onclick = () => { $('#projectModal').hidden = true; };
$('#cancelProjectBtn').onclick = () => { $('#projectModal').hidden = true; };
$('#projBrowsePathBtn').onclick = async () => {
  const r = await CW.pickProjectPath();
  if (r.canceled) return;
  $('#projPathInput').value = r.path;
  if (!$('#projNameInput').value.trim()) $('#projNameInput').value = r.suggestedName || '';
};
$('#saveProjectBtn').onclick = async () => {
  const pPath = $('#projPathInput').value.trim();
  if (!pPath) { toast('Choose a local project folder path first'); return; }
  try {
    const res = await CW.saveProject({
      id: S.editingProjectId || undefined,
      name: $('#projNameInput').value.trim(),
      color: $('#projColorInput').value,
      path: pPath,
      autoMapGraph: $('#projAutoMapChk').checked,
      autoAcceptEdits: $('#projAutoAcceptChk').checked,
      autoRunContainer: $('#projAutoContainerChk').checked,
      codeExecutionTarget: $('#projCodeExecTarget').value || 'container',
      containerImage: $('#projContainerImgInput').value.trim() || 'python:3.12-slim',
      containerNetwork: $('#projContainerNetInput').value,
      containerMountMode: $('#projContainerMountInput').value,
      instructions: $('#projInstrInput').value.trim(),
      activate: true,
    });
    S.projects = res.projects || [];
    S.activeProject = res.activeProject;
    S.settings = res.settings;
    S.cwd = '';
    S.graphData = null;
    $('#projectModal').hidden = true;
    renderSidebarTree();
    renderWorkspaceUI();
    renderExecEnvUI();
    renderAutoAcceptPill();
    loadFiles('');
    loadOfficeQuickStrip();
    toast(`Project "${S.activeProject.name}" ready`);
    if (S.activeProject.autoMapGraph) {
      triggerBackgroundGraphMap(S.activeProject);
    }
  } catch (e) { toast(e.message, 4000); }
};
$('#deleteProjectBtn').onclick = async () => {
  if (!S.editingProjectId) return;
  const r = await CW.deleteProject(S.editingProjectId);
  S.projects = r.projects || [];
  S.activeProject = r.activeProject;
  S.settings = r.settings;
  $('#projectModal').hidden = true;
  renderSidebarTree();
  renderWorkspaceUI();
  renderAutoAcceptPill();
  toast('Project removed from sidebar (local files untouched)');
};
$('#autoAcceptTopPill').onclick = toggleUnifiedAutoMode;
$('#autoModeToggleBtn').onclick = toggleUnifiedAutoMode;
if ($('#execEnvTopPill')) {
  $('#execEnvTopPill').onclick = () => setStandardExecEnv(getEffectiveExecTarget() === 'host' ? 'container' : 'host');
}
$('#execEnvSeg').onclick = (e) => {
  const b = e.target.closest('button[data-env]');
  if (!b) return;
  setStandardExecEnv(b.dataset.env);
};

// Streamlined Unified Composer Controls Menu
$('#composerMenuBtn').onclick = (e) => {
  e.stopPropagation();
  const menu = $('#composerMenu');
  const nextOpen = menu.hidden;
  menu.hidden = !nextOpen;
  $('#composerMenuBtn').classList.toggle('active', nextOpen);
  if (nextOpen) renderComposerMenuSummary();
};
$('#composerOpenSettingsBtn').onclick = () => {
  $('#composerMenu').hidden = true;
  $('#composerMenuBtn').classList.remove('active');
  openSettings('models');
};
document.addEventListener('click', (e) => {
  const menu = $('#composerMenu');
  if (!menu || menu.hidden) return;
  if (!menu.contains(e.target) && !$('#composerMenuBtn').contains(e.target)) {
    menu.hidden = true;
    $('#composerMenuBtn').classList.remove('active');
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#composerMenu') && !$('#composerMenu').hidden) {
    $('#composerMenu').hidden = true;
    $('#composerMenuBtn').classList.remove('active');
  }
});

// Topbar Available Models Dropdown
$('#activeModelSelect').onchange = async () => {
  const chosen = $('#activeModelSelect').value;
  if (!chosen) return;
  const field = getModelFieldForMode(S.mode);
  try {
    const r = await CW.saveSettings({ [field]: chosen });
    S.settings = r.settings || S.settings;
    $('#modeHint').textContent = modeHintText(S.mode);
    renderAvailableModelsDropdown();
    toast(`Model (${S.mode}) → ${chosen}`);
  } catch (e) {
    toast(e.message, 4000);
  }
};

// Password-Protected Overboost (Energy) Unlock / Lock
async function handleUnlockOverboost() {
  const pwInput = $('#overboostPwInput');
  const msg = $('#overboostMsg');
  const pw = pwInput.value;
  msg.hidden = true;
  try {
    const r = await CW.unlockOverboost(pw);
    S.settings = r.settings || S.settings;
    if (Array.isArray(r.models)) S.availableModels = r.models;
    pwInput.value = '';
    renderOverboostUI();
    renderAvailableModelsDropdown();
    if (S.availableModels.length) renderFetchedModels(S.availableModels);
    msg.className = 'ob-msg ok';
    msg.textContent = `⚡ Overboost unlocked! ${S.availableModels.length} models available & all token limits removed.`;
    msg.hidden = false;
    toast('⚡ Overboost unlocked — Go models enabled & limits removed!');
  } catch (e) {
    msg.className = 'ob-msg';
    msg.textContent = e.message || 'Incorrect Overboost password';
    msg.hidden = false;
    pwInput.select();
    pwInput.focus();
  }
}
$('#overboostUnlockBtn').onclick = handleUnlockOverboost;
$('#overboostPwInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); handleUnlockOverboost(); }
});
$('#overboostLockBtn').onclick = async () => {
  try {
    const r = await CW.lockOverboost();
    S.settings = r.settings || S.settings;
    if (Array.isArray(r.models)) S.availableModels = r.models;
    $('#setFastModel').value = S.settings.fastModel || '';
    $('#setSmartModel').value = S.settings.smartModel || '';
    $('#setAgentModel').value = S.settings.agentModel || S.settings.fastModel || '';
    $('#setGraphMapperModel').value = S.settings.graphMapperModel || S.settings.fastModel || '';
    renderOverboostUI();
    renderAvailableModelsDropdown();
    renderFetchedModels(S.availableModels);
    $('#modeHint').textContent = modeHintText(S.mode);
    const msg = $('#overboostMsg');
    msg.className = 'ob-msg';
    msg.textContent = 'Overboost disabled — Go models hidden & standard token limits active.';
    msg.hidden = false;
    toast('Overboost disabled');
  } catch (e) {
    toast(e.message, 4000);
  }
};

// Knowledge Graph Controls
$('#graphBuildBtn').onclick = () => buildAndRenderGraph(true);
$('#graphLayoutSeg').onclick = (e) => {
  const b = e.target.closest('button[data-layout]');
  if (!b) return;
  $$('#graphLayoutSeg button').forEach((x) => x.classList.toggle('on', x === b));
  S.graphView?.applyLayout(b.dataset.layout);
};
$('#graphTreeEdgesBtn').onclick = () => {
  S.graphTreeEdges = !S.graphTreeEdges;
  $('#graphTreeEdgesBtn').textContent = S.graphTreeEdges ? 'Folders: On' : 'Folders: Off';
  S.graphView?.setShowTreeEdges(S.graphTreeEdges);
};
$('#graphFitBtn').onclick = () => S.graphView?.fitToView();
$('#graphZoomInBtn').onclick = () => S.graphView?.zoomBy(1.22);
$('#graphZoomOutBtn').onclick = () => S.graphView?.zoomBy(1 / 1.22);
$('#graphExpandBtn').onclick = () => {
  S.graphExpanded = !S.graphExpanded;
  $('#panel').classList.toggle('graph-expanded', S.graphExpanded);
  $('#graphExpandBtn').textContent = S.graphExpanded ? 'Shrink' : 'Expand';
  setTimeout(() => { S.graphView?.resize(); S.graphView?.fitToView(); }, 80);
};
$('#graphSearchInput').oninput = (e) => S.graphView?.setSearch(e.target.value);
$('#graphFilters').onclick = (e) => {
  const b = e.target.closest('button[data-kind]');
  if (!b) return;
  const k = b.dataset.kind;
  if (S.graphFilters.has(k)) S.graphFilters.delete(k);
  else S.graphFilters.add(k);
  b.classList.toggle('on', S.graphFilters.has(k));
  S.graphView?.setFilters(S.graphFilters);
};

// Container Sandbox Controls
$('#ctRefreshBtn').onclick = () => loadContainerStatus(true);
$('#ctLang').onchange = () => {
  const l = $('#ctLang').value;
  if (l === 'python') $('#ctImage').value = 'python:3.12-slim';
  else if (l === 'javascript') $('#ctImage').value = 'node:22-alpine';
  else if (l === 'bash') $('#ctImage').value = 'ubuntu:24.04';
};
$('#ctRunBtn').onclick = runSandboxContainer;
$('#ctStopBtn').onclick = () => {
  if (S.activeContainerRunId) CW.stopContainerRun(S.activeContainerRunId);
};
$('#ctSendOutBtn').onclick = () => {
  const out = ($('#ctTerminal').textContent || '').trim();
  if (!out || out.startsWith('Container output will stream')) {
    toast('Run something in the container first');
    return;
  }
  const meta = ($('#ctRunMeta')?.textContent || '').trim();
  const isErr = /fail|exit [1-9]/i.test(meta);
  sendPrompt(
    `Analyze this execution output from my workspace:\n\`\`\`\n${out.slice(0, 6000)}\n\`\`\``,
    {
      isHarness: true,
      harnessMeta: {
        status: isErr ? 'error' : 'ok',
        label: isErr ? 'Execution Failed' : 'Execution Output',
        title: `${$('#ctExecTarget')?.value === 'host' ? 'Host' : 'Container'} · ${$('#ctLang')?.value || 'code'}${meta ? ' · ' + meta : ''}`,
        output: out.slice(0, 6000),
      },
    }
  );
};
$('#attachFileBtn').onclick = async () => {
  const res = await CW.pickFiles();
  if (res.canceled) return;
  if (res.switchedWorkspace) {
    S.settings = res.settings;
    S.cwd = '';
    renderWorkspaceUI();
    loadFiles('');
  }
  for (const p of res.pinned || []) {
    if (!S.pinnedFiles.includes(p)) S.pinnedFiles.push(p);
  }
  renderPinned();
  toast(`Attached ${res.pinned.length} file${res.pinned.length > 1 ? 's' : ''}`);
};

$('#modeSeg').onclick = (e) => { const b = e.target.closest('button[data-mode]'); if (b) setMode(b.dataset.mode); };
$('#thinkSeg').onclick = (e) => { const b = e.target.closest('button[data-think]'); if (b) setThink(b.dataset.think); };
$('#sendBtn').onclick = () => {
  const curStream = getStreamForCurrentView();
  const inp = $('#promptInput');
  const txt = inp.value.trim();
  if (curStream && txt) {
    if (queuePromptForCurrentChat(txt)) {
      inp.value = '';
      inp.style.height = 'auto';
      updateSendButtonState();
    }
    return;
  }
  sendPrompt();
};
$('#promptInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (getStreamForCurrentView()) {
      const inp = $('#promptInput');
      const txt = inp.value.trim();
      if (txt && queuePromptForCurrentChat(txt)) {
        inp.value = '';
        inp.style.height = 'auto';
        updateSendButtonState();
      }
      return;
    }
    sendPrompt();
  }
});
$('#promptInput').addEventListener('input', () => {
  if (getStreamForCurrentView()) updateSendButtonState();
});
$('#edAddRowBtn').onclick = () => {
  const sheet = getCurrentSheetObj();
  if (!sheet) return;
  const cols = Math.max(1, sheet.rows[0]?.length || 1);
  sheet.rows.push(new Array(cols).fill(''));
  S.editorTableDirty = true;
  $('#edDirtyDot').hidden = false;
  $('#edSaveBtn').disabled = false;
  renderEditorTable($('#edTableFilter').value);
};
$('#promptInput').addEventListener('input', (e) => {
  e.target.style.height = 'auto';
  e.target.style.height = Math.min(e.target.scrollHeight, 200) + 'px';
});
$$('.starter').forEach((b) => {
  b.onclick = () => { setMode('copilot'); sendPrompt(b.dataset.prompt); };
});

// OS Files & Editor wiring
$('#osUpBtn').onclick = () => {
  if (S.cwd) {
    const parent = S.cwd.includes('/') ? S.cwd.slice(0, S.cwd.lastIndexOf('/')) : '';
    loadFiles(parent);
  } else {
    navigateOsTo('..');
  }
};
$('#osPathInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    navigateOsTo($('#osPathInput').value.trim());
  }
});
$('#wsPickBtn').onclick = pickWorkspaceFolder;
$('#refreshFilesBtn').onclick = () => loadFiles(S.cwd);
$('#fileSearchBtn').onclick = searchLocalFiles;
$('#fileSearchClearBtn').onclick = () => { $('#fileSearchInput').value = ''; loadFiles(S.cwd); };
$('#fileSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchLocalFiles(); });
$('#newFileBtn').onclick = createNewFile;
$('#newFolderBtn').onclick = createNewFolder;
$('#auditWsBtn').onclick = () => {
  setMode('copilot');
  sendPrompt(`Audit the folder "${S.cwd || '/'}" in my workspace and propose a clean organization plan using file-actions.`);
};

$('#edBackBtn').onclick = () => { closeFileEditor(); loadFiles(S.cwd); };
$('#edTextarea').oninput = updateEditorStats;
$('#edSaveBtn').onclick = saveEditorFile;
$('#edPinBtn').onclick = () => { if (S.editor) togglePin(S.editor.path); };
$('#edRenameBtn').onclick = () => { if (S.editor) renameItem(S.editor.path, S.editor.name); };
$('#edOpenOsBtn').onclick = () => { if (S.editor) CW.openFile(S.editor.path).catch((e) => toast(e.message)); };
$('#edRevealBtn').onclick = () => { if (S.editor) CW.revealFile(S.editor.path); };
$('#edAskAiBtn').onclick = () => {
  if (!S.editor) return;
  if (!S.pinnedFiles.includes(S.editor.path)) {
    S.pinnedFiles.push(S.editor.path);
    renderPinned();
    updateEditorPinBtn();
  }
  const inp = $('#promptInput');
  inp.value = `Review and help me improve "${S.editor.path}" (propose edits via file-actions if needed): `;
  inp.focus();
};

// Notes & Quick Local Tools / Research / Undo wiring
$('#saveNoteBtn').onclick = async () => {
  const title = $('#noteTitleInput').value.trim();
  const content = $('#noteContentInput').value.trim();
  if (!title && !content) { toast('Write a note title or content first'); return; }
  await CW.saveNote({
    title: title || content.slice(0, 48),
    tags: $('#noteTagsInput').value,
    content,
  });
  $('#noteTitleInput').value = '';
  $('#noteTagsInput').value = '';
  $('#noteContentInput').value = '';
  loadNotes();
  toast('Saved to Copilot memory');
};

$('#quickGitBtn').onclick = async () => {
  const out = $('#quickToolOut');
  out.hidden = false; out.textContent = 'Running git inspect…';
  try {
    const r = await CW.gitInspect('status');
    out.textContent = r.text;
  } catch (e) { out.textContent = e.message; }
};

$('#quickSysBtn').onclick = async () => {
  const out = $('#quickToolOut');
  out.hidden = false; out.textContent = 'Inspecting local system & dev runtimes…';
  try {
    const r = await CW.systemInfo();
    out.textContent = r.text;
  } catch (e) { out.textContent = e.message; }
};

$('#quickCalcBtn').onclick = async () => {
  const expr = await askText({
    title: 'Sandboxed JS Evaluator',
    label: 'JavaScript expression or snippet',
    placeholder: '(1024 * 64) / 3.14159',
  });
  if (!expr) return;
  const out = $('#quickToolOut');
  out.hidden = false;
  try {
    const r = await CW.calcJs(expr);
    out.textContent = r.text;
  } catch (e) { out.textContent = `Error: ${e.message}`; }
};

$('#resSearchBtn').onclick = quickResearch;
$('#resSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') quickResearch(); });
$('#refreshUndoBtn').onclick = loadUndo;

// Artifact Canvas Toolbar & Inline Artifact Card Click Delegation
$('#messages').addEventListener('click', (e) => {
  const card = e.target.closest('.art-card[data-art-id]');
  if (!card) return;
  const art = S.artifacts.get(card.dataset.artId);
  if (art) openArtifact(art, art.streaming ? 'code' : 'preview');
});

$('#artTabs').onclick = (e) => {
  const b = e.target.closest('button[data-arttab]');
  if (!b) return;
  S.artifactTab = b.dataset.arttab;
  S.artifactUserPickedTab = true;
  renderArtifactPane();
};

$('#artCopyBtn').onclick = () => {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  if (!art) return;
  navigator.clipboard?.writeText(art.code || '');
  toast('Artifact code copied');
};

$('#artSaveBtn').onclick = async () => {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  if (!art) return;
  try {
    const r = await CW.saveArtifact(art);
    if (!r.canceled) toast(`Saved ${r.filePath}`);
  } catch (e) { toast(e.message); }
};

$('#artOpenExtBtn').onclick = async () => {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  if (!art) return;
  try {
    await CW.openArtifactInBrowser(buildArtifactHtml(art));
    toast('Opened artifact in OS browser');
  } catch (e) { toast(e.message); }
};

$('#artRefreshBtn').onclick = () => {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  if (!art) return;
  const frame = $('#artFrame');
  frame.dataset.renderedId = '';
  frame.dataset.renderedLen = '';
  S.artifactTab = 'preview';
  renderArtifactPane();
  toast('Preview refreshed');
};

// Settings Tabs & Model Focus
$('#settingsTabs').onclick = (e) => {
  const b = e.target.closest('button[data-stab]');
  if (b) setSettingsTab(b.dataset.stab);
};
const bindModelFocus = (sel, target) => {
  $(sel).addEventListener('focus', () => {
    S.assignModelTarget = target;
    $$('#fmTarget button').forEach((x) => x.classList.toggle('on', x.dataset.target === target));
  });
};
bindModelFocus('#setFastModel', 'fast');
bindModelFocus('#setSmartModel', 'smart');
bindModelFocus('#setAgentModel', 'agent');
bindModelFocus('#setGraphMapperModel', 'graph');

// Save current Provider form as Reusable Profile
$('#saveAsProfileBtn').onclick = async () => {
  const preset = S.providerPresets.find((x) => x.id === S.selectedPreset);
  const suggested = preset?.label || $('#setEndpointType').value.toUpperCase();
  const name = await askText({
    title: 'Save Provider Profile',
    label: 'Give this provider configuration a name',
    value: suggested,
    placeholder: 'e.g. Work OpenAI, Local Ollama, mx-GPT',
  });
  if (!name) return;
  try {
    const form = collectSettingsForm();
    await CW.saveProvider({
      name,
      endpointType: form.endpointType,
      presetId: form.providerPreset,
      endpointUrl: form.endpointUrl,
      username: form.username,
      password: form.password === '__KEEP__' ? (S.settings?.hasPassword ? '__KEEP__' : '') : form.password,
      apiKey: form.apiKey === '__KEEP__' ? (S.settings?.hasApiKey ? '__KEEP__' : '') : form.apiKey,
      fastModel: form.fastModel,
      smartModel: form.smartModel,
    });
    await loadSavedProviders();
    toast(`Saved provider profile "${name}"`);
  } catch (e) { toast(e.message, 4000); }
};

// Settings & Providers Modal wiring
$('#resetDefaultProviderBtn').onclick = () => {
  selectProviderPreset('ollama', true);
  toast('Reset to default: Local Ollama (http://127.0.0.1:11434)');
};
$('#fmTarget').onclick = (e) => {
  const b = e.target.closest('button[data-target]');
  if (!b) return;
  S.assignModelTarget = b.dataset.target;
  $$('#fmTarget button').forEach((x) => x.classList.toggle('on', x.dataset.target === S.assignModelTarget));
};
$('#setEndpointType').onchange = () => {
  const t = $('#setEndpointType').value;
  syncProviderAuthUI(t);
  const matching = S.providerPresets.find((p) => p.endpointType === t);
  if (matching) {
    S.selectedPreset = matching.id;
    $('#providerHint').textContent = matching.hint || '';
    renderProviderChips();
  }
  if (t === 'ollama' && !$('#setEndpointUrl').value.trim()) $('#setEndpointUrl').value = 'http://127.0.0.1:11434';
  else if (t === 'anthropic' && !$('#setEndpointUrl').value.includes('anthropic')) $('#setEndpointUrl').value = 'https://api.anthropic.com';
  else if (t === 'openai' && $('#setEndpointUrl').value.includes('11434')) $('#setEndpointUrl').value = 'https://api.openai.com/v1';
};
$('#testConnBtn').onclick = async () => {
  const out = $('#testOut');
  out.hidden = false; out.className = 'test-out'; out.textContent = 'Testing connection & fetching models…';
  try {
    const r = await CW.testEndpoint(collectSettingsForm());
    out.className = 'test-out ok';
    out.textContent = `Connected to ${r.endpointUrl} (${r.latencyMs}ms) · ${r.models.length} model${r.models.length === 1 ? '' : 's'} available`;
    renderFetchedModels(r.models);
  } catch (e) {
    out.className = 'test-out err';
    out.textContent = `Connection failed: ${e.message}`;
    $('#fetchedModelsWrap').hidden = true;
  }
};
$('#saveSettingsBtn').onclick = async () => {
  try {
    const d = await CW.saveSettings(collectSettingsForm());
    S.settings = d.settings;
    if (d.activeProject) {
      S.activeProject = d.activeProject;
      const idx = S.projects.findIndex((x) => x.id === d.activeProject.id);
      if (idx >= 0) S.projects[idx] = d.activeProject;
    }
    S.cwd = '';
    S.toolWebSearch = S.settings.toolWebSearch !== false;
    S.toolOsFiles = S.settings.toolOsFiles !== false;
    S.containerEnabled = S.settings.toolContainer !== false && S.settings.containerEnabled !== false;
    S.piiShield = Boolean(S.settings.piiShieldEnabled);
    $('#webToggleBtn').classList.toggle('on', S.toolWebSearch);
    $('#filesToggleBtn').classList.toggle('on', S.toolOsFiles);
    $('#containerToggleBtn').classList.toggle('on', S.containerEnabled);
    $('#shieldToggleBtn').classList.toggle('on', S.piiShield);
    $('#ctExecTarget').value = getEffectiveExecTarget();
    renderExecEnvUI();
    renderProjectsList();
    $('#ctImage').value = S.settings.containerImage || 'python:3.12-slim';
    $('#ctNet').value = S.settings.containerNetwork || 'none';
    $('#ctMount').value = S.settings.containerMountMode || 'rw';
    if (S.settings.defaultMode) setMode(S.settings.defaultMode);
    if (S.settings.think) setThink(S.settings.think);
    $('#settingsModal').hidden = true;
    hideLoginScreen();
    renderAccountUI();
    renderWorkspaceUI();
    renderAutoAcceptPill();
    loadFiles('');
    checkConnectionQuiet();
    toast('Settings saved');
  } catch (e) { toast(e.message); }
};

// Updater Modal wiring
$('#updCheckBtn').onclick = () => runUpdateCheck(true);
// About tab: the only outbound links (company website + GitHub repo)
document.querySelectorAll('[data-ext-url]').forEach((b) => {
  b.addEventListener('click', () => CW.openExternal(b.dataset.extUrl));
});
$('#updOpenGithubBtn').onclick = () => CW.openExternal(S.updateInfo?.releaseUrl || 'https://github.com/mxsp/mxgpt/releases');
$('#updCopyCmdBtn').onclick = () => { navigator.clipboard?.writeText($('#updCmdText').textContent || ''); toast('Command copied'); };
$('#updAutoInstallChk').onchange = async () => {
  const on = $('#updAutoInstallChk').checked;
  const r = await CW.saveSettings({ autoInstallUpdates: on });
  S.settings = r.settings;
  toast(on ? 'Auto-install & restart enabled' : 'Manual update install selected');
};
$('#updInstallBtn').onclick = () => triggerInstallUpdate();

// ============ v1.6.0 Controllers: Slash Workflows, Compare Diff, Tasks, KB, Automations, Clipboard, Screenshot Paste, Drag-Drop & Shield ============

// 1. Privacy / PII Redaction Shield toggle
$('#shieldToggleBtn').onclick = async () => {
  S.piiShield = !S.piiShield;
  $('#shieldToggleBtn').classList.toggle('on', S.piiShield);
  renderComposerMenuSummary();
  await CW.saveSettings({ piiShieldEnabled: S.piiShield });
  toast(S.piiShield ? 'Privacy Shield ON — emails, IBANs, phones, secrets & custom terms masked locally' : 'Privacy Shield OFF');
};

// 2. Host vs Container Target Selector (persists immediately as Standard Env) & Artifact PDF Export
$('#ctExecTarget').onchange = () => setStandardExecEnv($('#ctExecTarget').value);
$('#artPdfBtn').onclick = async () => {
  const art = S.activeArtifactId ? S.artifacts.get(S.activeArtifactId) : null;
  if (!art) { toast('Open an artifact first'); return; }
  try {
    const r = await CW.exportPdf({ title: art.title || 'Artifact', html: buildArtifactHtml(art) });
    if (!r.canceled) toast(`Exported PDF → ${r.filePath}`);
  } catch (e) { toast(e.message, 4000); }
};

// 3. CSV / Excel Data Desk Table Controls
$('#edTableToggleBtn').onclick = () => setEditorTableMode(!S.editorTableMode);
$('#edTableFilter').oninput = (e) => renderEditorTable(e.target.value);
$('#edExportXlsxBtn').onclick = async () => {
  if (!S.editorTable?.rows?.length) return;
  try {
    const title = (S.editor?.name || 'spreadsheet').replace(/\.[^.]+$/, '');
    const r = await CW.exportXlsx({ title, sheets: [{ name: title.slice(0, 28) || 'Data', rows: S.editorTable.rows }] });
    if (!r.canceled) toast(`Exported Excel → ${r.filePath}`);
  } catch (e) { toast(e.message, 4000); }
};

// 4. Side-by-Side Document Compare / Visual Diff Modal
async function openCompareModal() {
  S.lastCompare = null;
  $('#askCopilotDiffBtn').hidden = true;
  $('#cmpSummaryStats').textContent = '';
  $('#cmpDiffViewer').innerHTML = '<div class="muted-note" style="padding:14px">Choose two files above and click <b>Compare Files</b>.</div>';
  // Populate workspace file suggestions in datalist
  try {
    const ls = await CW.listFiles(S.cwd || '');
    const dl = $('#cmpFileOptions');
    dl.innerHTML = (ls.items || [])
      .filter((x) => !x.isDir)
      .map((x) => `<option value="${esc(x.relPath)}"></option>`)
      .join('');
    if (S.pinnedFiles.length >= 2) {
      $('#cmpLeftInput').value = S.pinnedFiles[0];
      $('#cmpRightInput').value = S.pinnedFiles[1];
    }
  } catch {}
  $('#compareModal').hidden = false;
  setTimeout(() => $('#cmpLeftInput').focus(), 30);
}

async function runFileCompare() {
  const leftPath = $('#cmpLeftInput').value.trim();
  const rightPath = $('#cmpRightInput').value.trim();
  if (!leftPath || !rightPath) { toast('Enter two relative workspace file paths'); return; }
  $('#cmpDiffViewer').innerHTML = '<div class="muted-note" style="padding:14px">Computing diff…</div>';
  try {
    const res = await CW.compareFiles({ leftPath, rightPath });
    S.lastCompare = res;
    $('#cmpSummaryStats').innerHTML = res.identical
      ? 'Identical (0 changes)'
      : `<span class="diff-stat-add">+${res.added}</span> · <span class="diff-stat-del">−${res.removed}</span> · ${res.unchanged} unchanged`;
    $('#cmpDiffViewer').innerHTML = renderDiffLinesHtml(res);
    $('#askCopilotDiffBtn').hidden = false;
  } catch (e) {
    $('#cmpDiffViewer').innerHTML = `<div class="muted-note" style="padding:14px;color:var(--danger,#c53030)">${esc(e.message)}</div>`;
    toast(e.message, 4000);
  }
}

$('#compareFilesBtn').onclick = openCompareModal;
$('#quickCompareBtn').onclick = openCompareModal;
$('#closeCompareModalBtn').onclick = () => { $('#compareModal').hidden = true; };
$('#runCompareBtn').onclick = runFileCompare;
$('#askCopilotDiffBtn').onclick = () => {
  if (!S.lastCompare) return;
  const c = S.lastCompare;
  $('#compareModal').hidden = true;
  sendPrompt(`Explain all substantive differences, changed numbers, and potential risks between "${c.left.path}" and "${c.right.path}" (+${c.added} / -${c.removed} lines):\n\`\`\`diff\n${(c.unifiedText || '').slice(0, 8000)}\n\`\`\``);
};

// 5. Reusable Slash /Workflows Autocomplete & Manager
async function loadWorkflows() {
  try {
    const d = await CW.listWorkflows();
    S.workflows = d.workflows || [];
  } catch {}
}

function filteredSlashWorkflows(query) {
  const q = String(query || '').replace(/^\/+/, '').trim().toLowerCase();
  if (!q) return S.workflows;
  return S.workflows.filter((w) =>
    (w.slug || '').toLowerCase().includes(q)
    || (w.title || '').toLowerCase().includes(q)
    || (w.description || '').toLowerCase().includes(q)
  );
}

function hideSlashMenu() {
  $('#slashMenu').hidden = true;
}

function applySlashWorkflow(wf) {
  hideSlashMenu();
  if (!wf) return;
  if (wf.slug === 'compare') {
    $('#promptInput').value = '';
    openCompareModal();
    return;
  }
  const inp = $('#promptInput');
  inp.value = wf.prompt || '';
  inp.style.height = 'auto';
  inp.style.height = Math.min(inp.scrollHeight, 200) + 'px';
  inp.focus();
  inp.setSelectionRange(inp.value.length, inp.value.length);
}

function renderSlashMenu(filterText = '') {
  const menu = $('#slashMenu');
  const items = filteredSlashWorkflows(filterText);
  if (!items.length) { menu.hidden = true; return; }
  S.slashIndex = Math.max(0, Math.min(S.slashIndex, items.length - 1));
  menu.hidden = false;
  menu.innerHTML = '';
  items.forEach((wf, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slash-item' + (idx === S.slashIndex ? ' active' : '');
    btn.innerHTML = `
      <span class="slash-item-l">
        <span class="slash-cmd">/${esc(wf.slug)} · ${esc(wf.title)}</span>
        <span class="slash-desc">${esc(wf.description || wf.prompt.slice(0, 90))}</span>
      </span>
      <span class="slash-badge">${wf.builtin ? 'built-in' : 'custom'}</span>`;
    btn.onmousedown = (e) => { e.preventDefault(); applySlashWorkflow(wf); };
    menu.appendChild(btn);
  });
  const mgr = document.createElement('button');
  mgr.type = 'button';
  mgr.className = 'slash-item';
  mgr.innerHTML = '<span class="slash-item-l"><span class="slash-cmd">+ Manage / Create Custom Workflow…</span><span class="slash-desc">Add reusable team or personal slash templates</span></span>';
  mgr.onmousedown = (e) => { e.preventDefault(); hideSlashMenu(); openWorkflowModal(); };
  menu.appendChild(mgr);
}

$('#workflowsBtn').onclick = () => {
  const menu = $('#slashMenu');
  if (!menu.hidden) { hideSlashMenu(); return; }
  S.slashIndex = 0;
  renderSlashMenu('');
};

$('#promptInput').addEventListener('input', () => {
  const v = $('#promptInput').value;
  if (v.startsWith('/') && !v.includes('\n') && v.length <= 36) {
    S.slashIndex = 0;
    renderSlashMenu(v);
  } else {
    hideSlashMenu();
  }
});

$('#promptInput').addEventListener('keydown', (e) => {
  const menu = $('#slashMenu');
  if (menu.hidden) return;
  const items = filteredSlashWorkflows($('#promptInput').value);
  if (!items.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    S.slashIndex = (S.slashIndex + 1) % items.length;
    renderSlashMenu($('#promptInput').value);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    S.slashIndex = (S.slashIndex - 1 + items.length) % items.length;
    renderSlashMenu($('#promptInput').value);
  } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    applySlashWorkflow(items[S.slashIndex] || items[0]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    hideSlashMenu();
  }
}, true);

// Screenshot / Image Paste (Ctrl+V) directly into Composer
$('#promptInput').addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
  if (!imgItem) return;
  const file = imgItem.getAsFile();
  if (!file) return;
  e.preventDefault();
  const reader = new FileReader();
  reader.onload = () => {
    const res = String(reader.result || '');
    const base64 = res.includes(',') ? res.split(',')[1] : res;
    if (!base64) return;
    S.attachedImages.push({
      id: 'img_' + Date.now().toString(36),
      name: `Screenshot ${S.attachedImages.length + 1}`,
      mimeType: file.type || 'image/png',
      data: base64,
    });
    renderPinned();
    toast('Screenshot attached — send to any vision-capable model');
  };
  reader.readAsDataURL(file);
});

// Manage Custom Workflows Modal
function renderWorkflowsManageList() {
  const list = $('#workflowsManageList');
  list.innerHTML = '';
  for (const wf of S.workflows) {
    const card = document.createElement('div');
    card.className = 'saved-card';
    card.innerHTML = `
      <div class="sc-row">
        <b>/${esc(wf.slug)} · ${esc(wf.title)}</b>
        ${wf.builtin ? '<span class="slash-badge">built-in</span>' : '<button class="btn tiny danger" data-del-wf>✕</button>'}
      </div>
      <small>${esc(wf.description || wf.prompt.slice(0, 120))}</small>`;
    const delBtn = card.querySelector('[data-del-wf]');
    if (delBtn) {
      delBtn.onclick = async () => {
        const r = await CW.deleteWorkflow(wf.id);
        S.workflows = r.workflows || [];
        renderWorkflowsManageList();
        toast(`Removed /${wf.slug}`);
      };
    }
    list.appendChild(card);
  }
}

function openWorkflowModal() {
  $('#wfSlugInput').value = '';
  $('#wfTitleInput').value = '';
  $('#wfPromptInput').value = '';
  renderWorkflowsManageList();
  $('#workflowModal').hidden = false;
  setTimeout(() => $('#wfSlugInput').focus(), 30);
}

$('#manageWorkflowsBtn').onclick = openWorkflowModal;
$('#closeWorkflowModalBtn').onclick = () => { $('#workflowModal').hidden = true; };
$('#saveWorkflowBtn').onclick = async () => {
  const slug = $('#wfSlugInput').value.trim();
  const title = $('#wfTitleInput').value.trim();
  const prompt = $('#wfPromptInput').value.trim();
  if (!slug || !prompt) { toast('Enter both a slash command and prompt template'); return; }
  const r = await CW.saveWorkflow({ slug, title: title || `/${slug}`, prompt });
  S.workflows = r.workflows || [];
  $('#wfSlugInput').value = '';
  $('#wfTitleInput').value = '';
  $('#wfPromptInput').value = '';
  renderWorkflowsManageList();
  toast(`Saved workflow /${r.workflow.slug}`);
};

// 6. Quick-Ask Clipboard Banner (triggered by Alt+Space or Tray)
function showQuickClipBar(text) {
  const clean = String(text || '').trim();
  if (!clean) {
    $('#promptInput').focus();
    toast('Quick-Ask ready (Alt+Space)');
    return;
  }
  S.quickClipText = clean;
  $('#qcbSnippet').textContent = clean.replace(/\s+/g, ' ').slice(0, 88) + (clean.length > 88 ? '…' : '');
  $('#quickClipBar').hidden = false;
  $('#promptInput').focus();
}
$('#qcbCloseBtn').onclick = () => { $('#quickClipBar').hidden = true; };
$$('[data-qcb]').forEach((b) => {
  b.onclick = () => {
    const act = b.dataset.qcb;
    const txt = S.quickClipText || '';
    $('#quickClipBar').hidden = true;
    if (!txt) return;
    if (act === 'paste') {
      const inp = $('#promptInput');
      inp.value = (inp.value ? inp.value + '\n\n' : '') + txt;
      inp.focus();
      return;
    }
    const prompts = {
      rewrite: `Rewrite the text below into clear, polite, professional business prose (keep original language):\n\n${txt}`,
      translate: `Translate the text below naturally between German and English (preserve formatting & tone):\n\n${txt}`,
      summarize: `Summarize the key points, decisions, and risks from the text below in crisp bullets:\n\n${txt}`,
      actions: `Extract all action items (owner, due date, priority) and output an \`\`\`action-items JSON block so mx-Cowork saves them to Project Tasks:\n\n${txt}`,
    };
    sendPrompt(prompts[act] || txt);
  };
});

// 7. Project Action Items / Tasks + .ics Calendar Invite Export
async function loadTasks() {
  try {
    const d = await CW.listTasks();
    S.tasks = d.tasks || [];
    const list = $('#tasksList');
    if (!list) return;
    list.innerHTML = S.tasks.length ? '' : '<div class="muted-note">No action items yet. Add one above or run <code>/meeting-notes</code>.</div>';
    for (const t of S.tasks) {
      const row = document.createElement('div');
      row.className = 'task-item' + (t.done ? ' done' : '');
      row.innerHTML = `
        <input type="checkbox" ${t.done ? 'checked' : ''} />
        <div class="task-main">
          <span class="task-title">${esc(t.title)}</span>
          <span class="task-meta">
            <span class="task-pri ${esc(t.priority || 'med')}">${esc(t.priority || 'med')}</span>
            ${t.owner ? `<span>@${esc(t.owner)}</span>` : ''}
            ${t.due ? `<span>Due ${esc(t.due)}</span>` : ''}
          </span>
        </div>
        <button type="button" class="icon-btn sm" data-ics title="Export Calendar Invite (.ics)"><svg><use href="#i-calendar"/></svg></button>
        <button type="button" class="icon-btn sm" data-del title="Delete task"><svg><use href="#i-x"/></svg></button>`;
      row.querySelector('input[type="checkbox"]').onchange = async () => {
        const r = await CW.toggleTask(t.id);
        S.tasks = r.tasks || [];
        loadTasks();
      };
      row.querySelector('[data-ics]').onclick = async () => {
        const r = await CW.exportIcs({
          title: t.title,
          description: [t.owner ? `Owner: ${t.owner}` : '', t.source ? `Source: ${t.source}` : ''].filter(Boolean).join('\n'),
          start: t.due ? `${t.due}T09:00:00` : null,
          durationMin: 30,
        });
        if (!r.canceled) toast(`Saved calendar invite → ${r.filePath}`);
      };
      row.querySelector('[data-del]').onclick = async () => {
        await CW.deleteTask(t.id);
        loadTasks();
      };
      list.appendChild(row);
    }
  } catch {}
}

$('#addTaskBtn').onclick = async () => {
  const title = $('#taskTitleInput').value.trim();
  if (!title) { toast('Enter a task title first'); return; }
  await CW.saveTask({
    title,
    owner: $('#taskOwnerInput').value.trim(),
    due: $('#taskDueInput').value,
    priority: 'med',
  });
  $('#taskTitleInput').value = '';
  $('#taskOwnerInput').value = '';
  $('#taskDueInput').value = '';
  loadTasks();
  toast('Task added');
};
$('#taskTitleInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#addTaskBtn').click(); }
});

// 8. Private Local Document Knowledge Base (Offline Semantic BM25 Search)
async function loadKbStats() {
  try {
    const st = await CW.kbStats();
    const el = $('#kbStatus');
    if (!el) return;
    el.textContent = st.indexed
      ? `Indexed ${st.fileCount} docs (${st.chunkCount} passages) · updated ${new Date(st.builtAt).toLocaleTimeString()}`
      : 'Not indexed yet — click "Index Docs" to search local PDFs, DOCX, XLSX & Markdown offline.';
  } catch {}
}

$('#kbIndexBtn').onclick = async () => {
  const btn = $('#kbIndexBtn');
  btn.disabled = true;
  btn.textContent = 'Indexing…';
  try {
    const r = await CW.indexKb();
    toast(`Indexed ${r.fileCount} local documents (${r.chunkCount} passages)`);
    loadKbStats();
  } catch (e) { toast(e.message, 4000); }
  finally { btn.disabled = false; btn.textContent = 'Index Docs'; }
};

async function runKbSearch() {
  const q = $('#kbSearchInput').value.trim();
  if (!q) return;
  const out = $('#kbResults');
  out.innerHTML = '<div class="muted-note">Searching local document knowledge base…</div>';
  try {
    const d = await CW.queryKb({ query: q, topK: 6 });
    loadKbStats();
    out.innerHTML = '';
    if (!d.hits?.length) {
      out.innerHTML = '<div class="muted-note">No matching passages found in indexed project docs.</div>';
      return;
    }
    for (const h of d.hits) {
      const card = document.createElement('div');
      card.className = 'saved-card';
      card.innerHTML = `
        <div class="sc-row"><b>${esc(h.path)}</b><span class="slash-badge">§${h.section} · ${h.score}</span></div>
        <small style="white-space:pre-wrap;color:var(--text-2)">${esc(h.snippet.slice(0, 220))}…</small>`;
      card.onclick = () => { openPanel('files'); openFileInEditor(h.path); };
      out.appendChild(card);
    }
    const askBtn = document.createElement('button');
    askBtn.className = 'btn tiny primary';
    askBtn.textContent = 'Ask Copilot Using These Passages';
    askBtn.onclick = () => {
      const ctx = d.hits.slice(0, 4).map((h, i) => `[${i + 1}] ${h.path} (section ${h.section}):\n${h.snippet}`).join('\n\n');
      sendPrompt(`Answer "${q}" accurately using ONLY the cited local document passages below:\n\n${ctx}`);
    };
    out.appendChild(askBtn);
  } catch (e) {
    out.innerHTML = `<div class="muted-note">KB search failed: ${esc(e.message)}</div>`;
  }
}
$('#kbSearchBtn').onclick = runKbSearch;
$('#kbSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') runKbSearch(); });

// 9. Local Scheduled Automations & Folder Watchers
async function loadAutomations() {
  try {
    const d = await CW.listAutomations();
    S.automations = d.automations || [];
    const list = $('#automationsList');
    if (!list) return;
    list.innerHTML = S.automations.length
      ? ''
      : '<div class="muted-note">No automations yet. Click <b>+ Rule</b> to watch a folder or schedule recurring tasks.</div>';
    for (const a of S.automations) {
      const card = document.createElement('div');
      card.className = 'saved-card';
      const trig = a.triggerType === 'folder_watch'
        ? `Watch: ${a.watchFolder || '/'} ${a.filePattern ? `(*${a.filePattern}*)` : ''}`
        : `Every ${a.intervalMinutes} min`;
      card.innerHTML = `
        <div class="sc-row">
          <b>${esc(a.name)}</b>
          <div class="row-gap">
            <button class="btn tiny" data-arun title="Run right now">Run</button>
            <button class="btn tiny ${a.enabled ? 'primary' : ''}" data-atog>${a.enabled ? 'On' : 'Off'}</button>
            <button class="btn tiny danger" data-adel>✕</button>
          </div>
        </div>
        <small>${esc(trig)} · ${esc(a.mode || 'fast')}${a.lastRunAt ? ` · last ${new Date(a.lastRunAt).toLocaleTimeString()} (${esc(a.lastStatus)})` : ''}</small>`;
      card.querySelector('[data-arun]').onclick = async (e) => {
        const b = e.currentTarget; b.disabled = true; b.textContent = 'Running…';
        try {
          await CW.runAutomationNow(a.id);
          loadAutomations(); loadBriefs();
        } catch (err) { toast(err.message, 4000); }
        finally { b.disabled = false; b.textContent = 'Run'; }
      };
      card.querySelector('[data-atog]').onclick = async () => { await CW.toggleAutomation(a.id); loadAutomations(); };
      card.querySelector('[data-adel]').onclick = async () => { await CW.deleteAutomation(a.id); loadAutomations(); };
      list.appendChild(card);
    }
  } catch {}
}

$('#openAutoModalBtn').onclick = () => {
  $('#autoNameInput').value = '';
  $('#autoFolderInput').value = '';
  $('#autoPatternInput').value = '.pdf';
  $('#autoIntervalInput').value = '60';
  $('#autoPromptInput').value = '';
  $('#autoTriggerSelect').value = 'folder_watch';
  $('#autoFolderRow').hidden = false;
  $('#autoIntervalRow').hidden = true;
  $('#automationModal').hidden = false;
};
$('#closeAutoModalBtn').onclick = () => { $('#automationModal').hidden = true; };
$('#cancelAutoBtn').onclick = () => { $('#automationModal').hidden = true; };
$('#autoTriggerSelect').onchange = () => {
  const isWatch = $('#autoTriggerSelect').value === 'folder_watch';
  $('#autoFolderRow').hidden = !isWatch;
  $('#autoIntervalRow').hidden = isWatch;
};
$('#saveAutoBtn').onclick = async () => {
  const name = $('#autoNameInput').value.trim();
  const prompt = $('#autoPromptInput').value.trim();
  if (!prompt) { toast('Enter an automation prompt first'); return; }
  try {
    await CW.saveAutomation({
      name: name || 'Local Automation',
      triggerType: $('#autoTriggerSelect').value,
      watchFolder: $('#autoFolderInput').value.trim(),
      filePattern: $('#autoPatternInput').value.trim(),
      intervalMinutes: Number($('#autoIntervalInput').value) || 60,
      mode: $('#autoModeSelect').value || 'fast',
      prompt,
    });
    $('#automationModal').hidden = true;
    loadAutomations();
    toast('Automation saved & active');
  } catch (e) { toast(e.message, 4000); }
};

// 10. Sidebar Drag-and-Drop Drop Zones (unassign chat to General Chats, or drop OS folder to create Project!)
const chatListDrop = $('#chatList');
chatListDrop.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('application/x-mxcw-chat')) {
    e.preventDefault();
    chatListDrop.classList.add('drag-over');
  }
});
chatListDrop.addEventListener('dragleave', (e) => {
  if (!chatListDrop.contains(e.relatedTarget)) chatListDrop.classList.remove('drag-over');
});
chatListDrop.addEventListener('drop', async (e) => {
  const chatId = e.dataTransfer?.getData('application/x-mxcw-chat');
  if (!chatId) return;
  e.preventDefault();
  e.stopPropagation();
  chatListDrop.classList.remove('drag-over');
  const r = await CW.moveChatToProject({ chatId, projectId: '' });
  S.chats = r.chats || S.chats;
  if (S.chat?.id === chatId) S.chat.projectId = '';
  renderSidebarTree();
  toast('Moved chat to General Chats');
});

const projZoneDrop = $('#sbProjectsZone');
projZoneDrop.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    e.stopPropagation();
    projZoneDrop.classList.add('drag-over');
  }
});
projZoneDrop.addEventListener('dragleave', (e) => {
  if (!projZoneDrop.contains(e.relatedTarget)) projZoneDrop.classList.remove('drag-over');
});
projZoneDrop.addEventListener('drop', async (e) => {
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  e.stopPropagation();
  projZoneDrop.classList.remove('drag-over');
  try {
    const r = await CW.createProjectFromDropped(files[0]);
    if (r?.ok) {
      S.projects = r.projects || S.projects;
      S.activeProject = r.activeProject;
      S.settings = r.settings;
      S.expandedProjects.add(r.project.id);
      renderSidebarTree();
      renderWorkspaceUI();
      renderAutoAcceptPill();
      loadFiles('');
      loadOfficeQuickStrip();
      toast(`Created project "${r.project.name}" from dropped folder`);
      if (r.project.autoMapGraph) triggerBackgroundGraphMap(r.project);
    }
  } catch (err) { toast(err.message, 4000); }
});

boot().catch((e) => toast(`Startup error: ${e.message}`, 5000));

/* ============================================================================
 * Integrated Live Browser Pane + AI Browser Tools Bridge (v3.0.1)
 * ============================================================================ */
(() => {
  const wv = document.getElementById('browserWebview');
  const emptyEl = document.getElementById('browserEmpty');
  const urlForm = document.getElementById('browserUrlForm');
  const urlInput = document.getElementById('browserUrlInput');
  const backBtn = document.getElementById('browserBackBtn');
  const fwdBtn = document.getElementById('browserFwdBtn');
  const reloadBtn = document.getElementById('browserReloadBtn');
  const shotBtn = document.getElementById('browserShotBtn');
  const devtoolsBtn = document.getElementById('browserDevtoolsBtn');
  const openExtBtn = document.getElementById('browserOpenExtBtn');
  const statusEl = document.getElementById('browserStatusText');
  const consoleBadge = document.getElementById('browserConsoleCount');

  if (!wv) return;

  const browserState = {
    url: '',
    title: '',
    loading: false,
    consoleErrors: [],
    ready: false,
  };

  function normalizeUrl(raw) {
    let u = String(raw || '').trim();
    if (!u) return '';
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(u)) {
      if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(u)) {
        u = 'http://' + u;
      } else {
        u = 'https://' + u;
      }
    }
    return u;
  }

  function updateConsoleBadge() {
    if (!consoleBadge) return;
    const n = browserState.consoleErrors.length;
    consoleBadge.hidden = n === 0;
    consoleBadge.textContent = `${n} error${n === 1 ? '' : 's'}`;
  }

  function setStatus(txt) {
    if (statusEl) statusEl.textContent = txt;
  }

  function ensureWebviewVisible() {
    if (emptyEl) emptyEl.hidden = true;
    wv.hidden = false;
  }

  function navigateTo(rawUrl) {
    const u = normalizeUrl(rawUrl);
    if (!u) return Promise.resolve({ ok: false, error: 'Empty URL' });
    openPanel('browser', false);
    ensureWebviewVisible();
    if (urlInput) urlInput.value = u;
    browserState.url = u;
    browserState.consoleErrors = [];
    updateConsoleBadge();
    setStatus(`Loading ${u}…`);

    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wv.removeEventListener('did-finish-load', onFinish);
        wv.removeEventListener('did-fail-load', onFail);
        resolve(res);
      };
      const onFinish = () => {
        browserState.ready = true;
        browserState.loading = false;
        try { browserState.url = wv.getURL() || u; } catch {}
        try { browserState.title = wv.getTitle() || ''; } catch {}
        if (urlInput) urlInput.value = browserState.url;
        setStatus(browserState.title ? `${browserState.title} · ${browserState.url}` : browserState.url);
        done({ ok: true, url: browserState.url, title: browserState.title });
      };
      const onFail = (e) => {
        if (e.errorCode === -3) return; // ERR_ABORTED on redirect
        browserState.loading = false;
        setStatus(`Failed (${e.errorCode}): ${e.errorDescription || u}`);
        done({ ok: false, url: u, error: `${e.errorDescription || 'Load failed'} (${e.errorCode})` });
      };
      const timer = setTimeout(() => {
        try { browserState.url = wv.getURL() || u; } catch {}
        try { browserState.title = wv.getTitle() || ''; } catch {}
        setStatus(browserState.url);
        done({ ok: true, url: browserState.url, title: browserState.title, note: 'Loaded (timeout reached)' });
      }, 12000);

      wv.addEventListener('did-finish-load', onFinish);
      wv.addEventListener('did-fail-load', onFail);
      try {
        if (wv.getAttribute('src')) {
          wv.loadURL(u);
        } else {
          wv.setAttribute('src', u);
        }
      } catch {
        wv.setAttribute('src', u);
      }
    });
  }

  wv.addEventListener('did-start-loading', () => {
    browserState.loading = true;
    setStatus('Loading…');
  });
  wv.addEventListener('did-stop-loading', () => {
    browserState.loading = false;
    browserState.ready = true;
    try { browserState.url = wv.getURL() || browserState.url; } catch {}
    try { browserState.title = wv.getTitle() || browserState.title; } catch {}
    if (urlInput && browserState.url) urlInput.value = browserState.url;
    setStatus(browserState.title ? `${browserState.title} · ${browserState.url}` : (browserState.url || 'Ready'));
  });
  wv.addEventListener('did-navigate', (e) => {
    if (e.url) {
      browserState.url = e.url;
      if (urlInput) urlInput.value = e.url;
    }
  });
  wv.addEventListener('did-navigate-in-page', (e) => {
    if (e.url) {
      browserState.url = e.url;
      if (urlInput) urlInput.value = e.url;
    }
  });
  wv.addEventListener('page-title-updated', (e) => {
    if (e.title) {
      browserState.title = e.title;
      setStatus(`${e.title} · ${browserState.url}`);
    }
  });
  wv.addEventListener('console-message', (e) => {
    if (e.level >= 2) {
      browserState.consoleErrors.push({
        level: e.level === 3 ? 'error' : 'warn',
        message: String(e.message || '').slice(0, 400),
        line: e.line,
      });
      if (browserState.consoleErrors.length > 30) browserState.consoleErrors.shift();
      updateConsoleBadge();
    }
  });

  if (urlForm) {
    urlForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (urlInput?.value) navigateTo(urlInput.value);
    });
  }
  if (backBtn) backBtn.addEventListener('click', () => { try { if (wv.canGoBack()) wv.goBack(); } catch {} });
  if (fwdBtn) fwdBtn.addEventListener('click', () => { try { if (wv.canGoForward()) wv.goForward(); } catch {} });
  if (reloadBtn) reloadBtn.addEventListener('click', () => { try { wv.reload(); } catch {} });
  if (devtoolsBtn) {
    devtoolsBtn.addEventListener('click', () => {
      try {
        if (wv.isDevToolsOpened()) wv.closeDevTools();
        else wv.openDevTools();
      } catch {}
    });
  }
  if (openExtBtn) {
    openExtBtn.addEventListener('click', () => {
      const u = browserState.url || urlInput?.value;
      if (u && window.cowork?.openExternal) window.cowork.openExternal(normalizeUrl(u));
    });
  }

  async function captureBrowserScreenshot(filename) {
    if (wv.hidden || !browserState.url) return { ok: false, error: 'No page loaded in integrated browser' };
    try {
      const img = await wv.capturePage();
      const dataUrl = img.toDataURL();
      const saved = await window.cowork.saveBrowserScreenshot(dataUrl, filename || `browser-${Date.now()}.png`);
      return { ...saved, url: browserState.url, title: browserState.title };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  if (shotBtn) {
    shotBtn.addEventListener('click', async () => {
      const r = await captureBrowserScreenshot();
      if (r.ok) toast(`Screenshot saved: ${r.relPath || r.path}`);
      else toast(`Screenshot failed: ${r.error || 'unknown error'}`);
    });
  }

  async function runBrowserCommand(cmd, args = {}) {
    if (cmd === 'open') {
      return await navigateTo(args.url);
    }
    if (wv.hidden || !browserState.url) {
      return { ok: false, error: 'Integrated browser has no page open yet. Call browser_open(url) first.' };
    }
    if (cmd === 'navigate') {
      const act = String(args.action || 'reload').toLowerCase();
      if (act === 'back' && wv.canGoBack()) wv.goBack();
      else if (act === 'forward' && wv.canGoForward()) wv.goForward();
      else if (act === 'reload') wv.reload();
      else if (act === 'scroll_down') await wv.executeJavaScript('window.scrollBy(0, Math.round(window.innerHeight * 0.8)); true;');
      else if (act === 'scroll_up') await wv.executeJavaScript('window.scrollBy(0, -Math.round(window.innerHeight * 0.8)); true;');
      await new Promise((r) => setTimeout(r, 350));
      return { ok: true, action: act, url: wv.getURL(), title: wv.getTitle() };
    }
    if (cmd === 'screenshot') {
      return await captureBrowserScreenshot(args.filename);
    }
    if (cmd === 'read') {
      const mode = String(args.mode || 'summary');
      const data = await wv.executeJavaScript(`(() => {
        const text = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 6000);
        const els = [];
        const nodes = document.querySelectorAll('a[href], button, input, select, textarea, [role="button"]');
        for (let i = 0; i < nodes.length && els.length < 40; i++) {
          const el = nodes[i];
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          const tag = el.tagName.toLowerCase();
          const id = el.id ? '#' + el.id : '';
          const name = el.getAttribute('name') ? '[name="' + el.getAttribute('name') + '"]' : '';
          const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80);
          els.push({
            tag,
            selector: id || (name ? tag + name : tag),
            type: el.getAttribute('type') || undefined,
            label,
            href: tag === 'a' ? el.getAttribute('href') : undefined,
          });
        }
        return { url: location.href, title: document.title, text, interactive: els };
      })()`);
      return {
        ok: true,
        mode,
        ...data,
        consoleErrors: browserState.consoleErrors.slice(-15),
      };
    }
    if (cmd === 'click') {
      const sel = JSON.stringify(String(args.selector || ''));
      const txt = JSON.stringify(String(args.text || '').toLowerCase());
      const r = await wv.executeJavaScript(`(() => {
        let el = null;
        const sel = ${sel};
        const txt = ${txt};
        if (sel) { try { el = document.querySelector(sel); } catch {} }
        if (!el && txt) {
          const candidates = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')];
          el = candidates.find(n => ((n.innerText || n.value || n.getAttribute('aria-label') || '').toLowerCase().includes(txt)));
        }
        if (!el) return { ok: false, error: 'Element not found' };
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.click();
        return { ok: true, clicked: (el.innerText || el.value || el.tagName).trim().slice(0, 80) };
      })()`);
      await new Promise((res) => setTimeout(res, 400));
      return { ...r, url: wv.getURL(), title: wv.getTitle() };
    }
    if (cmd === 'type') {
      const sel = JSON.stringify(String(args.selector || ''));
      const val = JSON.stringify(String(args.text ?? ''));
      const pressEnter = Boolean(args.press_enter);
      const r = await wv.executeJavaScript(`(() => {
        const el = document.querySelector(${sel});
        if (!el) return { ok: false, error: 'Input not found for selector: ' + ${sel} };
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${val});
        else el.value = ${val};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (${pressEnter}) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          if (el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
        }
        return { ok: true, value: String(el.value).slice(0, 120) };
      })()`);
      await new Promise((res) => setTimeout(res, 300));
      return { ...r, url: wv.getURL(), title: wv.getTitle() };
    }
    if (cmd === 'eval') {
      const script = String(args.script || '');
      const result = await wv.executeJavaScript(`(async () => { return (${script}); })()`);
      return { ok: true, result, url: wv.getURL(), title: wv.getTitle() };
    }
    return { ok: false, error: `Unknown browser command: ${cmd}` };
  }

  if (window.cowork?.onBrowserCmd) {
    window.cowork.onBrowserCmd(async ({ reqId, cmd, args }) => {
      try {
        const res = await runBrowserCommand(cmd, args);
        window.cowork.sendBrowserRes({ reqId, ...res });
      } catch (e) {
        window.cowork.sendBrowserRes({ reqId, ok: false, error: e.message || String(e) });
      }
    });
  }
})();


// ============ End-to-End Encrypted Company Context Vault (SQL + Graph) ============
function buildVaultGraphSvg(nodes = [], edges = []) {
  const W = 680;
  const H = 280;
  if (!nodes.length) {
    return `<svg class="vault-graph-svg" viewBox="0 0 ${W} ${H}"><text x="50%" y="50%" text-anchor="middle" fill="var(--muted)" font-size="12">No graph nodes yet — upload a PDF or save a persistent memory to populate the SQL Knowledge Graph.</text></svg>`;
  }
  const typeColors = { domain: '#c96442', document: '#2563eb', memory: '#16a34a', topic: '#7c3aed', entity: '#d97706' };
  const byType = { domain: [], document: [], memory: [], topic: [], entity: [] };
  for (const n of nodes.slice(0, 60)) {
    const k = byType[n.node_type] ? n.node_type : 'entity';
    byType[k].push(n);
  }
  const pos = new Map();
  const cx = W / 2;
  const cy = H / 2;
  const placeRing = (arr, rx, ry, startAngle = 0) => {
    arr.forEach((n, i) => {
      const a = startAngle + (2 * Math.PI * i) / Math.max(1, arr.length);
      pos.set(n.id, { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a), node: n });
    });
  };
  placeRing(byType.domain, byType.domain.length > 1 ? 58 : 0, byType.domain.length > 1 ? 26 : 0, 0);
  placeRing([...byType.document, ...byType.memory], 175, 82, 0.3);
  placeRing([...byType.topic, ...byType.entity], 275, 118, 0.7);

  let edgeSvg = '';
  for (const e of edges.slice(0, 140)) {
    const s = pos.get(e.source_id);
    const t = pos.get(e.target_id);
    if (!s || !t) continue;
    edgeSvg += `<line x1="${s.x.toFixed(1)}" y1="${s.y.toFixed(1)}" x2="${t.x.toFixed(1)}" y2="${t.y.toFixed(1)}" stroke="var(--border-strong)" stroke-width="1.3" stroke-opacity="0.75"/>`;
  }
  let nodeSvg = '';
  for (const { x, y, node } of pos.values()) {
    const col = typeColors[node.node_type] || '#64748b';
    const r = node.node_type === 'domain' ? 11 : (node.node_type === 'topic' ? 6.5 : 8.5);
    const lbl = String(node.label || node.id).slice(0, 22);
    nodeSvg += `<g>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${col}" stroke="var(--bg-elev)" stroke-width="2"><title>${esc(node.node_type + ': ' + node.label)}</title></circle>
      <text x="${x.toFixed(1)}" y="${(y + r + 11).toFixed(1)}" text-anchor="middle" fill="var(--text-2)" font-size="9.5" font-weight="600">${esc(lbl)}</text>
    </g>`;
  }
  return `<svg class="vault-graph-svg" viewBox="0 0 ${W} ${H}">${edgeSvg}${nodeSvg}</svg>`;
}

function openVaultMainView() {
  const v = $("#vaultMainView");
  if (!v) return;
  S.vaultMainOpen = true;
  v.hidden = false;
  if ($("#scrollArea")) $("#scrollArea").hidden = true;
  const cw = document.querySelector(".composer-wrap");
  if (cw) cw.hidden = true;
  $("#openVaultMainBtn")?.classList.add("active");
  renderVaultPanel(v);
}

function closeVaultMainView() {
  if (!S.vaultMainOpen) return;
  S.vaultMainOpen = false;
  const v = $("#vaultMainView");
  if (v) v.hidden = true;
  if ($("#scrollArea")) $("#scrollArea").hidden = false;
  const cw = document.querySelector(".composer-wrap");
  if (cw) cw.hidden = false;
  $("#openVaultMainBtn")?.classList.remove("active");
}

$("#openVaultMainBtn")?.addEventListener("click", () => {
  if (S.vaultMainOpen) closeVaultMainView();
  else openVaultMainView();
});

async function renderVaultPanel(targetEl = null) {
  const root = targetEl || $("#vaultMainView") || $("#vaultPanelRoot");
  if (!root) return;
  const st = S.vaultUi || (S.vaultUi = { subtab: "overview", domain: "", docPreview: null, showConfig: false });
  root.innerHTML = "<div class=\"vault-main-inner\"><div class=\"muted-note\">Connecting to Encrypted Context Vault…</div></div>";

  try {
    const cfg = await CW.vaultGetConfig();
    if (!st.domain) st.domain = cfg.defaultDomain || "grimm.durag.com";

    let ov = null;
    let connErr = "";
    try {
      ov = await CW.vaultOverview(st.domain);
    } catch (e) {
      connErr = e.message;
    }

    const ks = ov?.keyStatus || (cfg.hasKey ? "configured" : "unset");
    const keyPillText = ks === "verified" ? "🔒 E2EE Verified (AES-256-GCM)" : ks === "mismatch" ? "⚠ Key Mismatch" : "🔓 Setup Vault Key";
    const stats = ov?.stats || { domains: 0, documents: 0, memories: 0, graphNodes: 0, graphEdges: 0 };
    const domainsList = ov?.domains || [];
    const showCfg = st.showConfig || !cfg.hasKey || Boolean(connErr) || ks === "mismatch";

    let mems = [];
    let docs = [];
    let graph = { nodes: [], edges: [] };
    if (!connErr) {
      const [mRes, dRes, gRes] = await Promise.all([
        CW.vaultListMemories({ domain: st.domain }).catch(() => ({ memories: [] })),
        CW.vaultListDocs(st.domain).catch(() => ({ documents: [] })),
        CW.vaultGraph(st.domain).catch(() => ({ nodes: [], edges: [] })),
      ]);
      mems = mRes.memories || [];
      docs = dRes.documents || [];
      graph = gRes || { nodes: [], edges: [] };
    }

    const domainOpts = [...new Set([st.domain, ...domainsList.map((d) => d.domain)].filter(Boolean))]
      .map((d) => `<option value="${esc(d)}" ${d === st.domain ? "selected" : ""}>${esc(d)}</option>`)
      .join("");

    root.innerHTML = `
      <div class="vault-main-inner">
        <div class="vault-main-topbar">
          <div class="vault-main-title">
            <button type="button" class="btn tiny" id="vBackToChatBtn">← Back to Chat</button>
            <h1>Company Context Vault</h1>
            <span class="proj-mini-pill accent">${esc(keyPillText)}</span>
            <span class="proj-mini-pill">${esc(cfg.mode.toUpperCase())} · ${esc(cfg.baseUrl.replace(/^https?:\/\//, ""))}</span>
          </div>
          <div class="vault-main-controls">
            <select id="vTopDomainSel" title="Switch active company domain">${domainOpts}</select>
            <button type="button" class="btn tiny" id="vToggleCfgBtn">${showCfg ? "Hide Connection & Key" : "Connection & Key ▾"}</button>
            <button type="button" class="btn tiny primary" id="vQuickUploadBtn">🔒 Upload PDF / Doc</button>
            <button type="button" class="btn tiny" id="vRefreshBtn">Refresh</button>
          </div>
        </div>

        <div class="vault-cfg-card" id="vCfgDrawer" ${showCfg ? "" : "hidden"}>
          <div class="field-row">
            <label class="field">
              <span>Vault Endpoint (Local / LAN IP / Internet)</span>
              <select id="vModeSel">
                <option value="internet" ${cfg.mode === "internet" ? "selected" : ""}>Internet — your mx-GPT server (Providers)</option>
                <option value="lan" ${cfg.mode === "lan" ? "selected" : ""}>LAN IP — http://192.168.1.100:8088 (LAN direct)</option>
                <option value="local" ${cfg.mode === "local" ? "selected" : ""}>Local — http://127.0.0.1:8088</option>
                <option value="custom" ${cfg.mode === "custom" ? "selected" : ""}>Custom IP / Domain…</option>
              </select>
            </label>
            <label class="field" id="vCustomWrap" ${cfg.mode === "custom" ? "" : "hidden"}>
              <span>Custom Endpoint URL</span>
              <input type="url" id="vCustomUrl" value="${esc(cfg.customUrl || "")}" placeholder="http://192.168.1.100:8088" />
            </label>
            <label class="field" style="flex:1.4">
              <span>E2EE Vault Key <small style="font-weight:400;color:var(--muted)">(never sent to server)</small></span>
              <input type="password" id="vKeyIn" placeholder="${cfg.hasKey ? "•••••••• (saved — enter new key to change)" : "Enter passphrase or click Generate Key"}" />
            </label>
            <div style="display:flex;gap:6px;align-items:flex-end">
              <button type="button" class="btn tiny" id="vGenKeyBtn">Generate Key</button>
              <button type="button" class="btn tiny primary" id="vSaveCfgBtn">Save &amp; Connect</button>
            </div>
          </div>
          <label style="display:flex;align-items:center;gap:7px;font-size:12px;color:var(--text-2);cursor:pointer">
            <input type="checkbox" id="vInjectChk" ${cfg.injectContext ? "checked" : ""} />
            <span>Automatically inject decrypted Persistent Memories &amp; Vault PDF index into Copilot context</span>
          </label>
          ${connErr ? `<div class="muted-note" style="color:var(--red,#b91c1c)">Connection error: ${esc(connErr)}</div>` : ""}
        </div>

        <div class="vault-kpi-strip">
          <div class="vault-kpi"><span>Domains</span><b>${stats.domains}</b><small>SQLite WAL</small></div>
          <div class="vault-kpi"><span>PDFs &amp; Docs</span><b>${docs.length}</b><small>${esc(st.domain)} · E2EE</small></div>
          <div class="vault-kpi"><span>Memories</span><b>${mems.length}</b><small>Persistent AES-256-GCM</small></div>
          <div class="vault-kpi"><span>Graph Nodes</span><b>${(graph.nodes || []).length}</b><small>${(graph.edges || []).length} SQL edges</small></div>
          <div class="vault-kpi"><span>Copilot Sync</span><b>${cfg.injectContext && cfg.hasKey ? "Active" : "Paused"}</b><small>Auto context injection</small></div>
        </div>

        <div class="vault-workspace-grid">
          <div class="vault-col">
            <div class="vault-subtabs" id="vSubTabs">
              <button type="button" data-vtab="overview" class="${st.subtab === "overview" ? "on" : ""}">Overview</button>
              <button type="button" data-vtab="memories" class="${st.subtab === "memories" ? "on" : ""}">Persistent Memory (${mems.length})</button>
              <button type="button" data-vtab="docs" class="${st.subtab === "docs" ? "on" : ""}">PDFs &amp; Docs (${docs.length})</button>
              <button type="button" data-vtab="domains" class="${st.subtab === "domains" ? "on" : ""}">Domains (${domainsList.length})</button>
            </div>
            <div id="vSubBody"></div>
          </div>

          <div class="vault-col">
            <div class="vault-card">
              <div class="vault-card-head">
                <h3>SQL Knowledge Graph · ${esc(st.domain)}</h3>
                <span class="proj-mini-pill">${(graph.nodes || []).length} nodes · ${(graph.edges || []).length} edges</span>
              </div>
              <div style="display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted)">
                <span><b style="color:#c96442">●</b> Domain</span>
                <span><b style="color:#2563eb">●</b> PDF / Doc</span>
                <span><b style="color:#16a34a">●</b> Memory</span>
                <span><b style="color:#7c3aed">●</b> Topic</span>
              </div>
              ${buildVaultGraphSvg(graph.nodes || [], graph.edges || [])}
            </div>

            <div class="vault-card" id="vInspectorCard">
              <div class="vault-card-head">
                <h3>${st.docPreview ? `Decrypted Preview: ${esc(st.docPreview.title)}` : "Decrypted Inspector"}</h3>
                ${st.docPreview ? "<button type=\"button\" class=\"btn tiny\" id=\"vdClosePrev\">Clear</button>" : ""}
              </div>
              ${st.docPreview
                ? `<pre class="vault-doc-preview">${esc(st.docPreview.text.slice(0, 14000))}</pre>`
                : "<div class=\"muted-note\">Click <b>Decrypt &amp; Read</b> on any encrypted PDF or document to inspect its locally decrypted contents here.</div>"}
            </div>
          </div>
        </div>
      </div>`;

    $("#vBackToChatBtn", root).onclick = () => closeVaultMainView();
    $("#vRefreshBtn", root).onclick = () => renderVaultPanel(root);
    $("#vToggleCfgBtn", root).onclick = () => { st.showConfig = !showCfg; renderVaultPanel(root); };
    $("#vTopDomainSel", root).onchange = (e) => { st.domain = e.target.value; st.docPreview = null; renderVaultPanel(root); };
    $("#vModeSel", root).onchange = (e) => { $("#vCustomWrap", root).hidden = e.target.value !== "custom"; };
    $("#vGenKeyBtn", root).onclick = async () => {
      const r = await CW.vaultGenerateKey();
      const inp = $("#vKeyIn", root);
      inp.type = "text";
      inp.value = r.key;
      navigator.clipboard?.writeText(r.key);
      toast("Generated 256-bit E2EE Vault Key (copied to clipboard — click Save & Connect!)");
    };
    $("#vSaveCfgBtn", root).onclick = async () => {
      try {
        const keyVal = $("#vKeyIn", root).value.trim();
        await CW.vaultSaveConfig({
          mode: $("#vModeSel", root).value,
          customUrl: $("#vCustomUrl", root).value.trim(),
          defaultDomain: st.domain,
          vaultKey: keyVal || "__KEEP__",
          injectContext: $("#vInjectChk", root).checked,
        });
        st.showConfig = false;
        toast("Vault connected & E2EE key verified");
        renderVaultPanel(root);
      } catch (e) { toast(e.message, 4000); }
    };
    $("#vQuickUploadBtn", root).onclick = async () => {
      try {
        const r = await CW.vaultUploadDocDialog({ domain: st.domain, tags: [] });
        if (!r.canceled && r.uploaded?.length) {
          toast(`Encrypted & uploaded ${r.uploaded.length} document(s)!`);
          renderVaultPanel(root);
        }
      } catch (e) { toast(e.message, 4000); }
    };
    $("#vdClosePrev", root)?.addEventListener("click", () => { st.docPreview = null; renderVaultPanel(root); });
    $$("#vSubTabs button", root).forEach((b) => {
      b.onclick = () => { st.subtab = b.dataset.vtab; renderVaultPanel(root); };
    });

    const sub = $("#vSubBody", root);
    if (connErr) {
      sub.innerHTML = "<div class=\"vault-card\"><div class=\"muted-note\">Configure your Vault endpoint &amp; E2EE key above to access encrypted company context.</div></div>";
      return;
    }

    const bindDocButtons = (el) => {
      $$("[data-read-doc]", el).forEach((b) => {
        b.onclick = async () => {
          try {
            const r = await CW.vaultReadDoc(b.dataset.readDoc);
            st.docPreview = { title: r.document?.title || "Document", text: r.text || "(empty)" };
            renderVaultPanel(root);
          } catch (e) { toast(e.message, 4000); }
        };
      });
      $$("[data-del-doc]", el).forEach((b) => {
        b.onclick = async () => { await CW.vaultDeleteDoc(b.dataset.delDoc); toast("Document deleted"); renderVaultPanel(root); };
      });
    };
    const bindMemButtons = (el) => {
      $$("[data-del-mem]", el).forEach((b) => {
        b.onclick = async () => { await CW.vaultDeleteMemory(b.dataset.delMem); toast("Memory deleted"); renderVaultPanel(root); };
      });
    };

    if (st.subtab === "overview") {
      sub.innerHTML = `
        <div class="vault-card" style="margin-bottom:12px">
          <div class="vault-card-head"><h3>Quick Capture Encrypted Memory</h3><span class="proj-mini-pill accent">${esc(st.domain)}</span></div>
          <div class="field-row">
            <input id="vqTitle" placeholder="Memory title (e.g. Service SLA, Pricing Rule, Key Contact)" style="flex:1;padding:7px 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg);font-size:12.5px" />
            <input id="vqTags" placeholder="tags (comma)" style="width:150px;padding:7px 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg);font-size:12px" />
          </div>
          <div style="display:flex;gap:8px;align-items:flex-end">
            <textarea id="vqBody" rows="2" placeholder="Write persistent company/personal knowledge (encrypted with AES-256-GCM before upload)…" style="flex:1;padding:7px 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg);font-size:12.5px;resize:vertical"></textarea>
            <button type="button" class="btn tiny primary" id="vqSaveBtn">+ Save Memory</button>
          </div>
        </div>

        <div class="vault-overview-split">
          <div class="vault-card">
            <div class="vault-card-head"><h3>Recent Persistent Memories</h3><button type="button" class="btn tiny" id="vGoMemsBtn">All (${mems.length})</button></div>
            <div class="vault-list" style="max-height:260px">
              ${mems.slice(0, 6).map((m) => `
                <div class="vault-item">
                  <div class="vault-item-top">
                    <b>${esc(m.title)}</b>
                    <span class="proj-mini-pill accent">${esc(m.category)}</span>
                  </div>
                  <div class="vault-item-body">${esc(String(m.content || "").slice(0, 160))}</div>
                </div>`).join("") || "<div class=\"muted-note\">No persistent memories yet.</div>"}
            </div>
          </div>

          <div class="vault-card">
            <div class="vault-card-head"><h3>Recent Encrypted PDFs &amp; Docs</h3><button type="button" class="btn tiny" id="vGoDocsBtn">All (${docs.length})</button></div>
            <div class="vault-list" style="max-height:260px">
              ${docs.slice(0, 6).map((d) => `
                <div class="vault-item">
                  <div class="vault-item-top">
                    <b>${esc(d.title)}</b>
                    <button type="button" class="btn tiny" data-read-doc="${esc(d.id)}">Decrypt &amp; Read</button>
                  </div>
                  <small class="muted-note">${esc(d.filename || d.mime_type)} · ${Math.max(1, Math.round((d.size_bytes || 0) / 1024))} KB</small>
                </div>`).join("") || "<div class=\"muted-note\">No PDFs/documents uploaded yet. Click Upload PDF / Doc above.</div>"}
            </div>
          </div>
        </div>`;

      $("#vGoMemsBtn", sub).onclick = () => { st.subtab = "memories"; renderVaultPanel(root); };
      $("#vGoDocsBtn", sub).onclick = () => { st.subtab = "docs"; renderVaultPanel(root); };
      $("#vqSaveBtn", sub).onclick = async () => {
        try {
          const title = $("#vqTitle", sub).value.trim();
          const content = $("#vqBody", sub).value.trim();
          if (!title || !content) return toast("Enter a title and memory content");
          await CW.vaultSaveMemory({ domain: st.domain, scope: "company", category: "fact", title, content, tags: $("#vqTags", sub).value });
          toast("Encrypted memory saved & linked to SQL Graph!");
          renderVaultPanel(root);
        } catch (e) { toast(e.message, 4000); }
      };
      bindDocButtons(sub);
    } else if (st.subtab === "memories") {
      sub.innerHTML = `
        <div class="vault-card" style="margin-bottom:12px">
          <div class="field-row">
            <label class="field"><span>Title</span><input id="vmTitle" placeholder="e.g. GRIMM Service SLA & Escalation Policy" /></label>
            <label class="field" style="flex:0.55"><span>Scope</span><select id="vmScope"><option value="company">Company</option><option value="personal">Personal</option></select></label>
            <label class="field" style="flex:0.65"><span>Category</span><select id="vmCat"><option value="fact">Fact</option><option value="policy">Policy</option><option value="decision">Decision</option><option value="customer">Customer</option><option value="procedure">Procedure</option><option value="technical">Technical</option></select></label>
          </div>
          <label class="field"><span>Encrypted Memory Content</span><textarea id="vmContent" rows="2" placeholder="Encrypted locally with AES-256-GCM before syncing to the server…"></textarea></label>
          <div class="field-row">
            <label class="field"><span>Tags (comma-separated — auto-linked in Graph)</span><input id="vmTags" placeholder="sales, sla, durag, pricing" /></label>
            <button type="button" class="btn tiny primary" id="vmSaveBtn">+ Encrypt &amp; Save Memory</button>
          </div>
        </div>
        <div class="vault-list">
          ${mems.length ? mems.map((m) => `
            <div class="vault-item">
              <div class="vault-item-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <b>${esc(m.title)}</b>
                  <span class="proj-mini-pill accent">${esc(m.scope)} · ${esc(m.category)}</span>
                  ${(m.tags || []).map((t) => `<span class="proj-mini-pill">#${esc(t)}</span>`).join("")}
                </div>
                <button type="button" class="btn tiny danger" data-del-mem="${esc(m.id)}">Delete</button>
              </div>
              <div class="vault-item-body">${esc(m.content)}</div>
              <small class="muted-note">${esc(m.author)} · ${new Date(m.updated_at).toLocaleString()} · ${m.decrypted ? "🔒 Decrypted locally" : "⚠ Locked"}</small>
            </div>`).join("") : "<div class=\"muted-note\">No persistent memories saved for this domain yet.</div>"}
        </div>`;
      $("#vmSaveBtn", sub).onclick = async () => {
        try {
          const title = $("#vmTitle", sub).value.trim();
          const content = $("#vmContent", sub).value.trim();
          if (!title || !content) return toast("Enter a title and content");
          await CW.vaultSaveMemory({ domain: st.domain, scope: $("#vmScope", sub).value, category: $("#vmCat", sub).value, title, content, tags: $("#vmTags", sub).value });
          toast("Encrypted persistent memory saved & linked to Graph!");
          renderVaultPanel(root);
        } catch (e) { toast(e.message, 4000); }
      };
      bindMemButtons(sub);
    } else if (st.subtab === "docs") {
      sub.innerHTML = `
        <div class="vault-card" style="margin-bottom:12px">
          <div class="field-row">
            <label class="field"><span>Tags for uploaded PDF / Doc (comma-separated)</span><input id="vdTags" placeholder="manual, datasheet, contract, iso" /></label>
            <button type="button" class="btn tiny primary" id="vdUploadBtn">🔒 Encrypt &amp; Upload PDF / Doc…</button>
          </div>
        </div>
        <div class="vault-list">
          ${docs.length ? docs.map((d) => `
            <div class="vault-item">
              <div class="vault-item-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <b>${esc(d.title)}</b>
                  <span class="proj-mini-pill">${esc(d.filename || d.mime_type)}</span>
                  <span class="proj-mini-pill">${Math.max(1, Math.round((d.size_bytes || 0) / 1024))} KB</span>
                  ${(d.tags || []).map((t) => `<span class="proj-mini-pill accent">#${esc(t)}</span>`).join("")}
                </div>
                <div style="display:flex;gap:5px">
                  <button type="button" class="btn tiny" data-read-doc="${esc(d.id)}">Decrypt &amp; Read</button>
                  <button type="button" class="btn tiny danger" data-del-doc="${esc(d.id)}">Delete</button>
                </div>
              </div>
              <small class="muted-note">Uploaded by ${esc(d.uploaded_by)} · ${new Date(d.created_at).toLocaleString()} · sha256: <code>${esc((d.sha256 || "").slice(0, 12))}</code></small>
            </div>`).join("") : "<div class=\"muted-note\">No encrypted PDFs or documents uploaded for this domain yet.</div>"}
        </div>`;
      $("#vdUploadBtn", sub).onclick = async () => {
        try {
          const r = await CW.vaultUploadDocDialog({ domain: st.domain, tags: $("#vdTags", sub).value });
          if (!r.canceled && r.uploaded?.length) {
            toast(`Encrypted & uploaded ${r.uploaded.length} document(s) to SQL + Graph Vault!`);
            renderVaultPanel(root);
          }
        } catch (e) { toast(e.message, 4000); }
      };
      bindDocButtons(sub);
    } else if (st.subtab === "domains") {
      sub.innerHTML = `
        ${ov?.isAdmin ? `
        <div class="vault-card" style="margin-bottom:12px">
          <div class="field-row">
            <label class="field"><span>Domain</span><input id="vDomNew" placeholder="company.de" /></label>
            <label class="field"><span>Company Name</span><input id="vDomComp" placeholder="Company GmbH" /></label>
            <label class="field"><span>Description</span><input id="vDomDesc" placeholder="Sales, Service & Manuals" /></label>
            <button type="button" class="btn tiny primary" id="vDomSaveBtn">+ Save Domain</button>
          </div>
        </div>` : ""}
        <div class="vault-list">
          ${domainsList.map((d) => `
            <div class="vault-item">
              <div class="vault-item-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <b>${esc(d.domain)}</b>
                  <span class="proj-mini-pill accent">${esc(d.company_name || "Company")}</span>
                  <span class="proj-mini-pill">${d.doc_count || 0} docs · ${d.memory_count || 0} memories · ${d.node_count || 0} nodes</span>
                </div>
                <div style="display:flex;gap:5px">
                  <button type="button" class="btn tiny" data-use-dom="${esc(d.domain)}">Select</button>
                  ${ov?.isAdmin ? `<button type="button" class="btn tiny danger" data-del-dom="${esc(d.domain)}">Delete</button>` : ""}
                </div>
              </div>
              <div class="vault-item-body">${esc(d.description || "")}</div>
            </div>`).join("")}
        </div>`;
      $("#vDomSaveBtn", sub)?.addEventListener("click", async () => {
        try {
          await CW.vaultSaveDomain({ domain: $("#vDomNew", sub).value, companyName: $("#vDomComp", sub).value, description: $("#vDomDesc", sub).value });
          toast("Domain saved in SQL + Graph Vault");
          renderVaultPanel(root);
        } catch (e) { toast(e.message, 4000); }
      });
      $$("[data-use-dom]", sub).forEach((b) => {
        b.onclick = () => { st.domain = b.dataset.useDom; st.subtab = "overview"; renderVaultPanel(root); };
      });
      $$("[data-del-dom]", sub).forEach((b) => {
        b.onclick = async () => { if (!confirm(`Delete domain ${b.dataset.delDom}?`)) return; await CW.vaultDeleteDomain(b.dataset.delDom); renderVaultPanel(root); };
      });
    }
  } catch (e) {
    root.innerHTML = `<div class="vault-main-inner"><div class="vault-main-topbar"><button type="button" class="btn tiny" id="vBackErrBtn">← Back to Chat</button></div><div class="muted-note">Vault error: ${esc(e.message)}</div></div>`;
    $("#vBackErrBtn", root)?.addEventListener("click", () => closeVaultMainView());
  }
}
