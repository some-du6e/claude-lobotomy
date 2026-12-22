'use strict';

/* ---------------- State ---------------- */
const state = {
  view: 'projects',        // 'projects' | 'sessions'
  editorView: 'structured',// 'chat' | 'structured' | 'raw' | 'file'
  detail: { chat: 1, structured: 4 }, // detail slider, per view (see DETAIL_LEVELS)
  projects: [],
  sessions: [],
  currentProject: null,    // { name, displayPath }
  currentSession: null,    // { id }
  sessionMeta: null,       // { mtime, endsWithNewline, ... }
  events: [],              // [{ uid, obj, text, collapsed, dirty, error }]
  uidSeq: 1,
  filter: '',
  files: [],               // every file in the current project (from /api/files)
  doc: null,               // open file: { rel: [..segments], kind, mtime, size }
  win: null,               // jsonl window: { start, end, total, windowed }
  textDirty: false,        // text/json file editor has unsaved edits
  showFiles: false,        // session-files panel open
  editRev: 0,              // bumped on every edit; async results compare it before replacing the editor
  saving: false,           // a save is in flight
};
// Any edit to the open document. Loads and saves started before an edit see
// a different number when they finish, and leave the newer edit alone.
function bumpRev() { state.editRev++; }
const enc = encodeURIComponent;
const DESKTOP = !!(window.lobotomy && window.lobotomy.desktop);
state.machine = 'local';
// '/api/x' -> the current machine's API. In the browser version there's only one.
const A = (p) => (DESKTOP ? `/m/${enc(state.machine)}${p}` : p);
const relUrl = (base) => A(`${base}/${enc(state.currentProject.name)}/${state.doc.rel.map(enc).join('/')}`);

/* ---------------- DOM ---------------- */
const $ = (id) => document.getElementById(id);
const el = (tag, cls, txt) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
};
// Trigger the staggered entrance animation on a freshly-rendered list, then
// drop the class so later re-renders (e.g. filtering) don't replay it.
function playEnter(container) {
  container.classList.remove('enter');
  void container.offsetWidth; // force reflow so re-adding restarts the animation
  container.classList.add('enter');
  setTimeout(() => container.classList.remove('enter'), 650);
}

/* ---------------- Event type styling ---------------- */
const TYPE_COLORS = {
  user:      { bg: 'rgba(110,168,254,0.16)', fg: '#8bbaff' },
  assistant: { bg: 'rgba(89,212,153,0.16)',  fg: '#6fe0a8' },
  system:    { bg: 'rgba(154,161,180,0.16)', fg: '#b3b9c9' },
  attachment:{ bg: 'rgba(180,141,255,0.16)', fg: '#c3a6ff' },
  summary:   { bg: 'rgba(255,143,199,0.16)', fg: '#ff9fd0' },
  'file-history-snapshot': { bg: 'rgba(95,214,208,0.14)', fg: '#79dfd9' },
  mode:      { bg: 'rgba(242,184,102,0.16)', fg: '#f4c37e' },
  'permission-mode': { bg: 'rgba(242,184,102,0.12)', fg: '#e8b877' },
  'last-prompt': { bg: 'rgba(154,161,180,0.12)', fg: '#9aa1b4' },
  'custom-title': { bg: 'rgba(255,143,199,0.12)', fg: '#ff9fd0' },
  'ai-title':  { bg: 'rgba(255,143,199,0.12)', fg: '#ff9fd0' },
  'agent-name':{ bg: 'rgba(255,143,199,0.12)', fg: '#ff9fd0' },
  'queue-operation': { bg: 'rgba(110,168,254,0.10)', fg: '#7fa6e0' },
  'api-request': { bg: 'rgba(154,161,180,0.10)', fg: '#8c93a6' },
  'api-request-blob': { bg: 'rgba(154,161,180,0.10)', fg: '#8c93a6' },
  'api-request-shape': { bg: 'rgba(154,161,180,0.10)', fg: '#8c93a6' },
  'pr-link':   { bg: 'rgba(89,212,153,0.12)', fg: '#6fe0a8' },
  'cost-state':{ bg: 'rgba(242,184,102,0.12)', fg: '#e8b877' },
};
function typeStyle(t) {
  if (TYPE_COLORS[t]) return TYPE_COLORS[t];
  // Deterministic fallback color from the type string.
  let h = 0;
  for (let i = 0; i < (t || '').length; i++) h = (h * 31 + t.charCodeAt(i)) % 360;
  return { bg: `hsla(${h},60%,60%,0.15)`, fg: `hsl(${h},70%,72%)` };
}

/* ---------------- Summaries ---------------- */
function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (!b || typeof b !== 'object') return '';
      if (b.type === 'text') return b.text || '';
      if (b.type === 'tool_use') return `🔧 ${b.name || 'tool'}`;
      if (b.type === 'tool_result') {
        const c = b.content;
        return '↩︎ ' + (typeof c === 'string' ? c : extractText(c));
      }
      if (b.type === 'thinking') return '💭 ' + (b.thinking || '');
      if (b.type === 'redacted_thinking') return '💭 (redacted)';
      if (b.type === 'image') return '🖼 image';
      if (b.type === 'document') return '📄 document';
      if (b.type === 'tool_reference') return `🔗 ${b.tool_name || b.name || 'tool'}`;
      if (b.type === 'tool_addition') return '➕ tool';
      return b.type ? `[${b.type}]` : '';
    }).join('  ');
  }
  return '';
}
function summarize(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.message && obj.message.content != null) return extractText(obj.message.content);
  if (typeof obj.content === 'string') return obj.content;
  if (obj.summary) return String(obj.summary);
  if (obj.customTitle) return 'title: ' + obj.customTitle;
  if (obj.aiTitle) return 'ai title: ' + obj.aiTitle;
  if (obj.agentName) return 'agent: ' + obj.agentName;
  if (obj.prUrl) return String(obj.prUrl);
  if (obj.operation) return obj.operation + (obj.content ? ': ' + obj.content : '');
  if (obj.totalCostUSD != null) return '$' + Number(obj.totalCostUSD).toFixed(2);
  if (Array.isArray(obj.tools)) return 'tools: ' + obj.tools.join(', ');
  if (obj.type === 'system' && obj.subtype) return obj.subtype + (obj.content ? ': ' + obj.content : '');
  if (obj.lastPrompt) return String(obj.lastPrompt);
  if (obj.mode) return 'mode: ' + obj.mode;
  if (obj.permissionMode) return 'permission: ' + obj.permissionMode;
  if (obj.attachment) return 'attachment: ' + (obj.attachment.type || '');
  if (obj.snapshot) return 'snapshot ' + (obj.snapshot.messageId || '');
  // Fallback: compact key preview.
  const keys = Object.keys(obj).filter((k) => k !== 'type');
  return keys.slice(0, 4).join(', ');
}
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d)) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtAgo(ms) {
  const d = Date.now() - ms;
  const m = Math.floor(d / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}

/* ---------------- API ---------------- */
function isJsonl(rel) { return /\.jsonl$/i.test(rel[rel.length - 1] || ''); }
async function api(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ---------------- Toasts ---------------- */
function toast(msg, kind = '') {
  const t = el('div', 'toast ' + kind, msg);
  $('toast-wrap').appendChild(t);
  // Long messages (like the T3 Code note after a save) need longer to read.
  const ms = Math.max(3200, msg.length * 60);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, ms);
  setTimeout(() => t.remove(), ms + 400);
}

// T3 prefixes prompts sent through its tools with a bracketed note, and wraps
// Antigravity prompts in <t3_code_instructions>...<user_request>...</user_request>.
function cleanPrompt(p) {
  let s = p || '';
  const m = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(s);
  if (m) s = m[1];
  return s.replace(/^\[T3 Code:[^\]]*\]\s*/, '').trim();
}

/* ---------------- T3 Code sidebar ---------------- */
// When T3 Code runs on the machine, the sidebar lists chats the way T3 does:
// its projects, its thread titles. "All folders" is the raw view of
// ~/.claude/projects for everything else (plain Claude Code chats, memory).
async function loadHome() {
  if (prefGet('home', 't3') === 'folders') return loadProjects();
  state.view = 't3';
  $('side-back').hidden = true;
  $('sidebar-title').textContent = 'Chats';
  showSidebarLoading();
  const forMachine = state.machine;
  try {
    const data = await api(A('/api/t3'));
    if (forMachine !== state.machine) return;
    if (!data.available) return loadProjects(true);
    state.t3home = data.projects;
    renderT3Home();
    playEnter($('sidebar-list'));
  } catch {
    if (forMachine === state.machine) loadProjects(true); // older helper without /api/t3
  }
}
// The label comes from a remote machine's descriptor, so it goes in as text.
function showSidebarLoading() {
  const list = $('sidebar-list');
  list.innerHTML = '';
  list.appendChild(el('div', 'loading', state.machine === 'local' ? 'Loading…' : 'Connecting to ' + machineLabel() + '…'));
}
function homeSwitch(active, noT3) {
  const tabs = el('div', 'side-tabs');
  if (noT3) return tabs;
  for (const [k, label] of [['t3', 'T3 Code'], ['folders', 'All folders']]) {
    const t = el('button', 'side-tab' + (active === k ? ' active' : ''), label);
    t.onclick = () => { if (active === k) return; prefSet('home', k); state.filter = ''; $('side-filter').value = ''; loadHome(); };
    tabs.appendChild(t);
  }
  return tabs;
}
function renderT3Home() {
  const list = $('sidebar-list');
  const scroll = list.scrollTop;
  list.innerHTML = '';
  list.appendChild(homeSwitch('t3'));
  const f = state.filter.toLowerCase();
  const showAgents = prefGet('t3.agents', '0') === '1';
  const open = JSON.parse(prefGet('t3.open', '{}'));
  let any = false;
  for (const p of state.t3home) {
    const threads = p.threads.filter((t) => (showAgents || (!t.agent && !t.archived)) &&
      (!f || t.title.toLowerCase().includes(f) || p.title.toLowerCase().includes(f)));
    if (!threads.length) continue;
    any = true;
    const isOpen = f || open[p.id] !== false;
    const head = el('button', 'tp-head');
    head.appendChild(el('span', 'tp-caret', isOpen ? '▾' : '▸'));
    head.appendChild(el('span', 'tp-title', p.title));
    head.appendChild(el('span', 'tp-count', String(threads.length)));
    if (p.root) head.title = p.root;
    head.onclick = () => { open[p.id] = !isOpen; prefSet('t3.open', JSON.stringify(open)); renderT3Home(); };
    list.appendChild(head);
    if (!isOpen) continue;
    const max = f ? Infinity : (state.t3more && state.t3more[p.id]) ? Infinity : 8;
    for (const t of threads.slice(0, max)) {
      const item = el('div', 'tp-thread' + (state.currentSession && state.currentSession.id === t.sessionId ? ' active' : ''));
      item.appendChild(el('span', 'tp-name', t.title));
      if (t.driver === 'antigravity') item.appendChild(el('span', 'tp-tag agy', 'agy'));
      if (t.agent) item.appendChild(el('span', 'tp-tag', 'agent'));
      else if (t.archived) item.appendChild(el('span', 'tp-tag', 'archived'));
      item.appendChild(el('span', 'tp-ago', fmtAgo(t.updatedAt)));
      item.title = t.cwd || '';
      item.onclick = () => openThread(p, t);
      list.appendChild(item);
    }
    if (threads.length > max) {
      const more = el('button', 'tp-more', `Show ${threads.length - max} more`);
      more.onclick = () => { state.t3more = { ...(state.t3more || {}), [p.id]: true }; renderT3Home(); };
      list.appendChild(more);
    }
  }
  if (!any) list.appendChild(el('div', 'loading', f ? 'No chats match.' : 'No T3 chats here yet.'));
  const tog = el('label', 'tp-toggle');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = showAgents;
  cb.onchange = () => { prefSet('t3.agents', cb.checked ? '1' : '0'); renderT3Home(); };
  tog.append(cb, document.createTextNode(' Show agent and archived chats'));
  list.appendChild(tog);
  list.scrollTop = scroll;
}
async function openThread(p, t) {
  if (!confirmDiscard()) return;
  state.currentProject = { name: t.folder, displayPath: p.title, t3: true, harness: t.driver === 'antigravity' ? 'antigravity' : 'claude' };
  state.sessions = [];
  const sess = state.currentSession = { id: t.sessionId, title: t.title, threadId: t.threadId };
  renderT3Home();
  await refreshFiles();
  if (state.currentSession !== sess) return; // another chat was opened meanwhile
  await openDoc([t.sessionId + '.jsonl'], true);
}

/* ---------------- Projects sidebar ---------------- */
async function loadProjects(noT3) {
  state.view = 'projects';
  state.noT3 = !!noT3;
  $('side-back').hidden = true;
  $('sidebar-title').textContent = 'Projects';
  showSidebarLoading();
  const forMachine = state.machine;
  try {
    const data = await api(A('/api/projects'));
    if (forMachine !== state.machine) return;
    state.projects = data.projects;
    renderProjects();
    playEnter($('sidebar-list'));
  } catch (e) {
    if (forMachine !== state.machine) return;
    $('sidebar-list').innerHTML = '';
    $('sidebar-list').appendChild(el('div', 'loading err-text', e.message));
    toast(e.message, 'err');
  }
}
function renderProjects() {
  const list = $('sidebar-list');
  list.innerHTML = '';
  list.appendChild(homeSwitch('folders', state.noT3));
  const f = state.filter.toLowerCase();
  const items = state.projects.filter((p) =>
    !f || p.name.toLowerCase().includes(f) || p.displayPath.toLowerCase().includes(f));
  if (!items.length) { list.appendChild(el('div', 'loading', 'No projects match.')); return; }
  for (const p of items) {
    const item = el('div', 'side-item');
    if (state.currentProject && state.currentProject.name === p.name) item.classList.add('active');
    const title = el('div', 'si-title', p.displayPath);
    item.title = p.exactPath ? p.name : 'Folder ' + p.name + ' (path guessed from its name)';
    const meta = el('div', 'si-meta');
    if (p.harness === 'antigravity') meta.appendChild(el('span', 'tp-tag agy', 'agy'));
    meta.appendChild(el('span', null, `${p.sessions} chat${p.sessions === 1 ? '' : 's'}`));
    if (p.memory) meta.appendChild(el('span', null, `· ${p.memory} memory`));
    meta.appendChild(el('span', null, '· ' + fmtAgo(p.lastModified)));
    item.append(title, meta);
    item.onclick = () => openProject(p);
    list.appendChild(item);
  }
}

/* ---------------- Sessions sidebar ---------------- */
async function openProject(p) {
  state.currentProject = p;
  state.view = 'sessions';
  state.sideTab = state.sideTab || 'sessions';
  state.filter = '';
  $('side-filter').value = '';
  $('side-back').hidden = false;
  $('sidebar-title').textContent = p.displayPath.split('/').filter(Boolean).pop() || p.name;
  $('sidebar-title').title = p.displayPath;
  $('sidebar-list').innerHTML = '<div class="loading">Loading chats…</div>';
  renderBreadcrumb();
  const forMachine = state.machine;
  const current = () => forMachine === state.machine && state.currentProject === p && state.view === 'sessions';
  try {
    const [data, files] = await Promise.all([
      api(A(`/api/projects/${enc(p.name)}/sessions`)),
      api(A(`/api/files/${enc(p.name)}`)),
    ]);
    if (!current()) return; // switched machine or project meanwhile
    state.sessions = data.sessions;
    state.files = files.files;
    renderSessions();
    playEnter($('sidebar-list'));
  } catch (e) {
    if (!current()) return;
    $('sidebar-list').innerHTML = '';
    toast(e.message, 'err');
  }
}
async function refreshFiles() {
  const p = state.currentProject, s = state.currentSession, forMachine = state.machine;
  if (!p) return;
  const scoped = (p.t3 || p.harness === 'antigravity') && s;
  const url = scoped ? A(`/api/files/${enc(p.name)}/${enc(s.id)}`) : A(`/api/files/${enc(p.name)}`);
  try {
    const files = (await api(url)).files;
    if (p === state.currentProject && forMachine === state.machine && (!scoped || s === state.currentSession)) state.files = files;
  } catch { if (scoped && p === state.currentProject && s === state.currentSession) state.files = []; }
}
// Files that aren't a session transcript or inside a session's folder.
function projectLevelFiles() {
  const ids = new Set(state.sessions.map((s) => s.id));
  return state.files.filter((f) => {
    const first = f.path.split('/')[0];
    if (ids.has(first)) return false;                       // <id>/...
    if (ids.has(first.replace(/\.jsonl$/, '')) && !f.path.includes('/')) return false; // <id>.jsonl
    return true;
  });
}
function sessionFiles(id) {
  return state.files.filter((f) => f.path.startsWith(id + '/'));
}
function renderSessions() {
  if (state.view === 't3') return renderT3Home();
  const list = $('sidebar-list');
  list.innerHTML = '';
  const tabs = el('div', 'side-tabs');
  const loose = projectLevelFiles();
  for (const [k, label] of [['sessions', `Chats (${state.sessions.length})`], ['files', `Other files (${loose.length})`]]) {
    const t = el('button', 'side-tab' + (state.sideTab === k ? ' active' : ''), label);
    t.onclick = () => { state.sideTab = k; renderSessions(); };
    tabs.appendChild(t);
  }
  list.appendChild(tabs);
  const f = state.filter.toLowerCase();
  if (state.sideTab === 'files') return renderLooseFiles(list, loose, f);
  const items = state.sessions.filter((s) => !f ||
    [s.id, s.firstPrompt, s.title].some((x) => (x || '').toLowerCase().includes(f)));
  if (!items.length) { list.appendChild(el('div', 'loading', 'No chats match.')); return; }
  for (const s of items) {
    const item = el('div', 'side-item');
    if (state.currentSession && state.currentSession.id === s.id) item.classList.add('active');
    const prompt = cleanPrompt(s.firstPrompt);
    item.appendChild(el('div', 'si-title', s.title || prompt || '(no prompt)'));
    if (s.title && prompt) item.appendChild(el('div', 'si-prompt', prompt));
    item.title = s.id;
    const meta = el('div', 'si-meta');
    meta.appendChild(el('span', null, `${s.events} lines`));
    meta.appendChild(el('span', null, '· ' + fmtBytes(s.size)));
    if (s.extras) meta.appendChild(el('span', null, `· +${s.extras} files`));
    meta.appendChild(el('span', null, '· ' + fmtAgo(s.mtime)));
    item.appendChild(meta);
    item.onclick = () => openSession(s);
    list.appendChild(item);
  }
}
function renderLooseFiles(list, files, f) {
  const add = el('button', 'btn ghost side-new', '+ New memory note');
  add.onclick = newMemoryNote;
  list.appendChild(add);
  const items = files.filter((x) => !f || x.path.toLowerCase().includes(f));
  if (!items.length) { list.appendChild(el('div', 'loading', 'No files.')); return; }
  for (const x of items) {
    const item = el('div', 'side-item');
    if (state.doc && !state.currentSession && state.doc.rel.join('/') === x.path) item.classList.add('active');
    item.appendChild(el('div', 'si-title mono', x.path));
    const meta = el('div', 'si-meta');
    meta.appendChild(el('span', null, fmtBytes(x.size)));
    meta.appendChild(el('span', null, '· ' + fmtAgo(x.mtime)));
    item.appendChild(meta);
    item.onclick = () => { if (confirmDiscard()) { state.currentSession = null; openDoc(x.path.split('/')); renderSessions(); } };
    list.appendChild(item);
  }
}
async function newMemoryNote() {
  if (!confirmDiscard()) return;
  const name = prompt('New memory file name (inside memory/):', 'note.md');
  if (!name) return;
  if (/[\\/]|^\.\.?$/.test(name)) { toast('Use a plain file name, no slashes', 'err'); return; }
  const doc = state.doc, rev = state.editRev, project = state.currentProject;
  try {
    await fetch(A(`/api/file/${enc(state.currentProject.name)}/memory/${enc(name)}`),
      { method: 'PUT', headers: { 'X-Create': '1' }, body: '' }).then(async (r) => {
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status);
    });
  } catch (e) {
    // memory/ may not exist yet; there's no mkdir route on purpose.
    toast(e.message === 'Parent folder not found' ? 'This project has no memory/ folder yet' : e.message, 'err');
    return;
  }
  if (project !== state.currentProject) return;
  await refreshFiles();
  // Something else was opened or edited while the file was created: leave it.
  if (doc !== state.doc || rev !== state.editRev) { renderSessions(); toast('Created memory/' + name, 'ok'); return; }
  state.currentSession = null;
  renderSessions();
  openDoc(['memory', name]);
}
function confirmDiscard() {
  return !isDirty() || confirm('Discard unsaved changes?');
}

/* ---------------- Load a session / any file into the editor ---------------- */
async function openSession(s) {
  if (!confirmDiscard()) return;
  state.currentSession = s;
  renderSessions();
  if (state.currentProject && state.currentProject.harness === 'antigravity') await refreshFiles();
  if (state.currentSession !== s) return;
  await openDoc([s.id + '.jsonl'], true);
}

// The strip above the toolbar: every file that belongs to the open session.
function renderFileBar() {
  const bar = $('file-bar');
  bar.innerHTML = '';
  const s = state.currentSession;
  if (!s) {
    // Loose files (memory notes) still get a delete button.
    bar.hidden = !state.doc;
    if (state.doc) {
      bar.appendChild(el('span', 'fb-current mono', state.doc.rel.join('/')));
      bar.appendChild(el('span', 'spacer'));
      const del = el('button', 'fb-delete', 'Delete file…');
      del.onclick = deleteCurrentFile;
      bar.appendChild(del);
    }
    return;
  }
  bar.hidden = false;
  const files = [{ path: s.id + '.jsonl', size: s.size, label: 'transcript' }, ...sessionFiles(s.id)];
  const cur = state.doc ? state.doc.rel.join('/') : '';
  const onTranscript = !cur.startsWith(s.id + '/');
  if (files.length > 1) {
    const head = el('button', 'fb-toggle', `${files.length - 1} more file${files.length === 2 ? '' : 's'} in this chat ${state.showFiles ? '▴' : '▾'}`);
    head.title = 'Subagent transcripts, tool output, workflow files…';
    head.onclick = () => { state.showFiles = !state.showFiles; renderFileBar(); };
    bar.appendChild(head);
  }
  if (!onTranscript) {
    const back = el('button', 'fb-toggle', '‹ Back to the chat');
    back.onclick = () => { if (confirmDiscard()) openDoc([s.id + '.jsonl']); };
    bar.appendChild(back);
  }
  bar.appendChild(el('span', 'fb-current mono', onTranscript ? (s.title || s.firstPrompt ? '' : s.id) : cur.slice(s.id.length + 1)));
  bar.appendChild(el('span', 'spacer'));
  const del = el('button', 'fb-delete', onTranscript ? 'Delete chat…' : 'Delete file…');
  del.title = 'Delete this file from disk. There is no undo.';
  del.onclick = deleteCurrentFile;
  bar.appendChild(del);
  if (!state.showFiles) return;
  const listEl = el('div', 'fb-list');
  for (const f of files) {
    const label = f.label || f.path.slice(s.id.length + 1);
    const chip = el('button', 'fb-file' + (f.path === cur ? ' active' : ''));
    chip.appendChild(el('span', 'mono', label));
    chip.appendChild(el('span', 'fb-size', fmtBytes(f.size)));
    chip.onclick = () => { if (f.path !== cur && confirmDiscard()) openDoc(f.path.split('/')); };
    listEl.appendChild(chip);
  }
  bar.appendChild(listEl);
}

async function openDoc(rel, fresh) {
  state.doc = { rel, kind: isJsonl(rel) ? 'jsonl' : null };
  state.t3 = null;
  renderT3Chip();
  state.win = null;
  state.textDirty = false;
  state._structurallyDirty = false;
  state.events = [];
  chatDrafts.clear();
  $('empty-state').hidden = true;
  $('editor').hidden = false;
  renderFileBar();
  renderBreadcrumb();
  if (state.doc.kind === 'jsonl') await loadJsonlWindow('end', fresh);
  else await loadPlainFile();
}

// A remote session comes over a slow terminal link, so it loads in windows of
// about this size. The core also windows any session over 24 MB.
const REMOTE_WINDOW_BYTES = 4 * 1024 * 1024;
// Where a reload should start: the same window, or the latest messages.
const sameWindow = () => (state.win && state.win.windowed ? state.win.start : 'end');

// start: a line number, 'end' (the last window), or {before: line}.
async function loadJsonlWindow(start, animate, quiet) {
  const doc = state.doc;
  const rev = state.editRev;
  const keep = state.doc && state.doc._loaded && (state.editorView === 'chat' || state.editorView === 'structured');
  if (!keep) state.editorView = 'structured';
  syncViewToggle();
  if (state.editorView === 'structured' && !quiet) $('events').innerHTML = '<div class="loading">Loading events…</div>';
  try {
    const q = new URLSearchParams(typeof start === 'object' ? { before: start.before } : { start });
    if (state.machine !== 'local') q.set('bytes', REMOTE_WINDOW_BYTES);
    const data = await api(relUrl('/api/jsonl') + '?' + q);
    if (doc !== state.doc) return; // another file was opened meanwhile
    if (doc._loaded && rev !== state.editRev) {
      // Edited while this was loading: keep the edits, don't swap the page
      // under them. A live refresh is judged again on the next poll.
      if (!quiet) { renderView(); toast('Didn\'t load: you changed something while it was loading.', 'err'); }
      return;
    }
    state.sessionMeta = { mtime: data.mtime, size: data.size, hash: data.hash, endsWithNewline: data.endsWithNewline };
    state.stale = null; state.staleAt = null;
    // The T3 view opens a chat without knowing the transcript's size.
    const s = state.currentSession;
    if (s && doc.rel.join('/') === s.id + '.jsonl' && s.size !== data.size) { s.size = data.size; renderFileBar(); }
    state.win = { start: data.start, end: data.end, total: data.total, windowed: data.windowed };
    state.t3 = data.t3 && data.t3.threadId ? data.t3 : null;
    renderT3Chip();
    chatDrafts.clear();
    state.events = data.events.map((ev) => ({
      uid: state.uidSeq++,
      obj: ev.parsed,
      text: ev.parsed != null ? JSON.stringify(ev.parsed, null, 2) : ev.raw,
      collapsed: true,
      dirty: false,
      error: ev.parseError,
      editMode: 'form',
    }));
    state._structurallyDirty = false;
    // First load of a file: open it as a chat if it has any messages and
    // that's the view used last.
    const first = !keep && !state.doc._loaded;
    if (!keep) {
      const hasChat = state.events.some((e) => chatLevel(e.obj) === 0);
      state.editorView = hasChat && prefGet('view', 'chat') === 'chat' ? 'chat' : 'structured';
      state.doc._loaded = true;
      syncViewToggle();
    }
    renderPager();
    renderView();
    // A chat opens at its latest message, like any chat app.
    if (first && state.editorView === 'chat') $('chat').scrollTop = $('chat').scrollHeight;
    renderStale();
    if (animate) playEnter($(state.editorView === 'chat' ? 'chat' : 'events'));
    updateSaveState();
  } catch (e) {
    if (doc !== state.doc) return;
    if (!quiet) $('events').innerHTML = '';
    toast(e.message, 'err');
  }
}
function renderPager() {
  const w = state.win;
  $('pager').hidden = !(w && w.windowed);
  if (!w || !w.windowed) return;
  $('pg-label').textContent = `lines ${w.start}–${w.end - 1} of ${w.total}`;
  $('pg-prev').disabled = w.start <= 0;
  $('pg-next').disabled = w.end >= w.total;
}
function pageBy(dir) {
  const w = state.win;
  if (!w || !w.windowed || state.saving || !confirmDiscard()) return;
  loadJsonlWindow(dir < 0 ? { before: w.start } : w.end, true);
}

// Non-JSONL files: text/JSON in a textarea, images/PDFs previewed, anything
// else replaceable by upload.
async function loadPlainFile() {
  state.editorView = 'file';
  syncViewToggle();
  const view = $('file-view');
  view.innerHTML = '<div class="loading">Loading…</div>';
  const url = relUrl('/api/file');
  const doc = state.doc, rev = state.editRev;
  const stillMine = () => doc === state.doc && rev === state.editRev; // not switched, not typed into
  let res;
  try { res = await fetch(url); } catch (e) { if (doc === state.doc) toast(e.message, 'err'); return; }
  if (!stillMine()) return; // another file was opened, or this one edited, meanwhile
  if (!res.ok) { view.innerHTML = ''; toast((await res.json().catch(() => ({}))).error || 'HTTP ' + res.status, 'err'); return; }
  const kind = res.headers.get('X-Kind');
  state.doc.kind = kind;
  state.sessionMeta = { mtime: Number(res.headers.get('X-Mtime')), size: Number(res.headers.get('X-Size')) };
  state.stale = null; state.staleAt = null;
  renderStale();
  $('doc-info').hidden = false;
  $('doc-info').textContent = `${kind} · ${fmtBytes(state.sessionMeta.size)}`;
  view.innerHTML = '';
  if (kind === 'text' || kind === 'json') {
    let text = await res.text();
    if (!stillMine()) return;
    if (kind === 'json') { try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as-is */ } }
    const ta = el('textarea', 'raw-editor file-editor');
    ta.id = 'file-editor'; ta.spellcheck = false; ta.value = text;
    ta.onkeydown = (e) => handleTab(e, ta);
    const status = el('div', 'raw-status'); status.id = 'file-status';
    ta.oninput = () => { state.textDirty = true; bumpRev(); validateFileText(); updateSaveState(); };
    view.append(ta, status);
    validateFileText();
  } else {
    res.body && res.body.cancel && res.body.cancel();
    const box = el('div', 'file-binary');
    if (kind === 'image') { const img = el('img', 'file-img'); img.src = url + '?t=' + Date.now(); box.appendChild(img); }
    else if (kind === 'pdf') {
      const a = el('a', 'btn ghost', 'Open PDF in a new tab'); a.href = url; a.target = '_blank'; a.rel = 'noopener';
      box.appendChild(a);
    } else box.appendChild(el('p', 'hint', 'Binary file — not editable as text.'));
    const dl = el('a', 'btn ghost', 'Download'); dl.href = url; dl.download = state.doc.rel[state.doc.rel.length - 1];
    const up = el('label', 'btn ghost', 'Replace with file…');
    const inp = el('input'); inp.type = 'file'; inp.hidden = true;
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      if (!confirm(`Overwrite ${state.doc.rel.join('/')} with ${f.name}?`)) return;
      await putPlain(await f.arrayBuffer());
    };
    up.appendChild(inp);
    const row = el('div', 'file-actions'); row.append(dl, up);
    box.appendChild(row);
    view.appendChild(box);
  }
  updateSaveState();
}
function validateFileText() {
  const ta = $('file-editor'); const st = $('file-status');
  if (!ta || !st) return;
  st.className = 'raw-status';
  if (state.doc.kind === 'json') {
    try { JSON.parse(ta.value); st.textContent = '✓ valid JSON'; st.classList.add('ok'); }
    catch (e) { st.textContent = '⚠ ' + e.message; st.classList.add('err'); }
  } else st.textContent = `${ta.value.split('\n').length} lines`;
}
function fileTextError() {
  const ta = $('file-editor');
  if (!ta || state.doc.kind !== 'json') return null;
  try { JSON.parse(ta.value); return null; } catch (e) { return e.message; }
}
async function putPlain(body) {
  const btn = $('btn-save');
  btn.disabled = true; btn.textContent = 'Saving…';
  state.saving = true;
  const doc = state.doc, meta = state.sessionMeta, rev = state.editRev;
  try {
    const r = await fetch(relUrl('/api/file'), { method: 'PUT',
      headers: { 'X-Expected-Mtime': String(meta.mtime) }, body });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
    meta.mtime = data.mtime;
    if (data.size != null) meta.size = data.size;
    if (doc !== state.doc) { toast('Saved ' + doc.rel.join('/'), 'ok'); return; }
    // Text typed after the save started wasn't sent; it stays unsaved.
    if (rev === state.editRev) state.textDirty = false;
    state.stale = null; state.staleAt = null;
    renderStale();
    toast('Saved', 'ok');
    refreshFiles().then(renderFileBar);
    if (state.doc.kind !== 'text' && state.doc.kind !== 'json') await loadPlainFile();
  } catch (e) {
    if (String(e.message).includes('changed on disk') && doc === state.doc) { state.stale = 'conflict'; renderStale(); }
    toast(String(e.message).includes('changed on disk') ? 'Not saved: the file was changed by something else since you opened it.' : 'Save failed: ' + e.message, 'err');
  } finally {
    state.saving = false;
    btn.textContent = 'Save';
    updateSaveState();
  }
}
async function deleteCurrentFile() {
  if (!state.doc) return;
  const name = state.doc.rel.join('/');
  if (!confirm(`Permanently delete ${name}?\n\nThere is no undo.`)) return;
  try {
    const r = await fetch(relUrl('/api/file'), { method: 'DELETE',
      headers: { 'X-Expected-Mtime': String(state.sessionMeta.mtime) } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
  } catch (e) { toast('Delete failed: ' + e.message, 'err'); return; }
  toast('Deleted ' + name, 'ok');
  const wasTranscript = state.currentSession && name === state.currentSession.id + '.jsonl';
  state.textDirty = false; state._structurallyDirty = false; state.events = [];
  if (wasTranscript && state.currentProject.t3) { state.currentProject = null; showEmpty(); renderBreadcrumb(); loadHome(); }
  else if (wasTranscript || !state.currentSession) { await openProject(state.currentProject); showEmpty(); }
  else { await refreshFiles(); openDoc([state.currentSession.id + '.jsonl']); }
}

/* ---------------- Render events ---------------- */
function renderEvents() {
  const wrap = $('events');
  wrap.innerHTML = '';
  const f = state.filter2 ? state.filter2.toLowerCase() : '';
  const max = state.detail.structured;
  let shown = 0;
  state.events.forEach((ev, i) => {
    if (max < 4 && !ev.dirty && !ev.error && chatLevel(ev.obj) > max) return;
    const type = ev.obj ? (ev.obj.type || '?') : '⚠ invalid';
    const role = ev.obj && ev.obj.message ? ev.obj.message.role : '';
    const summary = ev.obj ? summarize(ev.obj) : ev.error;
    if (f) {
      const hay = (type + ' ' + role + ' ' + summary + ' ' + ev.text).toLowerCase();
      if (!hay.includes(f)) return;
    }
    shown++;
    wrap.appendChild(renderEvent(ev, i, type, role, summary));
  });
  $('event-count').textContent = shown !== state.events.length
    ? `${shown} / ${state.events.length} events`
    : `${state.events.length} events`;
  if (!shown) wrap.innerHTML = `<div class="loading">${f ? 'No events match the filter.' : 'Nothing at this detail level. Drag the slider right.'}</div>`;
}

function renderEvent(ev, i, type, role, summary) {
  const node = el('div', 'event' + (ev.collapsed ? ' collapsed' : '') +
    (ev.dirty ? ' dirty' : '') + (ev.error ? ' invalid' : ''));
  node.dataset.uid = ev.uid;
  ev._node = node;

  // Head
  const head = el('div', 'event-head');
  head.appendChild(el('span', 'ev-caret', '▾'));
  head.appendChild(el('span', 'ev-index', String((state.win ? state.win.start : 0) + i)));
  const badge = el('span', 'ev-badge', type);
  const st = typeStyle(type);
  badge.style.background = st.bg; badge.style.color = st.fg;
  head.appendChild(badge);
  if (role) head.appendChild(el('span', 'ev-role', role));
  head.appendChild(el('span', 'ev-summary', (summary || '').replace(/\s+/g, ' ').slice(0, 300)));
  if (ev.dirty) head.appendChild(el('span', 'ev-dirty-dot'));
  const ts = ev.obj && (ev.obj.timestamp);
  if (ts) head.appendChild(el('span', 'ev-time', fmtTime(ts)));
  head.onclick = () => toggleEvent(ev, node);
  node.appendChild(head);

  // Body
  const body = el('div', 'event-body');
  const actions = el('div', 'ev-actions');
  const mk = (label, cls, fn, title) => {
    const b = el('button', 'btn ' + (cls || ''), label);
    if (title) b.title = title;
    b.onclick = fn; return b;
  };

  // Form / JSON view toggle for this event.
  const canForm = ev.obj !== null && typeof ev.obj === 'object' && !Array.isArray(ev.obj);
  if (!canForm) ev.editMode = 'json';
  const toggle = el('div', 'ev-modetoggle');
  const bForm = el('button', 'seg' + (ev.editMode !== 'json' ? ' active' : ''), 'Form');
  const bJson = el('button', 'seg' + (ev.editMode === 'json' ? ' active' : ''), 'JSON');
  bForm.disabled = !canForm;
  bForm.onclick = () => {
    if (ev.error) { toast('Fix invalid JSON before switching to Form', 'err'); return; }
    ev.editMode = 'form'; bForm.classList.add('active'); bJson.classList.remove('active');
    renderEditor(ev, node);
  };
  bJson.onclick = () => {
    ev.editMode = 'json'; bJson.classList.add('active'); bForm.classList.remove('active');
    renderEditor(ev, node);
  };
  toggle.append(bForm, bJson);
  actions.appendChild(toggle);
  actions.appendChild(mk('Duplicate', 'ghost', () => duplicateEvent(i)));
  actions.appendChild(mk('↑', 'ghost', () => moveEvent(i, -1), 'Move up'));
  actions.appendChild(mk('↓', 'ghost', () => moveEvent(i, 1), 'Move down'));
  actions.appendChild(el('span', 'spacer'));
  actions.appendChild(mk('Delete from here', 'ghost danger', () => deleteFrom(ev), 'Delete this and every line after it'));
  actions.appendChild(mk('Delete', 'ghost danger', () => deleteEvent(i)));
  body.appendChild(actions);

  const wrap = el('div', 'ev-editwrap');
  ev._wrap = wrap;
  body.appendChild(wrap);
  node.appendChild(body);

  // Build the editor lazily — only when the card is open. Keeps large
  // sessions snappy (no textareas/forms rendered for collapsed events).
  ev._built = false;
  if (!ev.collapsed) { renderEditor(ev, node); ev._built = true; }
  return node;
}

function toggleEvent(ev, node) {
  ev.collapsed = !ev.collapsed;
  node.classList.toggle('collapsed');
  if (!ev.collapsed && !ev._built) { renderEditor(ev, node); ev._built = true; }
}

/* ---------------- Per-event editor: Form (JSON tree) or raw JSON ---------------- */
function renderEditor(ev, node) {
  const wrap = ev._wrap;
  if (!wrap) return;
  wrap.innerHTML = '';
  const canForm = ev.obj !== null && typeof ev.obj === 'object' && !Array.isArray(ev.obj);
  const mode = canForm ? (ev.editMode || 'form') : 'json';
  if (mode === 'form') {
    wrap.appendChild(buildObject(ev.obj, ev, node, 0));
  } else {
    if (ev.error) wrap.appendChild(el('div', 'ev-error', 'Parse error: ' + ev.error));
    const ta = el('textarea', 'json-editor');
    ta.value = ev.text; ta.spellcheck = false;
    ta.rows = Math.min(34, Math.max(4, ev.text.split('\n').length + 1));
    ta.oninput = () => onEventEdit(ev, ta, node);
    ta.onkeydown = (e) => handleTab(e, ta);
    wrap.appendChild(ta);
  }
}

const JTYPES = ['string', 'number', 'boolean', 'null', 'object', 'array'];
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
function convertType(value, to) {
  switch (to) {
    case 'string': return value == null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
    case 'number': { const n = Number(value); return Number.isFinite(n) ? n : 0; }
    case 'boolean': return Boolean(value);
    case 'null': return null;
    case 'object': return (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
    case 'array': return Array.isArray(value) ? value : [];
    default: return value;
  }
}
function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight + 2, 460) + 'px';
}

// An object → editable rows of key/value + "add field".
function buildObject(obj, ev, node, depth) {
  const box = el('div', 'jf-object');
  for (const key of Object.keys(obj)) box.appendChild(buildField(obj, key, false, ev, node, depth));
  const add = el('button', 'jf-add', '+ field');
  add.onclick = () => {
    let k = 'newField', n = 2;
    while (k in obj) k = 'newField' + (n++);
    obj[k] = '';
    commitStructural(ev, node);
  };
  box.appendChild(add);
  return box;
}
// An array → indexed rows + "add item".
function buildArray(arr, ev, node, depth) {
  const box = el('div', 'jf-array');
  arr.forEach((_, idx) => box.appendChild(buildField(arr, idx, true, ev, node, depth)));
  const add = el('button', 'jf-add', '+ item');
  add.onclick = () => { arr.push(''); commitStructural(ev, node); };
  box.appendChild(add);
  return box;
}
// One key/value (or index/value) row: label, value editor, type-select, delete.
function buildField(holder, key, isArray, ev, node, depth) {
  const row = el('div', 'jf-row');
  if (isArray) {
    row.appendChild(el('span', 'jf-index', key + ''));
  } else {
    const ki = el('input', 'jf-key-input');
    ki.value = key; ki.spellcheck = false;
    ki.size = Math.min(32, Math.max(3, String(key).length + 1));
    ki.onchange = () => renameKey(holder, key, ki.value.trim(), ev, node);
    row.appendChild(ki);
  }
  const cell = el('div', 'jf-val');
  buildValue(cell, holder, key, ev, node, depth);
  row.appendChild(cell);

  const ctrl = el('div', 'jf-ctrl');
  const sel = el('select', 'jf-type');
  for (const t of JTYPES) { const o = el('option', null, t); o.value = t; sel.appendChild(o); }
  sel.value = typeOf(holder[key]);
  sel.title = 'Change value type';
  sel.onchange = () => { holder[key] = convertType(holder[key], sel.value); commitStructural(ev, node); };
  ctrl.appendChild(sel);
  const del = el('button', 'jf-del', '✕'); del.title = 'Remove';
  del.onclick = () => {
    if (isArray) holder.splice(key, 1); else delete holder[key];
    commitStructural(ev, node);
  };
  ctrl.appendChild(del);
  row.appendChild(ctrl);
  return row;
}
// The value editor, chosen by JS type. Primitive edits mutate in place and do
// NOT re-render (focus preserved); structural changes call commitStructural.
function buildValue(cell, holder, key, ev, node, depth) {
  const v = holder[key];
  const t = typeOf(v);
  if (t === 'string') {
    const ta = el('textarea', 'jf-str');
    ta.value = v; ta.rows = 1; ta.spellcheck = false;
    ta.oninput = () => { holder[key] = ta.value; autosize(ta); commitValue(ev, node); };
    cell.appendChild(ta);
    requestAnimationFrame(() => autosize(ta));
  } else if (t === 'number') {
    const inp = el('input', 'jf-num');
    inp.value = String(v); inp.inputMode = 'decimal';
    inp.oninput = () => {
      const n = Number(inp.value);
      if (inp.value.trim() !== '' && Number.isFinite(n)) {
        holder[key] = n; inp.classList.remove('bad'); commitValue(ev, node);
      } else inp.classList.add('bad');
    };
    cell.appendChild(inp);
  } else if (t === 'boolean') {
    const sel = el('select', 'jf-bool');
    for (const o of ['true', 'false']) { const op = el('option', null, o); op.value = o; sel.appendChild(op); }
    sel.value = String(v);
    sel.onchange = () => { holder[key] = sel.value === 'true'; commitValue(ev, node); };
    cell.appendChild(sel);
  } else if (t === 'null') {
    cell.appendChild(el('span', 'jf-null', 'null'));
  } else { // object or array — collapsible nested editor
    const nested = el('div', 'jf-nested');
    const header = el('button', 'jf-nesthead');
    const count = t === 'array' ? v.length : Object.keys(v).length;
    header.textContent = t === 'array'
      ? `[ ${count} item${count === 1 ? '' : 's'} ]`
      : `{ ${count} field${count === 1 ? '' : 's'} }`;
    const child = t === 'array' ? buildArray(v, ev, node, depth + 1) : buildObject(v, ev, node, depth + 1);
    let open = true;
    const apply = () => { child.style.display = open ? '' : 'none'; header.classList.toggle('open', open); };
    header.onclick = () => { open = !open; apply(); };
    apply();
    nested.append(header, child);
    cell.appendChild(nested);
  }
}
// Rename a key while preserving property order (mutates holder in place so
// nested references from ev.obj stay valid).
function renameKey(holder, oldKey, newKey, ev, node) {
  if (newKey === oldKey) return;
  if (!newKey) { toast('Key cannot be empty', 'err'); commitStructural(ev, node); return; }
  if (newKey in holder) { toast(`Key "${newKey}" already exists`, 'err'); commitStructural(ev, node); return; }
  const rebuilt = {};
  for (const k of Object.keys(holder)) rebuilt[k === oldKey ? newKey : k] = holder[k];
  for (const k of Object.keys(holder)) delete holder[k];
  Object.assign(holder, rebuilt);
  commitStructural(ev, node);
}
function commitValue(ev, node) {
  ev.dirty = true;
  bumpRev();
  try { ev.text = JSON.stringify(ev.obj, null, 2); } catch { /* ignore */ }
  ev.error = null;
  node.classList.add('dirty'); node.classList.remove('invalid');
  refreshHead(node, ev);
  updateSaveState();
}
function commitStructural(ev, node) {
  commitValue(ev, node);
  renderEditor(ev, node);
}

function handleTab(e, ta) {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = ta.selectionStart, en = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(en);
    ta.selectionStart = ta.selectionEnd = s + 2;
    ta.dispatchEvent(new Event('input')); // same dirty/validation path as typing
  }
}

/* ---------------- Event editing ---------------- */
function onEventEdit(ev, ta, node) {
  ev.text = ta.value;
  ev.dirty = true;
  bumpRev();
  try {
    ev.obj = JSON.parse(ta.value);
    ev.error = null;
    node.classList.remove('invalid');
  } catch (err) {
    ev.error = err.message;
    node.classList.add('invalid');
  }
  node.classList.add('dirty');
  // Refresh the head summary live (badge/summary) without full re-render.
  refreshHead(node, ev);
  updateSaveState();
}
function refreshHead(node, ev) {
  const head = node.querySelector('.event-head');
  if (!head || !ev.obj) return;
  const type = ev.obj.type || '?';
  const badge = head.querySelector('.ev-badge');
  const st = typeStyle(type);
  badge.textContent = type; badge.style.background = st.bg; badge.style.color = st.fg;
  const sum = head.querySelector('.ev-summary');
  if (sum) sum.textContent = summarize(ev.obj).replace(/\s+/g, ' ').slice(0, 300);
  if (!head.querySelector('.ev-dirty-dot')) {
    const dot = el('span', 'ev-dirty-dot');
    head.insertBefore(dot, head.querySelector('.ev-time') || null);
  }
}
function moveEvent(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= state.events.length) return;
  [state.events[i], state.events[j]] = [state.events[j], state.events[i]];
  markGlobalDirty();
  renderEvents();
}
function duplicateEvent(i) {
  const src = state.events[i];
  const copy = { uid: state.uidSeq++, obj: src.obj ? JSON.parse(JSON.stringify(src.obj)) : null,
    text: src.text, collapsed: true, dirty: true, error: src.error, editMode: src.editMode || 'form' };
  state.events.splice(i + 1, 0, copy);
  markGlobalDirty();
  renderEvents();
}
function deleteEvent(i) {
  const ev = state.events[i];
  const type = ev.obj ? ev.obj.type : 'invalid';
  if (!confirm(`Delete event ${i} (${type})?`)) return;
  removeEvents([ev]);
  renderEvents();
}

/* ---------------- Deleting ---------------- */
// Claude Code rebuilds a chat by walking parentUuid links back from the last
// line, so removing a line from the middle must point its children at its
// own parent, or everything before the gap silently drops out of the chat.
function removeEvents(list) {
  const gone = new Set(list);
  const parentOf = new Map();
  for (const ev of list) if (ev.obj && ev.obj.uuid) parentOf.set(ev.obj.uuid, ev.obj.parentUuid ?? null);
  const resolve = (u) => { const seen = new Set(); while (u && parentOf.has(u) && !seen.has(u)) { seen.add(u); u = parentOf.get(u); } return u ?? null; };
  state.events = state.events.filter((e) => !gone.has(e));
  for (const e of state.events) {
    const o = e.obj;
    if (!o) continue;
    let changed = false;
    for (const k of ['parentUuid', 'logicalParentUuid']) {
      if (o[k] && parentOf.has(o[k])) { o[k] = resolve(o[k]); changed = true; }
    }
    if (changed) markEventDirty(e);
  }
  markGlobalDirty();
}
// Remove one content block. A tool call and its result only make sense as a
// pair (the API rejects one without the other), so they go together. An
// event left with no content goes too.
function deleteBlock(ev, b) {
  const pairId = b.type === 'tool_use' ? b.id : b.type === 'tool_result' ? b.tool_use_id : null;
  // Half of a pair can sit on another page; deleting only this half would
  // leave a chat the API rejects.
  if (pairId && state.win && state.win.windowed) {
    const has = (type, key) => state.events.some((e) => {
      const c = e.obj && e.obj.message && e.obj.message.content;
      return Array.isArray(c) && c.some((x) => x && x.type === type && x[key] === pairId);
    });
    const { start, end, total } = state.win;
    if ((start > 0 && !has('tool_use', 'id')) || (end < total && !has('tool_result', 'tool_use_id'))) {
      toast('The other half of this tool call is on another page, so it can\'t be deleted from here.', 'err');
      return;
    }
  }
  const emptied = [];
  const strip = (e, pred) => {
    const c = e.obj && e.obj.message && e.obj.message.content;
    if (!Array.isArray(c)) return;
    const next = c.filter((x) => !pred(x));
    if (next.length === c.length) return;
    e.obj.message.content = next;
    if (next.length) markEventDirty(e); else emptied.push(e);
  };
  if (!Array.isArray(ev.obj.message.content)) emptied.push(ev);
  else strip(ev, (x) => x === b);
  if (pairId) {
    for (const e of state.events) strip(e, (x) => x && ((x.type === 'tool_use' && x.id === pairId) || (x.type === 'tool_result' && x.tool_use_id === pairId)));
  }
  if (emptied.length) removeEvents(emptied); else markGlobalDirty();
  renderView();
  toast(pairId ? 'Deleted the tool call and its result. Save to keep it.' : 'Deleted. Save to keep it.', 'ok');
}
// Delete an event and everything after it: rewind the chat to just before it.
function deleteFrom(ev) {
  const w = state.win;
  if (w && w.windowed && w.end < w.total) {
    toast('This chat is too big to load whole. Go to its last page first, then delete from there.', 'err');
    return;
  }
  const i = state.events.indexOf(ev);
  if (i < 0) return;
  const n = state.events.length - i;
  if (!confirm(`Delete this and the ${n - 1} line${n === 2 ? '' : 's'} after it? Nothing changes on disk until you save.`)) return;
  state.events = state.events.slice(0, i);
  markGlobalDirty();
  renderView();
  toast(`Deleted ${n} line${n === 1 ? '' : 's'}. Save to keep it.`, 'ok');
}
function blockActions(ev, b) {
  const bar = el('div', 'blk-actions');
  const del = el('button', 'blk-btn', 'Delete');
  del.title = b.type === 'tool_use' || b.type === 'tool_result' ? 'Delete this tool call and its result' : 'Delete this message';
  del.onclick = (e) => { e.stopPropagation(); e.preventDefault(); deleteBlock(ev, b); };
  const from = el('button', 'blk-btn', 'Delete from here');
  from.title = 'Delete this and everything after it';
  from.onclick = (e) => { e.stopPropagation(); e.preventDefault(); deleteFrom(ev); };
  bar.append(del, from);
  return bar;
}
function addEvent() {
  const template = state.currentSession
    ? { type: 'user', sessionId: state.currentSession.id, uuid: crypto.randomUUID ? crypto.randomUUID() : undefined,
        timestamp: new Date().toISOString(), message: { role: 'user', content: '' } }
    : { type: 'user', message: { role: 'user', content: '' } };
  state.events.push({ uid: state.uidSeq++, obj: template,
    text: JSON.stringify(template, null, 2), collapsed: false, dirty: true, error: null, editMode: 'form' });
  markGlobalDirty();
  renderEvents();
  $('events').lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
function markGlobalDirty() {
  // Touch a flag so Save enables even if individual dirtiness is ambiguous.
  state._structurallyDirty = true;
  bumpRev();
  updateSaveState();
}

/* ---------------- Save state ---------------- */
function isDirty() {
  return state.textDirty || state._structurallyDirty || liveDrafts() > 0 || state.events.some((e) => e.dirty);
}
function hasErrors() {
  if (state.editorView === 'file') return !!fileTextError();
  return state.events.some((e) => e.error) || liveDrafts() > 0;
}
function updateSaveState() {
  const dirty = isDirty();
  const btn = $('btn-save');
  btn.disabled = !dirty || hasErrors();
  const actions = $('topbar-actions');
  actions.innerHTML = '';
  if (dirty) {
    actions.appendChild(el('span', 'dirty-dot'));
    actions.appendChild(el('span', 'save-hint',
      hasErrors() ? 'Fix invalid content to save' : 'Unsaved changes'));
  } else if (state.doc) {
    actions.appendChild(el('span', 'save-hint', 'Saved'));
  }
}

/* ---------------- Save ---------------- */
// In a windowed (huge) session only the loaded slice is sent; the server
// splices it back into the file in place of lines [start, end).
function rangePart() {
  const w = state.win;
  return w && w.windowed ? { range: { start: w.start, end: w.end } } : {};
}
async function save() {
  if (state.editorView === 'file') {
    if (fileTextError()) { toast('Invalid JSON.', 'err'); return; }
    return putPlain($('file-editor').value);
  }
  if (state.editorView === 'raw') return saveRaw();
  if (hasErrors()) { toast('Some events are invalid JSON.', 'err'); return; }
  const events = state.events.map((e) => e.obj);
  await doSave({ events, expectedMtime: state.sessionMeta.mtime, base: baseOf(), ...rangePart() }, events.length);
}
async function saveRaw() {
  const raw = $('raw-editor').value;
  const count = raw.split('\n').filter((l) => l.trim()).length;
  await doSave({ raw, expectedMtime: state.sessionMeta.mtime, base: baseOf(), ...rangePart() }, count);
}
// What the page loaded, so the server can tell "Claude added lines since"
// (safe to merge) from "someone rewrote the file" (refuse).
function baseOf() {
  const m = state.sessionMeta;
  return m && m.hash ? { size: m.size, hash: m.hash } : undefined;
}
async function doSave(payload, count) {
  const btn = $('btn-save');
  btn.disabled = true; btn.textContent = 'Saving…';
  state.saving = true;
  // What this save wrote. Edits made while it's in flight weren't sent, so
  // they must stay unsaved; a different file or window must stay untouched.
  const doc = state.doc, meta = state.sessionMeta, win = state.win, rev = state.editRev;
  try {
    const data = await api(relUrl('/api/jsonl'),
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const kind = data.t3 && (data.t3.error || (data.t3.claude && data.t3.claude.error)) ? 'err' : 'ok';
    if (doc !== state.doc) { toast(t3SaveMessage(data.t3, data.merged), kind); return; }
    const editedMeanwhile = rev !== state.editRev;
    if (data.merged && editedMeanwhile) {
      // The file now holds the sent edits plus Claude's new lines; the page
      // holds neither those lines nor a matching base. Keep the old mtime so
      // saving again is refused instead of dropping Claude's lines.
      state.stale = 'conflict'; state.staleAt = null;
      renderStale();
      toast(t3SaveMessage(data.t3, data.merged) + ' Your later edits were not saved: copy them, then reload.', 'err');
      return;
    }
    meta.mtime = data.mtime;
    meta.size = data.size;
    meta.hash = data.hash;
    state.stale = null; state.staleAt = null;
    renderStale();
    if (data.merged) {
      // New lines from Claude were kept after the edits; show them.
      state.events.forEach((e) => (e.dirty = false));
      state._structurallyDirty = false;
      toast(t3SaveMessage(data.t3, data.merged), kind);
      await loadJsonlWindow(sameWindow());
      refreshFiles().then(renderFileBar);
      return;
    }
    if (win && win === state.win) {
      const delta = count - (win.end - win.start);
      win.end = win.start + count;
      win.total += delta;
      renderPager();
    }
    if (!editedMeanwhile) {
      state.events.forEach((e) => (e.dirty = false));
      state._structurallyDirty = false;
    }
    toast(t3SaveMessage(data.t3), kind);
    if (state.editorView === 'raw' && !editedMeanwhile) await loadJsonlWindow(sameWindow());
    else if (state.editorView !== 'raw') renderView();
    updateSaveState();
    refreshFiles().then(renderFileBar);
  } catch (e) {
    if (String(e.message).includes('changed on disk') && doc === state.doc) {
      state.stale = 'conflict';
      renderStale();
      toast('Not saved: the file was changed by something else since you opened it.', 'err');
    } else toast('Save failed: ' + e.message, 'err');
  } finally {
    state.saving = false;
    btn.textContent = 'Save';
    updateSaveState();
  }
}

async function reloadSession(silent) {
  if (!state.doc) return;
  if (!silent && isDirty() && !confirm('Discard unsaved changes and reload?')) return;
  state.textDirty = false;
  if (state.doc.kind === 'jsonl') await loadJsonlWindow(sameWindow());
  else await loadPlainFile();
  if (!silent) toast('Reloaded', 'ok');
}

/* ---------------- T3 Code ---------------- */
// Sessions T3 Code started have a second copy of the chat in T3's database.
// The server mirrors assistant-text edits into it on save (see syncToT3).
function renderT3Chip() {
  const c = $('t3-chip');
  if (!c) return;
  c.hidden = !state.t3;
  const who = state.t3 && state.t3.driver === 'antigravity' ? 'Antigravity' : 'Claude';
  if (state.t3) c.title = `T3 Code started this chat. Saving also updates the replies T3 shows, and restarts its ${who} so it reads your edits.`;
}
function t3SaveMessage(t3, merged) {
  const parts = ['Saved.'];
  if (merged > 0) parts.push(`Kept ${merged} new line${merged === 1 ? '' : 's'} that arrived while you were editing.`);
  if (!t3 || t3.skipped) return parts.join(' ');
  if (t3.error) return parts.join(' ') + ' T3 Code wasn\'t updated: ' + t3.error;
  if (t3.removed) parts.push(`Removed ${t3.removed} repl${t3.removed === 1 ? 'y' : 'ies'} from T3 Code.`);
  if (t3.updated) parts.push(`Updated ${t3.updated} repl${t3.updated === 1 ? 'y' : 'ies'} in T3 Code; reopen the chat there to see ${t3.updated === 1 ? 'it' : 'them'}.`);
  const who = t3.driver === 'antigravity' ? 'Antigravity' : 'Claude';
  const c = t3.claude;
  if (c === 'restarted') parts.push(`Asked ${who} for this chat to stop, so T3 starts it fresh with your edits on the next message.`);
  else if (c === 'busy') parts.push(`${who} is mid-reply in T3, so it still has the old chat loaded. T3 picks up your edits the next time ${who} restarts; to force that now, wait for the reply to finish, then edit and save again.`);
  else if (c === 'not running') parts.push(`${who} isn't running for this chat, so it reads your edits when it next starts.`);
  else if (c === 'unsupported') parts.push(`Couldn't restart ${who} from here; it picks up your edits the next time it restarts.`);
  else if (c && typeof c === 'object' && c.error) parts.push(`Couldn't restart ${who} (${c.error}); it picks up your edits the next time it restarts.`);
  return parts.join(' ');
}

/* ---------------- Live refresh ---------------- */
// Every couple of seconds, check whether the open file changed on disk
// (Claude replying, another editor). With no unsaved edits it reloads in
// place, keeping the scroll position. With edits it shows a banner instead:
// if Claude only added lines, Save keeps them; otherwise it's a real conflict.
const POLL_MS = 2000;
let pollBusy = false;
async function pollOpenFile() {
  if (pollBusy || document.hidden || !state.doc || !state.sessionMeta || !state.currentProject) return;
  if (state.saving) return;
  const doc = state.doc;
  const m = state.sessionMeta;
  pollBusy = true;
  try {
    // Once a change has been judged, only ask again if the file moves on
    // (the append check reads the file, which is slow for huge sessions).
    const judged = state.stale && state.staleAt;
    const q = m.hash && !judged ? `?mtime=${m.mtime}&size=${m.size}&hash=${m.hash}` : '';
    const st = await api(relUrl('/api/stat') + q);
    if (judged && st.exists && `${st.mtime}:${st.size}` === state.staleAt) {
      // Held back only because a field had focus: refresh now that it doesn't.
      if (doc === state.doc && m === state.sessionMeta && !isDirty() && !editingNow()) return liveReload();
      return;
    }
    if (judged && st.exists) { state.staleAt = null; return; } // moved on: judge again next tick
    if (doc !== state.doc || m !== state.sessionMeta) return;
    if (!st.exists) { state.stale = 'gone'; renderStale(); return; }
    if (Math.abs(st.mtime - m.mtime) <= 1 && st.size === m.size) {
      if (state.stale) { state.stale = null; state.staleAt = null; renderStale(); }
      return;
    }
    if (!isDirty() && !editingNow()) return liveReload();
    state.stale = st.appendOnly ? 'appended' : 'conflict';
    state.staleAt = `${st.mtime}:${st.size}`;
    renderStale();
  } catch { /* offline for a moment; try again next tick */ } finally { pollBusy = false; }
}
// Someone is typing in a field right now: don't yank it away mid-word.
function editingNow() {
  const a = document.activeElement;
  return !!a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && $('content').contains(a);
}
async function liveReload() {
  const box = state.editorView === 'chat' ? $('chat') : state.editorView === 'structured' ? $('events') : null;
  const atBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const top = box ? box.scrollTop : 0;
  const open = new Set(state.events.filter((e) => !e.collapsed).map((e) => e.obj && e.obj.uuid).filter(Boolean));
  if (state.doc.kind === 'jsonl') {
    const wasRaw = state.editorView === 'raw';
    const rev = state.editRev;
    if (wasRaw) state.editorView = prefGet('view', 'chat') === 'chat' ? 'chat' : 'structured';
    // Reading the latest messages: follow new ones. Otherwise stay put.
    const w = state.win;
    await loadJsonlWindow(atBottom && w && w.end >= w.total ? 'end' : sameWindow(), false, true);
    if (wasRaw && rev !== state.editRev) { state.editorView = 'raw'; syncViewToggle(); } // typed in Raw meanwhile: keep it
    else if (wasRaw) switchView('raw');
    for (const e of state.events) if (e.obj && open.has(e.obj.uuid)) e.collapsed = false;
    if (open.size) renderView();
  } else if (state.editorView === 'file') await loadPlainFile();
  if (box) box.scrollTop = atBottom ? box.scrollHeight : top;
  refreshFiles().then(renderFileBar);
}
function renderStale() {
  const b = $('stale-bar');
  b.innerHTML = '';
  b.hidden = !state.stale;
  if (!state.stale) return;
  const msg = {
    appended: 'Claude added to this chat while you were editing. Saving keeps your edits and the new messages.',
    conflict: 'This file was changed by something else while you were editing. Saving now would fail.',
    gone: 'This file was deleted from disk.',
  }[state.stale];
  b.className = 'stale-bar ' + state.stale;
  b.appendChild(el('span', null, msg));
  if (state.stale !== 'gone') {
    const r = el('button', 'btn small', 'Discard my edits and reload');
    r.onclick = () => reloadSession(false);
    b.appendChild(r);
  }
}

/* ---------------- Chat view ---------------- */
// The session as a conversation. The detail slider picks how much of it to
// show; every message, tool call and result is edited in place, straight
// into the event's object, and saved with the rest.
const DETAIL_LEVELS = ['Messages', '+ Tools', '+ Thinking', '+ System', 'Everything'];
const QUIET_TYPES = new Set(['system', 'attachment', 'summary', 'custom-title', 'ai-title', 'agent-name',
  'mode', 'permission-mode', 'pr-link', 'last-prompt']);

function prefGet(k, d) { try { const v = localStorage.getItem('lob.' + k); return v == null ? d : v; } catch { return d; } }
function prefSet(k, v) { try { localStorage.setItem('lob.' + k, String(v)); } catch { /* private window */ } }

function blocksOf(obj) {
  const c = obj && obj.message && obj.message.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }]; // stand-in block; blockSetter writes it back
  return Array.isArray(c) ? c : [];
}
// The lowest detail level at which an event shows up in the chat.
function blockLevel(b) {
  if (!b) return 4;
  if (b.type === 'text') return 0;
  if (b.type === 'tool_use' || b.type === 'tool_result' || b.type === 'image' || b.type === 'document') return 1;
  if (b.type === 'thinking' || b.type === 'redacted_thinking') return 2;
  return 3;
}
function chatLevel(obj) {
  if (!obj || typeof obj !== 'object') return 4;
  if ((obj.type === 'user' || obj.type === 'assistant') && obj.message) {
    if (obj.isMeta || obj.isCompactSummary) return 3;
    const bs = blocksOf(obj);
    if (!bs.length) return 3;
    return Math.min(...bs.map(blockLevel));
  }
  return QUIET_TYPES.has(obj.type) ? 3 : 4;
}
function syncDetail() {
  const v = state.editorView === 'chat' ? 'chat' : 'structured';
  $('detail').value = state.detail[v];
  $('detail-label').textContent = DETAIL_LEVELS[state.detail[v]];
}
function renderView() {
  if (state.editorView === 'chat') renderChat();
  else if (state.editorView === 'structured') renderEvents();
}

function markEventDirty(ev) {
  ev.dirty = true;
  bumpRev();
  try { ev.text = JSON.stringify(ev.obj, null, 2); } catch { /* keep */ }
  ev._built = false; // rebuild its Events-view editor next time
  updateSaveState();
}

// Chat edits whose text set() rejected (tool input that isn't valid JSON),
// keyed by block: { ev, text }. They block Save and survive re-renders until
// fixed or dropped with Escape.
const chatDrafts = new Map();
function liveDrafts() {
  for (const [b, d] of chatDrafts) if (!state.events.includes(d.ev) || !blocksOf(d.ev.obj).includes(b)) chatDrafts.delete(b);
  return chatDrafts.size;
}

// Click-to-edit text. get() reads the current value; set(v) writes it back
// and returns false to reject it. draftKey keeps a rejected draft around.
function editableText(cls, get, set, ev, draftKey) {
  const box = el('div', 'ce ' + cls);
  const show = () => {
    box.innerHTML = '';
    const v = get();
    box.appendChild(el('div', 'ce-text', v === '' ? '(empty)' : v));
    box.classList.toggle('empty', v === '');
    box.tabIndex = 0; box.setAttribute('role', 'button');
  };
  const edit = (text, focus) => {
    const ta = el('textarea', 'ce-input');
    ta.value = text; ta.spellcheck = false;
    box.innerHTML = '';
    box.removeAttribute('role'); box.removeAttribute('tabindex');
    box.appendChild(ta);
    requestAnimationFrame(() => autosize(ta));
    if (focus) ta.focus();
    ta.oninput = () => {
      autosize(ta);
      const ok = set(ta.value) !== false;
      box.classList.toggle('bad', !ok);
      if (draftKey) { if (ok) chatDrafts.delete(draftKey); else chatDrafts.set(draftKey, { ev, text: ta.value }); }
      if (ok) { markEventDirty(ev); box.classList.add('dirty'); } else { bumpRev(); updateSaveState(); }
    };
    ta.onkeydown = (e) => {
      if (e.key !== 'Escape') return handleTab(e, ta);
      if (box.classList.contains('bad')) { // drop the broken draft, back to the last valid value
        chatDrafts.delete(draftKey); box.classList.remove('bad'); updateSaveState(); show(); box.focus();
      } else ta.blur();
    };
    ta.onblur = () => { if (!box.classList.contains('bad')) show(); };
  };
  show();
  box.title = 'Click or press Enter to edit';
  box.onclick = () => { if (!box.querySelector('textarea')) edit(get(), true); };
  box.onkeydown = (e) => {
    if (e.target === box && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); box.onclick(); }
  };
  if (draftKey && chatDrafts.has(draftKey)) { box.classList.add('bad'); edit(chatDrafts.get(draftKey).text, false); }
  if (ev.dirty) box.classList.add('dirty');
  return box;
}

function blockSetter(ev, b) {
  return (v) => {
    b.text = v;
    // String content was shown through a stand-in block: write the string.
    if (typeof ev.obj.message.content === 'string') ev.obj.message.content = v;
  };
}

function toolSummary(b) {
  const i = b.input || {};
  const pick = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt || '';
  return String(pick).replace(/\s+/g, ' ').slice(0, 160);
}
function resultText(b) {
  const c = b.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && x.type === 'text' ? x.text : x && x.type ? `[${x.type}]` : '')).join('\n');
  return '';
}

function renderChat() {
  const wrap = $('chat');
  const scroll = wrap.scrollTop;
  wrap.innerHTML = '';
  const max = state.detail.chat;
  const f = state.filter2 ? state.filter2.toLowerCase() : '';
  const col = el('div', 'chat-col');
  let shown = 0;
  state.events.forEach((ev, i) => {
    const o = ev.obj;
    const lvl = chatLevel(o);
    if (lvl > max) return;
    if (f && !(ev.text || '').toLowerCase().includes(f)) return;
    const idx = (state.win ? state.win.start : 0) + i;
    if (!o || !((o.type === 'user' || o.type === 'assistant') && o.message) || lvl >= 3) {
      if (lvl > max) return;
      col.appendChild(chatMeta(ev, i, idx));
      shown++;
      return;
    }
    const role = o.type;
    for (const b of blocksOf(o)) {
      if (!b || typeof b !== 'object' || blockLevel(b) > max) continue;
      const node = chatBlock(ev, b, role);
      if (node) { node.dataset.idx = idx; col.appendChild(node); shown++; }
    }
  });
  if (!shown) col.appendChild(el('div', 'loading', f ? 'Nothing in the chat matches.' : 'No messages at this detail level. Drag the slider right.'));
  wrap.appendChild(col);
  wrap.scrollTop = scroll;
  const msgs = state.events.filter((e) => chatLevel(e.obj) === 0).length;
  $('event-count').textContent = `${msgs} message${msgs === 1 ? '' : 's'} · ${state.events.length} events`;
}

function chatBlock(ev, b, role) {
  const side = role === 'user' ? 'me' : 'them';
  if (b.type === 'text') {
    const row = el('div', 'msg ' + side + (ev.obj.isSidechain ? ' side' : ''));
    row.appendChild(editableText('bubble', () => b.text || '', blockSetter(ev, b), ev));
    const foot = el('div', 'msg-foot');
    const ts = ev.obj.timestamp;
    if (ts) foot.appendChild(el('span', 'msg-time', fmtTime(ts)));
    foot.appendChild(blockActions(ev, b));
    row.appendChild(foot);
    return row;
  }
  if (b.type === 'thinking') {
    const d = el('details', 'tool thinking');
    const sum = el('summary');
    sum.appendChild(el('span', 'tool-arg', 'Thinking'));
    sum.appendChild(blockActions(ev, b));
    d.appendChild(sum);
    d.appendChild(editableText('tool-body', () => b.thinking || '', (v) => { b.thinking = v; }, ev));
    return d;
  }
  if (b.type === 'redacted_thinking') { const d = el('div', 'tool thinking flat', 'Thinking (redacted)'); d.appendChild(blockActions(ev, b)); return d; }
  if (b.type === 'tool_use') {
    const d = el('details', 'tool');
    const sum = el('summary');
    sum.appendChild(el('span', 'tool-name', b.name || 'tool'));
    sum.appendChild(el('span', 'tool-arg', toolSummary(b)));
    sum.appendChild(blockActions(ev, b));
    d.appendChild(sum);
    if (chatDrafts.has(b)) d.open = true; // keep an unfinished edit in view
    d.appendChild(editableText('tool-body mono', () => JSON.stringify(b.input ?? {}, null, 2), (v) => {
      try { b.input = JSON.parse(v); } catch { return false; }
    }, ev, b));
    return d;
  }
  if (b.type === 'tool_result') {
    const d = el('details', 'tool result' + (b.is_error ? ' error' : ''));
    const text = resultText(b);
    const sum = el('summary');
    sum.appendChild(el('span', 'tool-name', b.is_error ? 'error' : 'result'));
    sum.appendChild(el('span', 'tool-arg', text.replace(/\s+/g, ' ').slice(0, 160) || '(empty)'));
    sum.appendChild(blockActions(ev, b));
    d.appendChild(sum);
    const editable = typeof b.content === 'string' ||
      (Array.isArray(b.content) && b.content.filter((x) => x && x.type === 'text').length === 1 && b.content.every((x) => x && x.type === 'text'));
    if (editable) {
      d.appendChild(editableText('tool-body mono', () => resultText(b), (v) => {
        if (typeof b.content === 'string') b.content = v; else b.content[0].text = v;
      }, ev));
    } else d.appendChild(el('div', 'tool-body mono', text || '(not text; edit it in Events)'));
    return d;
  }
  const flat = el('div', 'tool flat');
  flat.appendChild(el('span', 'tool-arg', b.type === 'image' ? 'Image' : b.type === 'document' ? 'Document' : `[${b.type}]`));
  flat.appendChild(blockActions(ev, b));
  return flat;
}

// A one-line marker for everything that isn't a message. Clicking it opens
// the event in the Events view.
function chatMeta(ev, i, idx) {
  const o = ev.obj;
  const type = o ? o.type || '?' : 'invalid';
  const row = el('div', 'meta-line' + (ev.dirty ? ' dirty' : ''));
  const badge = el('span', 'meta-type', type);
  badge.style.color = typeStyle(type).fg;
  row.appendChild(badge);
  row.appendChild(el('span', 'meta-text', (o ? summarize(o) : ev.error || '').replace(/\s+/g, ' ').slice(0, 200)));
  row.title = 'Open in the Events view';
  row.onclick = () => openInEvents(ev);
  const del = el('button', 'blk-btn', 'Delete');
  del.onclick = (e) => { e.stopPropagation(); removeEvents([ev]); renderView(); toast('Deleted. Save to keep it.', 'ok'); };
  const bar = el('div', 'blk-actions'); bar.appendChild(del);
  row.appendChild(bar);
  return row;
}
function openInEvents(ev) {
  state.detail.structured = 4;
  state.filter2 = ''; $('event-filter').value = '';
  switchView('structured');
  ev.collapsed = false;
  renderEvents();
  if (ev._node) {
    if (!ev._built) { renderEditor(ev, ev._node); ev._built = true; }
    ev._node.scrollIntoView({ block: 'center' });
  }
}

/* ---------------- Raw view ---------------- */
function syncViewToggle() {
  const v = state.editorView;
  $('view-chat').classList.toggle('active', v === 'chat');
  $('view-structured').classList.toggle('active', v === 'structured');
  $('view-raw').classList.toggle('active', v === 'raw');
  $('view-toggle').hidden = v === 'file';
  $('chat').hidden = v !== 'chat';
  $('detail-wrap').hidden = v !== 'chat' && v !== 'structured';
  if (v === 'chat' || v === 'structured') syncDetail();
  $('events').hidden = v !== 'structured';
  $('raw-view').hidden = v !== 'raw';
  $('file-view').hidden = v !== 'file';
  $('btn-add').style.display = v === 'structured' ? '' : 'none';
  $('event-filter').style.display = v === 'structured' || v === 'chat' ? '' : 'none';
  $('event-filter').placeholder = v === 'chat' ? 'Search the chat…' : 'Filter events by type or text…';
  $('event-count').hidden = v === 'file';
  $('doc-info').hidden = v !== 'file';
  if (v === 'file') $('pager').hidden = true; else renderPager();
}
function switchView(v) {
  if (v === state.editorView) return;
  if (v !== 'raw') prefSet('view', v);
  if (v !== 'raw' && state.editorView !== 'raw') {
    state.editorView = v;
    syncViewToggle();
    renderView();
    return;
  }
  if (v === 'raw') {
    if (liveDrafts()) { toast('Fix or drop (Escape) the invalid tool input first.', 'err'); return; }
    // Build raw text from current events.
    const lines = state.events.map((e) => {
      if (e.obj != null) return JSON.stringify(e.obj);
      return e.text.replace(/\n/g, ' '); // keep invalid line as-is on one line
    });
    $('raw-editor').value = lines.join('\n') + '\n';
    validateRaw();
  } else {
    // Parse raw text back into events.
    if (!parseRawIntoEvents()) {
      toast('Raw JSONL has invalid lines — fix them before switching.', 'err');
      return;
    }
  }
  state.editorView = v;
  syncViewToggle();
  if (v !== 'raw') renderView();
}
function parseRawIntoEvents() {
  const lines = $('raw-editor').value.split('\n');
  const evs = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      evs.push({ uid: state.uidSeq++, obj, text: JSON.stringify(obj, null, 2),
        collapsed: true, dirty: true, error: null, editMode: 'form' });
    } catch { return false; }
  }
  state.events = evs;
  state._structurallyDirty = true;
  return true;
}
function validateRaw() {
  const lines = $('raw-editor').value.split('\n');
  let bad = 0, count = 0;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    count++;
    try { JSON.parse(t); } catch { bad++; }
  }
  const s = $('raw-status');
  if (bad) { s.textContent = `⚠ ${bad} invalid line(s) of ${count}`; s.className = 'raw-status err'; }
  else { s.textContent = `✓ ${count} valid events`; s.className = 'raw-status ok'; }
  $('btn-save').disabled = bad > 0;
}

/* ---------------- Breadcrumb ---------------- */
function renderBreadcrumb() {
  const bc = $('breadcrumb');
  bc.innerHTML = '';
  const root = el('span', 'crumb link', DESKTOP ? machineLabel() : 'Claude Lobotomy');
  root.title = '~/.claude/projects';
  root.onclick = () => { if (!confirmDiscard()) return; state.currentProject = null; showEmpty(); renderBreadcrumb(); loadHome(); };
  bc.appendChild(root);
  if (state.currentProject) {
    bc.appendChild(el('span', 'sep', '/'));
    const pc = el('span', 'crumb link', state.currentProject.displayPath);
    pc.title = state.currentProject.name;
    pc.onclick = () => (state.currentProject.t3 ? loadHome() : openProject(state.currentProject));
    bc.appendChild(pc);
  }
  if (state.doc) {
    const rel = state.doc.rel.slice();
    const s = state.currentSession;
    const name = s && (s.title || cleanPrompt(s.firstPrompt));
    if (s) rel[0] = rel[0].replace(s.id + '.jsonl', name || s.id.slice(0, 8) + '…').replace(s.id, name || s.id.slice(0, 8) + '…');
    bc.appendChild(el('span', 'sep', '/'));
    const c = el('span', 'crumb' + (name ? '' : ' mono'), rel.join('/'));
    c.title = state.doc.rel.join('/');
    bc.appendChild(c);
  }
}
function showEmpty() {
  state.currentSession = null;
  state.doc = null;
  state.events = [];
  chatDrafts.clear();
  state.textDirty = false;
  state._structurallyDirty = false;
  $('editor').hidden = true;
  $('empty-state').hidden = false;
  updateSaveState();
}

/* ---------------- Wire up ---------------- */
function init() {
  $('side-back').onclick = () => { state.filter = ''; $('side-filter').value = ''; loadHome(); };
  $('side-filter').oninput = (e) => {
    state.filter = e.target.value;
    if (state.view === 't3') renderT3Home();
    else if (state.view === 'projects') renderProjects(); else renderSessions();
  };
  $('event-filter').oninput = (e) => { state.filter2 = e.target.value; renderView(); };
  $('btn-save').onclick = save;
  $('btn-reload').onclick = () => reloadSession(false);
  $('btn-add').onclick = addEvent;
  $('view-chat').onclick = () => switchView('chat');
  $('view-structured').onclick = () => switchView('structured');
  state.detail.chat = Number(prefGet('detail.chat', 1));
  $('detail').oninput = (e) => {
    const v = state.editorView === 'chat' ? 'chat' : 'structured';
    state.detail[v] = Number(e.target.value);
    prefSet('detail.' + v, state.detail[v]);
    syncDetail();
    renderView();
  };
  $('view-raw').onclick = () => switchView('raw');
  $('raw-editor').oninput = () => { state._structurallyDirty = true; bumpRev(); validateRaw(); };
  $('pg-prev').onclick = () => pageBy(-1);
  $('pg-next').onclick = () => pageBy(1);

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      if (!$('btn-save').disabled) save();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  renderBreadcrumb();
  if (DESKTOP) initDesktop(); else $('machine-bar').hidden = true;
  loadHome();
let t3PollBusy = false;
async function pollT3Home() {
  if (t3PollBusy || document.hidden || state.view !== 't3') return;
  const forMachine = state.machine;
  t3PollBusy = true;
  try {
    const data = await api(A('/api/t3'));
    if (forMachine !== state.machine || state.view !== 't3' || !data.available) return;
    const prev = state.t3home ? JSON.stringify(state.t3home) : '';
    const next = JSON.stringify(data.projects);
    if (prev !== next) {
      state.t3home = data.projects;
      renderT3Home();
    }
  } catch { /* offline or switching; try again next tick */ } finally { t3PollBusy = false; }
}

// Remote machines answer through a T3 terminal, so they're asked less often.
  let lastPoll = 0;
  let lastT3Poll = 0;
  setInterval(() => {
    const now = Date.now();
    const every = state.machine === 'local' ? POLL_MS : POLL_MS * 3;
    if (now - lastPoll >= every - 100) {
      lastPoll = now;
      pollOpenFile();
    }
    const t3Every = state.machine === 'local' ? 4000 : 10000;
    if (now - lastT3Poll >= t3Every - 100) {
      lastT3Poll = now;
      pollT3Home();
    }
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollOpenFile(); pollT3Home(); } });
  window.addEventListener('focus', () => { pollOpenFile(); pollT3Home(); });
}

/* ---------------- Desktop: machines + T3 Connect ---------------- */
state.machines = [];
function machineLabel(id = state.machine) {
  const m = state.machines.find((x) => x.id === id);
  return m ? m.label : (id === 'local' ? 'This computer' : id);
}
function initDesktop() {
  $('machine-bar').hidden = false;
  $('machine-btn').onclick = () => openMachines();
  window.lobotomy.onMachines((list) => { state.machines = list; renderMachineBtn(); if (!$('machines-modal').hidden) renderMachines(); });
  window.lobotomy.machines().then((list) => { state.machines = list; renderMachineBtn(); }).catch(() => {});
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('machines-modal').hidden) closeMachines(); });
  $('machines-modal').onclick = (e) => { if (e.target === $('machines-modal')) closeMachines(); };
}
function renderMachineBtn() {
  const m = state.machines.find((x) => x.id === state.machine) || { label: machineLabel(), kind: 'local', status: 'ready' };
  const b = $('machine-btn');
  b.innerHTML = '';
  b.appendChild(el('span', 'mdot ' + dotClass(m)));
  b.appendChild(el('span', 'mname', m.kind === 'local' ? `${m.label} (this computer)` : m.label));
  b.appendChild(el('span', 'mcaret', '▾'));
  b.title = m.kind === 'local' ? 'Editing files on this computer' : `Editing files on ${m.label} through T3`;
  renderBreadcrumb(); // its root label is the machine name, known only once the list loads
}
function dotClass(m) {
  if (m.kind === 'local' || m.status === 'ready') return 'on';
  if (m.status === 'connecting' || m.status === 'starting helper') return 'busy';
  if (m.online === false) return 'off';
  return 'idle';
}
// Returns false when the user kept their unsaved edits instead.
function switchMachine(id) {
  if (id === state.machine) { closeMachines(); return true; }
  if (!confirmDiscard()) return false;
  state.machine = id;
  state.currentProject = null;
  state.filter = '';
  $('side-filter').value = '';
  showEmpty();
  renderMachineBtn();
  renderBreadcrumb();
  closeMachines();
  loadHome();
  return true;
}
async function openMachines() {
  $('machines-modal').hidden = false;
  renderMachines();
  try { state.account = await window.lobotomy.account(); } catch { state.account = { signedIn: false }; }
  renderMachines();
  try { state.machines = await window.lobotomy.machines(); } catch (e) { state.machinesError = e.message; }
  renderMachines();
}
function closeMachines() { $('machines-modal').hidden = true; state.signin = null; }

function renderMachines() {
  const box = $('machines-body');
  box.innerHTML = '';
  const acct = state.account;

  // Machine list
  const list = el('div', 'mlist');
  for (const m of state.machines) {
    const row = el('div', 'mrow' + (m.id === state.machine ? ' active' : ''));
    row.appendChild(el('span', 'mdot ' + dotClass(m)));
    const txt = el('div', 'mtext');
    txt.appendChild(el('div', 'mtitle', m.label));
    const sub = m.kind === 'local' ? 'This computer'
      : m.status === 'ready' ? 'Connected'
      : m.status === 'connecting' || m.status === 'starting helper' ? 'Connecting…'
      : m.online === false ? 'Offline'
      : m.kind === 'paired' ? 'Paired by link' : 'T3 Connect';
    txt.appendChild(el('div', 'msub', sub));
    row.appendChild(txt);
    if (m.kind !== 'local' && m.status === 'ready') {
      const d = el('button', 'btn ghost small', 'Disconnect');
      d.onclick = (e) => { e.stopPropagation(); window.lobotomy.disconnect(m.id); };
      row.appendChild(d);
    }
    if (m.kind === 'paired') {
      const f = el('button', 'btn ghost small danger', 'Forget');
      f.onclick = (e) => { e.stopPropagation(); if (m.id === state.machine && !switchMachine('local')) return; window.lobotomy.forget(m.id); };
      row.appendChild(f);
    }
    row.onclick = () => switchMachine(m.id);
    row.tabIndex = 0; row.setAttribute('role', 'button');
    row.onkeydown = (e) => {
      if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); switchMachine(m.id); }
    };
    list.appendChild(row);
  }
  box.appendChild(list);
  if (state.machinesError) box.appendChild(el('div', 'merr', state.machinesError));

  // Account
  const sec = el('div', 'msection');
  if (!acct) {
    sec.appendChild(el('div', 'msub', 'Checking T3 Connect…'));
  } else if (acct.signedIn) {
    const r = el('div', 'macct');
    r.appendChild(el('span', null, 'T3 Connect: '));
    r.appendChild(el('strong', null, acct.email || 'signed in'));
    const so = el('button', 'btn ghost small', 'Sign out');
    so.onclick = async () => {
      if (state.machines.find((m) => m.id === state.machine && m.kind === 'connect') && !switchMachine('local')) return;
      await window.lobotomy.signOut().catch((e) => toast(e.message, 'err'));
      state.account = { signedIn: false }; renderMachines();
    };
    r.appendChild(so);
    sec.appendChild(r);
  } else {
    sec.appendChild(renderSignIn());
  }
  box.appendChild(sec);

  // Pairing link fallback
  const pair = el('details', 'mpair');
  pair.appendChild(el('summary', null, 'Or pair one machine with a link'));
  pair.appendChild(el('p', 'msub', 'Run  t3 pair  on that machine and paste the link it prints.'));
  const pr = el('div', 'mform');
  const inp = el('input', 'filter-input'); inp.placeholder = 'https://…/pair#token=…';
  const go = el('button', 'btn primary', 'Pair');
  go.onclick = async () => {
    go.disabled = true;
    try { state.machines = await window.lobotomy.pair(inp.value); inp.value = ''; toast('Paired', 'ok'); renderMachines(); }
    catch (e) { toast(e.message, 'err'); }
    finally { go.disabled = false; }
  };
  pr.append(inp, go);
  pair.appendChild(pr);
  box.appendChild(pair);
  box.appendChild(el('p', 'mnote',
    'Remote machines need T3 Code running and node on the PATH. Lobotomy runs a small helper there in a T3 terminal while you are connected.'));
}

function renderSignIn() {
  const s = state.signin || (state.signin = { step: 'email' });
  const wrap = el('div', 'msignin');
  wrap.appendChild(el('div', 'mhead', 'Sign in with T3 Connect to reach your other machines'));
  const formEl = el('form', 'mform');
  const btn = el('button', 'btn primary');
  btn.type = 'submit';
  const err = el('div', 'merr');
  const busy = async (fn) => {
    btn.disabled = true; err.textContent = '';
    try { await fn(); } catch (e) { err.textContent = e.message; }
    finally { btn.disabled = false; }
  };
  if (s.step === 'email') {
    const inp = el('input', 'filter-input'); inp.type = 'email'; inp.placeholder = 'you@example.com'; inp.required = true;
    inp.value = s.email || '';
    btn.textContent = 'Continue';
    formEl.append(inp, btn);
    formEl.onsubmit = (e) => { e.preventDefault(); busy(async () => {
      const r = await window.lobotomy.startSignIn(inp.value.trim());
      s.email = inp.value.trim(); s.hasPassword = r.hasPassword; s.hasEmailCode = r.hasEmailCode;
      if (r.hasEmailCode) { await window.lobotomy.sendEmailCode(); s.step = 'code'; }
      else if (r.hasPassword) s.step = 'password';
      else throw new Error('This account has no email-code or password sign-in.');
      renderMachines();
    }); };
    setTimeout(() => inp.focus(), 0);
  } else {
    const isCode = s.step === 'code';
    wrap.appendChild(el('div', 'msub', isCode ? `We emailed a code to ${s.email}.` : `Password for ${s.email}`));
    const inp = el('input', 'filter-input');
    if (isCode) { inp.inputMode = 'numeric'; inp.autocomplete = 'one-time-code'; inp.placeholder = '123456'; }
    else { inp.type = 'password'; inp.placeholder = 'Password'; }
    btn.textContent = 'Sign in';
    formEl.append(inp, btn);
    formEl.onsubmit = (e) => { e.preventDefault(); busy(async () => {
      state.machines = await window.lobotomy.finishSignIn(isCode ? { code: inp.value.trim() } : { password: inp.value });
      state.account = await window.lobotomy.account();
      state.signin = null;
      renderMachines();
      toast('Signed in', 'ok');
    }); };
    const alt = el('div', 'malt');
    if (isCode && s.hasPassword) { const a = el('button', 'linkbtn', 'Use password instead'); a.type = 'button'; a.onclick = () => { s.step = 'password'; renderMachines(); }; alt.appendChild(a); }
    if (!isCode && s.hasEmailCode) { const a = el('button', 'linkbtn', 'Email me a code instead'); a.type = 'button'; a.onclick = () => busy(async () => { await window.lobotomy.sendEmailCode(); s.step = 'code'; renderMachines(); }); alt.appendChild(a); }
    const back = el('button', 'linkbtn', 'Different email'); back.type = 'button'; back.onclick = () => { state.signin = { step: 'email', email: s.email }; renderMachines(); };
    alt.appendChild(back);
    wrap.appendChild(formEl);
    wrap.appendChild(alt);
    wrap.appendChild(err);
    setTimeout(() => inp.focus(), 0);
    return wrap;
  }
  wrap.appendChild(formEl);
  wrap.appendChild(err);
  return wrap;
}
init();
