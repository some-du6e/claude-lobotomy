'use strict';

// Claude Lobotomy desktop app.
//
// The window loads public/ from a custom lobotomy:// scheme. Requests to
// lobotomy://app/m/<machine>/api/... are answered here, in the main process:
//   machine "local"  -> core/lobotomy-core.js, in-process, on this computer
//   any other id     -> a RemoteMachine (T3 Connect + a helper in a T3 terminal)
// So the page uses one fetch() for every machine, and nothing listens on a port.

const { app, BrowserWindow, protocol, ipcMain, shell, safeStorage, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const core = require('../core/lobotomy-core');
const { Clerk, DpopKey, Relay, openRelaySession, openPairedSession, T3Error } = require('./t3');
const { RemoteMachine, MAX_BODY: REMOTE_MAX_BODY } = require('./remote');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'lobotomy', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: false } },
]);

// ---------- Encrypted settings (Clerk client, DPoP key, sessions) ----------

// Credentials are written to disk only when the OS can protect them. Without a
// keychain/keyring (or with Linux's basic_text backend, a hardcoded key) they
// stay in memory for this run, so the user signs in again next launch.
const SECRET_KEYS = ['clerkClient', 'dpopKey', 'sessions'];
function secureStorage() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform !== 'linux' || typeof safeStorage.getSelectedStorageBackend !== 'function') return true;
  return !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = {};
    this.secure = secureStorage();
    try {
      const raw = fs.readFileSync(file);
      const text = safeStorage.isEncryptionAvailable() && raw[0] !== 0x7b ? safeStorage.decryptString(raw) : raw.toString('utf8');
      this.data = JSON.parse(text);
    } catch { /* first run, or unreadable: start clean */ }
    // An older version may have written secrets unprotected: drop them from disk.
    if (!this.secure && SECRET_KEYS.some((k) => k in this.data)) { try { this.save(); } catch {} }
  }
  get(k) { return this.data[k]; }
  set(k, v) { this.data[k] = v; this.save(); }
  delete(k) { delete this.data[k]; this.save(); }
  save() {
    const data = { ...this.data };
    if (!this.secure) for (const k of SECRET_KEYS) delete data[k];
    const text = JSON.stringify(data);
    const out = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', out, { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
}

let store, clerk, keyP, relay;
const machines = new Map(); // id -> { id, label, kind, remote?, status }
let win;
let account = 0; // bumped on every sign-out, so late answers for the old account are dropped
let quitting = false; // set by Cmd+Q / app.quit(), read by the window's close guard
app.on('before-quit', () => { quitting = true; });

function key() { return keyP; }

// Sessions are cached in the store per environment and renewed through the
// relay (T3 Connect) a few minutes before they expire. Pairing sessions last
// 30 days and can't be renewed without a new link.
async function sessionFor(envId) {
  const sessions = store.get('sessions') || {};
  const s = sessions[envId];
  if (s && s.expiresAt - Date.now() > 180_000) return s;
  if (s && s.auth === 'bearer') throw new T3Error('The pairing for this machine expired. Pair it again.');
  const m = machines.get(envId);
  // Pairing sessions aren't kept on disk without OS encryption.
  if (!s && m && m.kind === 'paired' && !m.host) throw new T3Error('This pairing was not saved. Pair the machine again.');
  const gen = account;
  const fresh = await openRelaySession(relay, envId, m ? m.label : envId);
  if (gen !== account) throw new T3Error('Signed out of T3 Connect.');
  const latest = store.get('sessions') || {};
  latest[envId] = fresh;
  store.set('sessions', latest);
  return fresh;
}

function publicMachines() {
  return [...machines.values()].map(({ id, label, kind, status, online, host }) => ({ id, label, kind, status, online, host }));
}
function pushMachines() {
  if (win && !win.isDestroyed()) win.webContents.send('machines', publicMachines());
}

function remoteFor(id) {
  const m = machines.get(id);
  if (!m) throw new T3Error('Unknown machine');
  if (!m.remote) {
    m.remote = new RemoteMachine({
      label: m.label,
      key: key(),
      getSession: () => sessionFor(id),
      onStatus: (status) => { m.status = status; pushMachines(); },
    });
  }
  return m.remote;
}

async function refreshMachines() {
  machines.set('local', machines.get('local') || { id: 'local', label: require('os').hostname().replace(/\.local$/, ''), kind: 'local', status: 'ready', online: true });
  const paired = store.get('paired') || {};
  for (const [id, label] of Object.entries(paired)) {
    if (!machines.has(id)) machines.set(id, { id, label, kind: 'paired', status: 'idle', online: null });
  }
  if (clerk.signedIn) {
    const gen = account;
    try {
      const envs = await relay.listEnvironments();
      if (gen !== account) return publicMachines(); // signed out meanwhile
      for (const e of envs) {
        const m = machines.get(e.environmentId) || { id: e.environmentId, kind: 'connect', status: 'idle' };
        m.label = e.label || m.label || e.environmentId;
        m.host = e.endpoint && e.endpoint.httpBaseUrl;
        machines.set(e.environmentId, m);
      }
      // Online status in the background; one slow machine shouldn't hold the list.
      for (const e of envs) {
        relay.status(e.environmentId).then((s) => {
          if (gen !== account) return;
          const m = machines.get(e.environmentId);
          if (m) { m.online = s.status === 'online'; m.why = s.reason; pushMachines(); }
        }).catch(() => {});
      }
    } catch (e) {
      if (gen === account && /401|not signed in/i.test(e.message)) {
        account++;
        relay.reset();
        await clerk.signOut();
      }
      throw e;
    }
  }
  pushMachines();
  return publicMachines();
}

// ---------- lobotomy:// handler ----------

// Reads an upload, refusing it (null) once it passes `limit` bytes, so a huge
// file never gets buffered whole in the main process.
async function readBody(request, limit) {
  if (Number(request.headers.get('content-length')) > limit) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { reader.cancel().catch(() => {}); return null; }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, size);
}

async function handle(request) {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/m\/([^/]+)(\/api\/.*)$/);
  if (!m) {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = core.safeJoin(PUBLIC_DIR, ...decodeURIComponent(rel).split('/').filter(Boolean));
    if (!file) return new Response('Bad path', { status: 400 });
    try {
      return new Response(fs.readFileSync(file), {
        headers: { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' },
      });
    } catch { return new Response('Not found', { status: 404 }); }
  }
  const machine = decodeURIComponent(m[1]);
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const limit = machine === 'local' ? core.MAX_BODY : REMOTE_MAX_BODY;
  const body = ['PUT', 'POST'].includes(request.method) ? await readBody(request, limit) : Buffer.alloc(0);
  if (!body) {
    return new Response(JSON.stringify({ error: `Too big: the limit is ${Math.round(limit / 1048576)} MB${machine === 'local' ? '' : ' on a remote machine'}.` }), {
      status: 413, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  const req = { method: request.method, path: m[2], query: url.searchParams, headers, body };
  let out;
  try {
    out = machine === 'local'
      ? await core.dispatch(req)
      : await remoteFor(machine).request({ ...req, query: url.searchParams.toString() });
  } catch (e) {
    out = { status: 502, headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: e.message })) };
  }
  return new Response(out.status === 204 ? null : out.body, {
    status: out.status,
    headers: { 'Cache-Control': 'no-store', ...out.headers },
  });
}

// ---------- IPC for sign-in and machines ----------

function ipc(name, fn) {
  ipcMain.handle(name, async (_e, arg) => {
    try { return { ok: true, value: await fn(arg || {}) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
}

function wireIpc() {
  ipc('account', async () => ({ signedIn: clerk.signedIn, email: store.get('email') || null }));
  ipc('signin:start', ({ email }) => clerk.startSignIn(email));
  ipc('signin:code', () => clerk.sendEmailCode());
  ipc('signin:finish', async (f) => { await clerk.finishSignIn(f); relay.reset(); return refreshMachines(); });
  ipc('signout', async () => {
    account++;
    relay.reset();
    for (const m of machines.values()) if (m.remote) await m.remote.close();
    const paired = store.get('paired') || {};
    for (const [id, m] of machines) {
      if (m.kind !== 'connect') continue;
      if (paired[id]) m.kind = 'paired'; // still reachable through its pairing
      else machines.delete(id);
    }
    const sessions = store.get('sessions') || {};
    for (const [id, s] of Object.entries(sessions)) if (s.auth === 'dpop') delete sessions[id];
    store.set('sessions', sessions);
    await clerk.signOut();
    relay.reset();
    pushMachines();
  });
  ipc('machines', () => refreshMachines());
  ipc('pair', async ({ link }) => {
    const s = await openPairedSession(link);
    const sessions = store.get('sessions') || {};
    sessions[s.environmentId] = s;
    store.set('sessions', sessions);
    const paired = store.get('paired') || {};
    paired[s.environmentId] = s.label;
    store.set('paired', paired);
    // Already listed by T3 Connect: it now runs on the pairing, so show it as paired (with Forget).
    const m = machines.get(s.environmentId);
    if (m && m.kind === 'connect') {
      m.kind = 'paired';
      if (m.remote) { await m.remote.close(); m.remote = null; m.status = 'idle'; }
    }
    return refreshMachines();
  });
  ipc('forget', async ({ id }) => {
    const m = machines.get(id);
    if (m && m.remote) { await m.remote.close(); m.remote = null; m.status = 'idle'; }
    const paired = store.get('paired') || {};
    delete paired[id];
    store.set('paired', paired);
    const sessions = store.get('sessions') || {};
    delete sessions[id];
    store.set('sessions', sessions);
    // T3 Connect still lists it: keep it, reached through the relay again.
    if (m && m.kind === 'paired') { if (m.host && clerk.signedIn) m.kind = 'connect'; else machines.delete(id); }
    pushMachines();
  });
  ipc('disconnect', async ({ id }) => {
    const m = machines.get(id);
    if (m && m.remote) { await m.remote.close(); m.remote = null; m.status = 'idle'; pushMachines(); }
  });
  ipc('open-external', ({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });
}

// ---------- Window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 820, minHeight: 520,
    backgroundColor: '#0c0d11',
    title: 'Claude Lobotomy',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  // Nothing in the app should navigate away or open windows.
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('lobotomy://')) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('lobotomy://app/m/')) return { action: 'allow' }; // PDF preview
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => {
    if (win._forceClose) return;
    e.preventDefault();
    // Cancelling the close also cancels a Cmd+Q in progress, so remember it
    // and quit again once the window is allowed to close.
    const wasQuitting = quitting;
    quitting = false;
    // destroy(), not close(): close() runs the page's beforeunload guard,
    // which in Electron silently cancels the close we were just told to do.
    const done = () => { win._forceClose = true; win.destroy(); if (wasQuitting) app.quit(); };
    win.webContents.executeJavaScript('typeof isDirty==="function"&&isDirty()').then((dirty) => {
      if (!dirty || require('electron').dialog.showMessageBoxSync(win, {
        type: 'warning', buttons: ['Discard', 'Cancel'], defaultId: 1, cancelId: 1,
        message: 'Discard unsaved changes?',
      }) === 0) done();
    }).catch(done);
  });
  win.loadURL('lobotomy://app/');
}

app.whenReady().then(async () => {
  store = new Store(path.join(app.getPath('userData'), 'state.bin'));
  clerk = new Clerk(store);
  keyP = await DpopKey.load(store);
  relay = new Relay(clerk, keyP);
  protocol.handle('lobotomy', handle);
  wireIpc();
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  createWindow();
  // Windows and Linux have no app menu, so no built-in Ctrl+R; reload the
  // page here. The page's beforeunload guard still asks about unsaved edits.
  // The user already chose Discard, so let the page's beforeunload guard
  // through (Electron would otherwise cancel the reload silently).
  win.webContents.on('will-prevent-unload', (e) => { if (win._allowUnload) e.preventDefault(); });
  win.webContents.on('did-finish-load', () => { win._allowUnload = false; });
  if (process.platform !== 'darwin') {
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.control && !input.alt && !input.meta && input.key.toLowerCase() === 'r') {
        e.preventDefault();
        win.webContents.executeJavaScript('typeof isDirty==="function"&&isDirty()').then((dirty) => {
          if (!dirty || require('electron').dialog.showMessageBoxSync(win, {
            type: 'warning', buttons: ['Discard', 'Cancel'], defaultId: 1, cancelId: 1,
            message: 'Discard unsaved changes and reload?',
          }) === 0) { win._allowUnload = true; win.webContents.reloadIgnoringCache(); }
        }).catch(() => {});
      }
    });
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', async () => {
  for (const m of machines.values()) if (m.remote) await m.remote.close().catch(() => {});
  if (process.platform !== 'darwin') app.quit();
});
