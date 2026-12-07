'use strict';

/*
 * Claude Lobotomy core: everything that reads and writes ~/.claude/projects.
 *
 * Node built-ins only. Three things run it:
 *   - server.js (the browser version) wraps it in an HTTP server,
 *   - the desktop app (electron/main.js) calls it in-process for this computer,
 *   - on a remote machine reached through T3 Connect, the desktop app sends
 *     this file over a T3 terminal and runs it with serveStdio().
 *
 * dispatch({method, path, query, headers, body}) -> {status, headers, body}
 *   path    '/api/...'
 *   query   URLSearchParams
 *   headers lower-cased header names
 *   body    Buffer
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

const VERSION = 6;
const PROJECTS_ROOT = process.env.LOBOTOMY_PROJECTS_ROOT || path.join(os.homedir(), '.claude', 'projects');
// V8 caps a single string at ~512 MB, so a bigger body couldn't be decoded anyway.
const MAX_BODY = 500 * 1024 * 1024;
const SNIFF_BYTES = 8192;

function json(status, obj) {
  return { status, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: Buffer.from(JSON.stringify(obj)) };
}
function fail(status, message) { return json(status, { error: message }); }
// An error that safeDispatch turns into this HTTP status instead of a 500.
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// Reject path traversal; ensure the resolved path stays inside `root`.
function safeJoin(root, ...parts) {
  for (const p of parts) {
    if (typeof p !== 'string' || !p || p.includes('\0') ||
        p.includes('/') || p.includes('\\') || p === '..' || p === '.') {
      return null;
    }
  }
  const resolved = path.resolve(root, ...parts);
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

// safeJoin checks the path string; the filesystem follows symlinks. So before
// touching a file, confirm its real path (or its parent's, for a file that
// doesn't exist yet) is still inside the real PROJECTS_ROOT. A link swapped in
// between this check and the read/write (TOCTOU) isn't covered.
async function contained(file) {
  let root;
  try { root = await fsp.realpath(PROJECTS_ROOT); } catch { return true; } // nothing there to follow
  let real;
  try { real = await fsp.realpath(file); } catch (e) {
    if (e.code !== 'ENOENT') return false;
    try { real = path.join(await fsp.realpath(path.dirname(file)), path.basename(file)); }
    catch (e2) { return e2.code === 'ENOENT'; } // parent missing too: the operation will 404
  }
  return real === root || real.startsWith(root + path.sep);
}

// A folder name like "C--Users-kewld-Downloads" -> best-effort readable path.
function prettifyProject(name) {
  // Claude encodes path separators as '-'. It's lossy, but "-- " tends to be a
  // drive root ("C:\") and single '-' a separator. Give a readable guess.
  let s = name.replace(/^([A-Za-z])--/, '$1:/');
  s = s.replace(/-/g, '/');
  return s;
}

// The project's real path, read from the "cwd" field near the top of one of
// its sessions. Folder names are a lossy encoding ("-" for "/" and for "-"),
// so this is what the sidebar shows when it can find it. Cached for good:
// a project folder's path never changes.
const cwdCache = new Map();
async function projectCwd(dir, name, jsonlNames) {
  if (cwdCache.has(name)) return cwdCache.get(name);
  for (const f of jsonlNames.slice(0, 3)) {
    let fh;
    try {
      fh = await fsp.open(path.join(dir, f), 'r');
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buf.subarray(0, bytesRead).toString('utf8'));
      if (m) { const cwd = JSON.parse(m[1]); cwdCache.set(name, cwd); return cwd; }
    } catch { /* unreadable */ } finally { if (fh) await fh.close().catch(() => {}); }
  }
  return null;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && b.text) parts.push(b.text);
      else if (b.type === 'tool_use') parts.push(`🔧 ${b.name || 'tool'}`);
      else if (b.type === 'tool_result') {
        const c = b.content;
        parts.push('↩︎ ' + (typeof c === 'string' ? c : extractText(c)));
      } else if (b.type === 'thinking') parts.push('💭 ' + (b.thinking || ''));
      else if (b.type === 'redacted_thinking') parts.push('💭 (redacted)');
      else if (b.type === 'image') parts.push('🖼 image');
      else if (b.type === 'document') parts.push('📄 document');
      else if (b.type === 'tool_reference') parts.push(`🔗 ${b.tool_name || b.name || 'tool'}`);
      else if (b.type === 'tool_addition') parts.push('➕ tool');
      else if (b.type) parts.push(`[${b.type}]`);
    }
    return parts.join(' ');
  }
  return '';
}

// Session metadata for the sidebar. Streams the file so a 500 MB session
// doesn't have to fit in memory, only JSON-parses the lines it needs, and
// caches by (path, size, mtime) so re-opening a project is instant.
const summaryCache = new Map();
const TITLE_RE = /^\{"type":"(custom-title|ai-title|agent-name)"/;

function considerLine(line, m) {
  m.events++;
  const needHead = !m.firstPrompt || !m.model || !m.firstTimestamp;
  const titleLine = TITLE_RE.test(line);
  if (!needHead && !titleLine) {
    // Only the last timestamp is still wanted; grab it cheaply.
    const ts = /"timestamp":"([^"]+)"/.exec(line);
    if (ts) m.lastTimestamp = ts[1];
    return;
  }
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (!o || typeof o !== 'object') return;
  if (o.timestamp) {
    if (!m.firstTimestamp) m.firstTimestamp = o.timestamp;
    m.lastTimestamp = o.timestamp;
  }
  if (o.type === 'custom-title' && o.customTitle) m.customTitle = o.customTitle;
  if (o.type === 'ai-title' && o.aiTitle) m.aiTitle = o.aiTitle;
  if (o.type === 'agent-name' && o.agentName) m.agentName = o.agentName;
  if (!m.firstPrompt && o.type === 'user' && o.message && !o.isMeta) {
    const txt = extractText(o.message.content).trim();
    if (txt && !txt.startsWith('<')) m.firstPrompt = txt.slice(0, 200);
  }
  if (!m.model && o.type === 'assistant' && o.message &&
      o.message.model && o.message.model !== '<synthetic>') {
    m.model = o.message.model;
  }
}

function summarizeSessionFile(file, st) {
  const key = `${file}\0${st.size}\0${st.mtimeMs}`;
  if (summaryCache.has(key)) return Promise.resolve(summaryCache.get(key));
  return new Promise((resolve) => {
    const m = { events: 0, firstPrompt: null, model: null, firstTimestamp: null,
      lastTimestamp: null, customTitle: null, aiTitle: null, agentName: null };
    let tail = '';
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => {
      const parts = (tail + chunk).split('\n');
      tail = parts.pop();
      for (const p of parts) if (p.trim()) considerLine(p, m);
    });
    const done = () => {
      if (tail.trim()) considerLine(tail, m);
      m.title = m.customTitle || m.aiTitle || m.agentName || null;
      for (const k of summaryCache.keys()) if (k.startsWith(file + '\0')) summaryCache.delete(k);
      summaryCache.set(key, m);
      resolve(m);
    };
    stream.on('end', done);
    stream.on('error', done);
  });
}

// Recursively list every file under `dir`, as paths relative to it.
async function walk(dir, rel = [], out = []) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const r = [...rel, e.name];
    if (e.isDirectory()) await walk(full, r, out);
    else if (e.isFile()) {
      try {
        const st = await fsp.stat(full);
        out.push({ path: r, size: st.size, mtime: st.mtimeMs });
      } catch { /* vanished */ }
    }
  }
  return out;
}

// Text if the first chunk has no NUL byte and decodes as UTF-8 cleanly.
function looksLikeText(buf) {
  const head = buf.subarray(0, SNIFF_BYTES);
  if (head.includes(0)) return false;
  // Cut a possibly-split multibyte char off the end before checking.
  const s = head.toString('utf8');
  return !s.slice(0, -4).includes('�');
}

// A fresh staging name next to `file`; callers create it with 'wx'.
function tmpPath(file) { return file + '.tmp-' + process.pid + '-' + crypto.randomBytes(8).toString('hex'); }

// Last step of every write: set the mode, re-check that the target is still
// the version the caller validated (`expect` = its earlier stat), then rename.
// Returns the staged file's stat, i.e. the mtime of exactly what was written.
// A write landing between the re-check and the rename isn't caught; Claude
// Code doesn't take locks we could coordinate with.
async function commitTmp(tmp, file, mode, expect) {
  try { await fsp.chmod(tmp, mode & 0o777); } catch { /* Windows */ }
  if (expect) {
    let now = null;
    try { now = await fsp.stat(file); } catch { /* vanished */ }
    if (!now || now.mtimeMs !== expect.mtimeMs || now.size !== expect.size) {
      throw httpError(409, 'File changed on disk while saving. Reload to merge.');
    }
  }
  const st = await fsp.stat(tmp);
  await fsp.rename(tmp, file);
  return st;
}

// Write atomically (temp file + rename) and keep the original file's mode, so
// a 0600 session file doesn't come back 0644. Returns {mtime, size, hash} of
// the bytes written.
// noReplace: hard-link into place instead of renaming, which fails if `file`
// appeared in the meantime (409).
async function atomicWrite(file, data, mode, expect, noReplace) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const tmp = tmpPath(file);
  try {
    await fsp.writeFile(tmp, buf, { mode: mode & 0o777, flag: 'wx' });
    let st;
    if (noReplace) {
      try { await fsp.chmod(tmp, mode & 0o777); } catch { /* Windows */ }
      st = await fsp.stat(tmp);
      try { await fsp.link(tmp, file); } catch (e) {
        if (e.code === 'EEXIST') throw httpError(409, 'File already exists');
        throw e;
      }
      await fsp.unlink(tmp).catch(() => {});
    } else st = await commitTmp(tmp, file, mode, expect);
    return { mtime: st.mtimeMs, size: buf.length, hash: crypto.createHash('sha1').update(buf).digest('hex') };
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
}

// Resolve /<project>/<...rest> to a file path, or null if it escapes
// (by name or through a symlink).
async function projectFile(projectName, rest) {
  if (!rest.length) return null;
  const file = safeJoin(PROJECTS_ROOT, projectName, ...rest);
  return file && await contained(file) ? file : null;
}

// --- API handlers ---------------------------------------------------------

async function listProjects() {
  let entries;
  try {
    entries = await fsp.readdir(PROJECTS_ROOT, { withFileTypes: true });
  } catch {
    return json(200, { root: PROJECTS_ROOT, projects: [] });
  }
  const projects = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(PROJECTS_ROOT, e.name);
    let sessions = 0, memory = 0, otherEntries = 0;
    let lastModified = 0;
    const jsonls = [];
    try {
      const files = await fsp.readdir(dir, { withFileTypes: true });
      for (const f of files) {
        if (f.isFile() && f.name.endsWith('.jsonl')) { sessions++; jsonls.push(f.name); }
        else if (f.isDirectory() && f.name === 'memory') {
          try { memory = (await fsp.readdir(path.join(dir, 'memory'))).length; } catch { /* ignore */ }
        } else otherEntries++;
        try {
          const st = await fsp.stat(path.join(dir, f.name));
          if (st.mtimeMs > lastModified) lastModified = st.mtimeMs;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    // Show every project folder with anything in it (memory-only ones too).
    if (sessions + memory + otherEntries === 0) continue;
    const cwd = await projectCwd(dir, e.name, jsonls);
    projects.push({
      name: e.name,
      displayPath: cwd || prettifyProject(e.name),
      exactPath: !!cwd,
      sessions,
      memory,
      lastModified,
    });
  }
  projects.sort((a, b) => b.lastModified - a.lastModified);
  return json(200, { root: PROJECTS_ROOT, projects });
}

async function listSessions(projectName) {
  const dir = safeJoin(PROJECTS_ROOT, projectName);
  if (!dir || !await contained(dir)) return fail(400, 'Invalid project name');
  let files;
  try {
    files = await fsp.readdir(dir);
  } catch {
    return fail(404, 'Project not found');
  }
  const sessions = [];
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    const full = path.join(dir, f);
    let st;
    try {
      st = await fsp.stat(full);
      if (!st.isFile()) continue;
    } catch { continue; }
    const meta = await summarizeSessionFile(full, st);
    const id = f.replace(/\.jsonl$/, '');
    // The sibling <id>/ folder holds subagents, tool-results, workflows, titles.
    let extras = 0;
    try { extras = (await walk(path.join(dir, id))).length; } catch { /* none */ }
    sessions.push({ id, file: f, size: st.size, mtime: st.mtimeMs, extras, ...meta });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return json(200, { project: projectName, displayPath: prettifyProject(projectName), sessions });
}

// Every file in a project folder (recursive), or under one session's folder.
async function listFiles(projectName, prefix) {
  const dir = safeJoin(PROJECTS_ROOT, projectName, ...prefix);
  if (!dir || !await contained(dir)) return fail(400, 'Invalid path');
  try { await fsp.stat(dir); } catch { return fail(404, 'Not found'); }
  const files = (await walk(dir)).map((f) => ({ ...f, path: [...prefix, ...f.path].join('/') }));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return json(200, { project: projectName, files });
}

// Sessions above this size open in windows of WINDOW_LINES events; the
// browser can't hold a few hundred MB of DOM, and V8 strings top out at 512 MB.
const WINDOW_THRESHOLD = 24 * 1024 * 1024;
const WINDOW_LINES = 1500;

// sha1 of the first `size` bytes of `file`.
function hashPrefix(file, size) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    if (size <= 0) return resolve(h.digest('hex'));
    fs.createReadStream(file, { start: 0, end: size - 1 })
      .on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// Did `file` only grow since it was {size, hash}? That's Claude (or T3)
// appending a turn while the file is open here, and it's safe to keep both.
async function onlyAppended(file, st, base) {
  if (!base || typeof base.hash !== 'string' || !Number.isInteger(base.size)) return false;
  if (st.size < base.size) return false;
  try { return (await hashPrefix(file, base.size)) === base.hash; } catch { return false; }
}

// Stream `file` line by line, calling onLine(line, index); if it returns a
// promise, reading waits for it. opts.size stops at that many bytes, and
// opts.hash also hashes exactly the bytes read, so a caller's lines and hash
// describe the same content even while the file grows. Resolves with
// { lines, endsWithNewline, hash }.
async function forEachLine(file, onLine, opts = {}) {
  const h = opts.hash ? crypto.createHash('sha1') : null;
  let tail = '', index = 0, lastByte = -1;
  if (opts.size !== 0) {
    const dec = new StringDecoder('utf8');
    const stream = fs.createReadStream(file, opts.size != null
      ? { highWaterMark: 1 << 20, end: opts.size - 1 } : { highWaterMark: 1 << 20 });
    for await (const buf of stream) {
      if (h) h.update(buf);
      if (buf.length) lastByte = buf[buf.length - 1];
      const parts = (tail + dec.write(buf)).split('\n');
      tail = parts.pop();
      for (const p of parts) { const r = onLine(p, index++); if (r) await r; }
    }
    tail += dec.end();
  }
  if (tail !== '') { const r = onLine(tail, index++); if (r) await r; }
  return { lines: index, endsWithNewline: lastByte === 10, hash: h ? h.digest('hex') : null };
}

// keepRaw: also return each valid line's original text (the /api/sessions shape).
async function getJsonl(projectName, rel, query, keepRaw) {
  const file = await projectFile(projectName, rel);
  if (!file || !/\.jsonl$/i.test(file)) return fail(400, 'Invalid path');
  const sessionId = rel.join('/').replace(/\.jsonl$/i, '');
  let st;
  try { st = await fsp.stat(file); } catch { return fail(404, 'Session not found'); }
  const windowed = st.size > WINDOW_THRESHOLD || (query.has('start') && query.get('start') !== 'end');
  const limit = windowed ? Math.max(1, Math.min(20000, Number(query.get('limit')) || WINDOW_LINES)) : Infinity;
  let start = Math.max(0, Number(query.get('start')) || 0);
  // ?start=end: the last window, where a chat's latest messages are.
  if (windowed && query.get('start') === 'end') {
    const { lines } = await forEachLine(file, () => {}, { size: st.size });
    start = Math.max(0, lines - limit);
  }
  const end = start + limit;
  const events = [];
  // One read, bounded to the stat'd size, gives both the events and the hash,
  // so the save baseline matches exactly what the client holds.
  const { lines, endsWithNewline, hash } = await forEachLine(file, (raw, index) => {
    if (index < start || index >= end) return;
    let parsed = null, parseError = null;
    try { parsed = JSON.parse(raw); } catch (e) { parseError = e.message; }
    events.push(parseError || keepRaw ? { index, raw, parsed, parseError } : { index, parsed });
  }, { size: st.size, hash: true });
  return json(200, {
    t3: rel.length === 1 ? t3Status(sessionId) : { available: false },
    project: projectName,
    id: sessionId,
    size: st.size,
    mtime: st.mtimeMs,
    hash,
    endsWithNewline,
    total: lines,
    windowed,
    start: windowed ? Math.min(start, lines) : 0,
    end: windowed ? Math.min(end, lines) : lines,
    events,
  });
}

// Replace lines [start, end) of `file` with `newLines`, streaming the rest
// through to a temp file so the whole session never sits in memory. Reads
// only the first `expect.size` bytes, and commitTmp refuses if the file moved
// past that. Each 1 MB batch is written before more is read. Returns
// {mtime, size, hash} of the bytes written.
async function spliceFile(file, start, end, newLines, mode, expect, force) {
  const tmp = tmpPath(file);
  const h = crypto.createHash('sha1');
  let bytes = 0, pending = [], pendingLen = 0, closed = false;
  const fh = await fsp.open(tmp, 'wx', mode & 0o777);
  try {
    const flush = async () => {
      if (!pending.length) return;
      const b = Buffer.concat(pending);
      pending = []; pendingLen = 0;
      h.update(b); bytes += b.length;
      for (let off = 0; off < b.length;) off += (await fh.write(b, off, b.length - off)).bytesWritten;
    };
    const push = (s) => {
      const b = Buffer.from(s + '\n');
      pending.push(b); pendingLen += b.length;
      return pendingLen >= (1 << 20) ? flush() : null;
    };
    let inserted = false;
    const insert = async () => {
      if (inserted) return;
      inserted = true;
      for (const l of newLines) { const r = push(l); if (r) await r; }
    };
    const { lines } = await forEachLine(file, async (line, i) => {
      if (i === start) await insert();
      if (i >= start && i < end) return;
      const r = push(line); if (r) await r;
    }, { size: expect.size });
    if (end > lines) throw httpError(409, `The file has only ${lines} lines, so lines ${start}-${end} can't be replaced. Reload.`);
    await insert(); // a zero-width window at the end of the file
    await flush();
    await fh.close(); closed = true;
    const st = await commitTmp(tmp, file, mode, force ? null : expect);
    return { mtime: st.mtimeMs, size: bytes, hash: h.digest('hex') };
  } catch (e) {
    if (!closed) await fh.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
}

function readRange(file, start, end) {
  return new Promise((resolve, reject) => {
    if (end <= start) return resolve('');
    const parts = [];
    fs.createReadStream(file, { start, end: end - 1 })
      .on('data', (c) => parts.push(c)).on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
      .on('error', reject);
  });
}

// Optimistic concurrency shared by every write. Returns an error tuple or null.
function checkMtime(current, expectedMtime, force) {
  if (expectedMtime == null || Number.isNaN(expectedMtime)) {
    if (force !== true) return [428, 'Provide expectedMtime (from GET) or force:true to overwrite.'];
  } else if (Math.abs(current.mtimeMs - expectedMtime) > 1) {
    return [409, 'File changed on disk since it was loaded. Reload to merge.'];
  }
  return null;
}

function validateJsonl(text) {
  const ls = text.split('\n');
  for (let i = 0; i < ls.length; i++) {
    const t = ls[i].trim();
    if (!t) continue;
    let o;
    try { o = JSON.parse(t); }
    catch (e) { return `Line ${i + 1} is invalid JSON: ${e.message}`; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return `Line ${i + 1} is not a JSON object`;
  }
  return null;
}

async function saveJsonl(projectName, rel, req) {
  const file = await projectFile(projectName, rel);
  if (!file || !/\.jsonl$/i.test(file)) return fail(400, 'Invalid path');

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch (e) {
    return fail(400, 'Bad request body: ' + e.message);
  }

  // Accept either { events: [obj, ...] } or { raw: "full text" }.
  let outText;
  if (Array.isArray(payload.events)) {
    const lines = [];
    for (let i = 0; i < payload.events.length; i++) {
      const ev = payload.events[i];
      if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) {
        return fail(422, `Event ${i} is not a JSON object`);
      }
      lines.push(JSON.stringify(ev));
    }
    outText = lines.join('\n') + '\n';
  } else if (typeof payload.raw === 'string') {
    const err = validateJsonl(payload.raw);
    if (err) return fail(422, err);
    outText = payload.raw.endsWith('\n') ? payload.raw : payload.raw + '\n';
  } else {
    return fail(400, 'Expected { events: [...] } or { raw: "..." }');
  }
  if (payload.range) {
    const { start, end } = payload.range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      return fail(400, 'range must be {start, end} integers with 0 <= start <= end');
    }
  }

  let current;
  try { current = await fsp.stat(file); }
  catch { return fail(404, 'Session not found'); }
  let bad = checkMtime(current, payload.expectedMtime, payload.force);
  // The file only grew since it was loaded (Claude replied meanwhile): save
  // the edits and keep the new lines after them, instead of refusing.
  let appended = null;
  if (bad && bad[0] === 409 && await onlyAppended(file, current, payload.base)) {
    bad = null;
    appended = { from: payload.base.size, to: current.size };
  }
  if (bad) return fail(bad[0], bad[1]);
  let mergedLines = 0;
  if (appended && !payload.range) {
    const tail = await readRange(file, appended.from, appended.to);
    const extra = tail.split('\n').filter((l) => l.trim());
    const err = validateJsonl(tail);
    if (err) return fail(409, 'File changed on disk since it was loaded. Reload to merge.');
    mergedLines = extra.length;
    if (extra.length) outText += extra.join('\n') + '\n';
  } else if (appended) {
    // A windowed save splices into the current file, so new lines survive.
    mergedLines = -1;
  }

  // What the chat said before this save, so replies and prompts that were
  // deleted can be removed from T3 too. For a window, also count the text
  // blocks each message.id has before it, so T3 ids (<id>:text:<n>) line up.
  let before = null;
  const prefixCounts = new Map();
  if (rel.length === 1 && payload.syncT3 !== false) {
    before = [];
    const lo = payload.range ? payload.range.start : 0;
    const hi = payload.range ? payload.range.end : Infinity;
    await forEachLine(file, (line, i) => {
      if (i >= hi || !/"type":"(user|assistant)"/.test(line)) return;
      if (i < lo) {
        if (!line.includes('"type":"assistant"') || !line.includes('"text"')) return;
        try { assistantTexts([JSON.parse(line)], prefixCounts); } catch { /* skip */ }
        return;
      }
      try { before.push(JSON.parse(line)); } catch { /* skip */ }
    }, { size: current.size }).catch(() => { before = null; });
  }

  // Unless forced, the write re-checks the file is still `current` right
  // before it lands, and a windowed save reads only those bytes.
  const expect = payload.expectedMtime == null && payload.force === true ? null : current;
  let written;
  // { range: {start, end} } replaces only that slice of a windowed session.
  if (payload.range) {
    const newLines = outText.split('\n').filter((l) => l.trim());
    written = await spliceFile(file, payload.range.start, payload.range.end, newLines, current.mode,
      expect || { size: undefined }, !expect);
  } else {
    written = await atomicWrite(file, outText, current.mode, expect);
  }
  // The baseline returned describes exactly the bytes written, not whatever is
  // on disk a moment later, so a later append-merge can't skip lines.
  // Only top-level sessions are T3 threads; subagent transcripts aren't.
  let t3 = null;
  if (rel.length === 1 && payload.syncT3 !== false) {
    const objs = Array.isArray(payload.events) ? payload.events
      : outText.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    const sessionId = rel[0].replace(/\.jsonl$/i, '');
    t3 = syncToT3(sessionId, objs, before, prefixCounts);
    if (t3 && t3.threadId) t3.claude = restartT3Claude(sessionId, t3.threadId);
  }
  return json(200, { ok: true, mtime: written.mtime, size: written.size, hash: written.hash, t3, merged: mergedLines });
}

// --- Generic file API -----------------------------------------------------
//
// Any file under ~/.claude/projects/<project>/ — session .jsonl, subagent
// transcripts, tool-results, workflow scripts, memory notes, custom titles.
//   GET    /api/file/<project>/<...path>   raw bytes + X-Mtime / X-Kind headers
//   PUT    /api/file/<project>/<...path>   raw body; X-Expected-Mtime or X-Force
//                                          (X-Create: 1 to make a new file)
//   DELETE /api/file/<project>/<...path>   X-Expected-Mtime or X-Force
// Bodies are the file's bytes, not JSON, so a 400 MB session isn't escaped
// and re-wrapped on the way through.

const KIND_BY_EXT = {
  '.jsonl': 'jsonl', '.json': 'json',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image',
  '.pdf': 'pdf',
};
const RAW_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf',
};

async function fileKind(file) {
  const ext = path.extname(file).toLowerCase();
  if (KIND_BY_EXT[ext]) return KIND_BY_EXT[ext];
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    return looksLikeText(buf.subarray(0, bytesRead)) ? 'text' : 'binary';
  } finally { await fh.close(); }
}

async function getFile(file) {
  let st;
  try { st = await fsp.stat(file); } catch { return fail(404, 'File not found'); }
  if (!st.isFile()) return fail(400, 'Not a file');
  const kind = await fileKind(file);
  const ext = path.extname(file).toLowerCase();
  return { status: 200, body: await fsp.readFile(file), headers: {
    'Content-Type': RAW_MIME[ext] || (kind === 'binary' ? 'application/octet-stream' : 'text/plain; charset=utf-8'),
    'X-Content-Type-Options': 'nosniff',
    // Keep a hostile file (e.g. an .html saved by a tool) from running as a page.
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    'X-Mtime': String(st.mtimeMs),
    'X-Kind': kind,
    'X-Size': String(st.size),
  } };
}

async function putFile(file, req) {
  const create = req.headers['x-create'] === '1';
  const force = req.headers['x-force'] === '1';
  const expected = req.headers['x-expected-mtime'] != null ? Number(req.headers['x-expected-mtime']) : null;
  let current = null;
  try { current = await fsp.stat(file); } catch { /* new file */ }
  if (create) {
    if (current) return fail(409, 'File already exists');
    try { await fsp.stat(path.dirname(file)); } catch { return fail(404, 'Parent folder not found'); }
  } else {
    if (!current) return fail(404, 'File not found');
    if (!current.isFile()) return fail(400, 'Not a file');
    const bad = checkMtime(current, expected, force);
    if (bad) return fail(bad[0], bad[1]);
  }
  const body = req.body;
  const ext = path.extname(file).toLowerCase();
  // Malformed JSON here would break Claude Code's own loader, so refuse it.
  if (ext === '.jsonl' || ext === '.json') {
    let text;
    try { text = body.toString('utf8'); } catch (e) { return fail(413, e.message); }
    if (ext === '.jsonl') {
      const err = validateJsonl(text);
      if (err) return fail(422, err);
    } else {
      try { JSON.parse(text); } catch (e) { return fail(422, 'Invalid JSON: ' + e.message); }
    }
  }
  // The write re-checks the file right before it lands (the body upload can
  // take a while), and a create never replaces a file made meanwhile.
  const w = await atomicWrite(file, body, current ? current.mode : 0o600, current, create);
  return json(200, { ok: true, mtime: w.mtime, size: w.size });
}

async function deleteFile(file, req) {
  let current;
  try { current = await fsp.stat(file); } catch { return fail(404, 'File not found'); }
  if (!current.isFile()) return fail(400, 'Only files can be deleted');
  const force = req.headers['x-force'] === '1';
  const expected = req.headers['x-expected-mtime'] != null ? Number(req.headers['x-expected-mtime']) : null;
  const bad = checkMtime(current, expected, force);
  if (bad) return fail(bad[0], bad[1]);
  await fsp.unlink(file);
  return json(200, { ok: true });
}


// --- T3 Code sync ----------------------------------------------------------
//
// T3 Code draws a chat from its own SQLite database (statev2.sqlite), not from
// Claude's JSONL. After a session save, mirror text edits into it so T3 shows
// them, while T3 keeps running:
//   - orchestration_v2_projection_messages / _turn_items: what T3 reads,
//   - a fresh message.updated / turn-item.updated event per change, appended
//     to orchestration_events, so T3's replay and its clients' event resume
//     agree with the rows. (T3 numbers stream versions with MAX()+1 at insert
//     time, so appending here can't clash with its own writes.)
// Search stays right on its own: triggers on the messages table reindex.
//
// Matching: T3 names an assistant text block `<message.id>:text:<n>`, n
// counting text blocks across every JSONL entry that shares that message.id.
// Only assistant text is synced. User prompts in T3 carry extra framing, and
// tool calls and thinking have their own shapes, so those are left alone.
// An open chat in T3 updates when it's reopened or the app reloads.

function t3DbPath() {
  const base = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
  return path.join(base, 'userdata', 'statev2.sqlite');
}

function openT3Db(readOnly) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return null; }
  const file = t3DbPath();
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

// sessionId (the JSONL file name) -> T3 thread id, or null.
function findT3Thread(db, sessionId) {
  const row = db.prepare(
    `SELECT thread_id FROM orchestration_v2_projection_provider_threads
     WHERE payload_json LIKE ? AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
     LIMIT 1`).get('%' + sessionId + '%', sessionId);
  return row ? row.thread_id : null;
}

// Assistant text blocks in JSONL order: Map(nativeId -> text).
// `counts` (message.id -> text blocks seen so far) lets a window continue the
// numbering from the lines before it; it's updated in place.
function assistantTexts(objs, counts = new Map()) {
  const out = new Map();
  for (const o of objs) {
    if (!o || o.type !== 'assistant' || o.isSidechain || !o.message || !o.message.id) continue;
    let content = o.message.content;
    if (typeof content === 'string') content = [{ type: 'text', text: content }];
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'text') continue;
      const n = counts.get(o.message.id) || 0;
      counts.set(o.message.id, n + 1);
      out.set(`${o.message.id}:text:${n}`, typeof b.text === 'string' ? b.text : '');
    }
  }
  return out;
}

const encItem = (nativeId) => encodeURIComponent(nativeId);

// Typed prompts (not tool results or injected context), as T3 shows them.
function userPrompts(objs) {
  const out = [];
  for (const o of objs) {
    if (!o || o.type !== 'user' || o.isMeta || o.isSidechain || !o.message) continue;
    const c = o.message.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) && c.length && c.every((b) => b && b.type === 'text') ? c.map((b) => b.text).join('\n') : null;
    if (text == null || text.startsWith('<')) continue;
    out.push(normPrompt(text));
  }
  return out;
}
const normPrompt = (t) => String(t).replace(/^\[T3 Code:[^\]]*\]\s*/, '').trim();

function t3Status(sessionId) {
  let db;
  try { db = openT3Db(true); } catch (e) { return { available: false, reason: e.message }; }
  if (!db) return { available: false };
  try {
    const threadId = findT3Thread(db, sessionId);
    return { available: true, threadId };
  } catch (e) {
    return { available: false, reason: e.message }; // e.g. mid-migration
  } finally { db.close(); }
}

// Mirror changed assistant text into T3. `objs` is the session as now saved
// (or the saved window of it). Returns {threadId, updated} or {skipped}.
// `prefixCounts` carries text-block counts from the lines before a window.
// The thread id comes back even when mirroring fails, so the caller can still
// restart the idle Claude process.
function syncToT3(sessionId, objs, before, prefixCounts) {
  let db;
  try { db = openT3Db(false); } catch (e) { return { error: 'Could not open T3 Code database: ' + e.message }; }
  if (!db) return { skipped: 'no T3 Code database here' };
  let threadId = null;
  try {
    threadId = findT3Thread(db, sessionId);
    if (!threadId) return { skipped: 'not a T3 Code thread' };
    const texts = assistantTexts(objs, new Map(prefixCounts || []));
    const getMsg = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ? AND thread_id = ?`);
    const setMsg = db.prepare(
      `UPDATE orchestration_v2_projection_messages SET payload_json = ?, search_text = NULL WHERE message_id = ? AND thread_id = ?`);
    const getItem = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ? AND thread_id = ?`);
    const setItem = db.prepare(
      `UPDATE orchestration_v2_projection_turn_items SET payload_json = ? WHERE turn_item_id = ? AND thread_id = ?`);
    const lastEvent = db.prepare(
      `SELECT metadata_json FROM orchestration_events INDEXED BY idx_orch_events_stream_sequence
       WHERE aggregate_kind = 'thread' AND stream_id = ? AND event_type = ? AND json_extract(payload_json, '$.id') = ?
       ORDER BY sequence DESC LIMIT 1`);
    const addEvent = db.prepare(
      `INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type,
         occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
         application_event_version)
       VALUES (?, 'thread', ?, (SELECT COALESCE(MAX(stream_version) + 1, 0) FROM orchestration_events
         WHERE aggregate_kind = 'thread' AND stream_id = ?), ?, ?, NULL, NULL, NULL, 'server', ?, ?, 2)`);
    const now = new Date().toISOString();
    const event = (type, payload, id) => {
      const prev = lastEvent.get(threadId, type, id);
      addEvent.run('event:lobotomy:' + crypto.randomUUID(), threadId, threadId, type, now,
        JSON.stringify(payload), prev ? prev.metadata_json : '{}');
    };
    let updated = 0;
    let removed = 0;
    const delMsg = db.prepare(`DELETE FROM orchestration_v2_projection_messages WHERE message_id = ? AND thread_id = ?`);
    const delItem = db.prepare(`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ? AND thread_id = ?`);
    db.exec('BEGIN IMMEDIATE');
    try {
      // Deleted in Lobotomy -> deleted from T3's view of the chat. T3 has no
      // "message deleted" event, so only its projection rows go: the chat
      // looks right on reopen, though a full rebuild of T3's projections
      // from its event log would bring them back.
      if (before) {
        for (const nativeId of assistantTexts(before, new Map(prefixCounts || [])).keys()) {
          if (texts.has(nativeId)) continue;
          const a = delMsg.run('message:provider:claudeAgent:native-item:' + encItem(nativeId), threadId).changes;
          const b = delItem.run('turn-item:provider:claudeAgent:native-item:' + encItem(nativeId), threadId).changes;
          if (a || b) removed++;
        }
        // Prompts have T3's own ids, so match them by text: each prompt that
        // appears fewer times now than before loses its latest copies.
        const count = (list) => list.reduce((m, t) => m.set(t, (m.get(t) || 0) + 1), new Map());
        const was = count(userPrompts(before));
        const now = count(userPrompts(objs));
        const gone = new Map();
        for (const [t, n] of was) if (n > (now.get(t) || 0)) gone.set(t, n - (now.get(t) || 0));
        if (gone.size) {
          const rows = db.prepare(
            `SELECT message_id, payload_json FROM orchestration_v2_projection_messages
             WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC`).all(threadId);
          for (const r of rows) {
            const t = normPrompt(JSON.parse(r.payload_json).text || '');
            if (!gone.get(t)) continue;
            gone.set(t, gone.get(t) - 1);
            delMsg.run(r.message_id, threadId);
            delItem.run('turn-item:message:' + encodeURIComponent(r.message_id), threadId);
            removed++;
          }
        }
      }
      for (const [nativeId, text] of texts) {
        const msgId = 'message:provider:claudeAgent:native-item:' + encItem(nativeId);
        const itemId = 'turn-item:provider:claudeAgent:native-item:' + encItem(nativeId);
        const m = getMsg.get(msgId, threadId);
        if (m) {
          const p = JSON.parse(m.payload_json);
          if (p.text !== text && !p.streaming) {
            p.text = text; p.updatedAt = now;
            setMsg.run(JSON.stringify(p), msgId, threadId);
            event('message.updated', p, msgId);
            updated++;
          }
        }
        const it = getItem.get(itemId, threadId);
        if (it) {
          const p = JSON.parse(it.payload_json);
          if (p.type === 'assistant_message' && p.text !== text && p.status !== 'running') {
            p.text = text; p.updatedAt = now;
            setItem.run(JSON.stringify(p), itemId, threadId);
            event('turn-item.updated', p, itemId);
            if (!m) updated++;
          }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    return { threadId, updated, removed };
  } catch (e) {
    return { threadId, error: 'T3 Code sync failed: ' + e.message };
  } finally { db.close(); }
}

// T3 keeps one Claude CLI process per chat, and that process holds the
// conversation in memory: it reads the JSONL once, at start. So after a save
// we stop that chat's process when it's idle, and T3 starts a fresh one
// (with --resume) on the next message, which reads the edited file. Tested
// against T3 Code 0.1.x: an idle process exiting is treated as a normal stop.
const LIVE_RUN = new Set(['queued', 'preparing', 'starting', 'running', 'waiting']);

function threadBusy(db, threadId) {
  const row = db.prepare(
    `SELECT 1 FROM orchestration_v2_projection_runs
     WHERE thread_id = ? AND status IN (${[...LIVE_RUN].map(() => '?').join(',')}) LIMIT 1`)
    .get(threadId, ...LIVE_RUN);
  return !!row;
}

// PIDs of SDK-driven (stream-json) Claude processes for this session. An
// interactive `claude --resume` in someone's terminal doesn't match.
function claudeProcesses(sessionId) {
  if (process.platform === 'win32') return [];
  let out;
  try {
    out = require('child_process').execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  } catch { return []; }
  const pids = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2];
    if (!/(^|\/)claude(\.exe)?\s/.test(cmd) || !cmd.includes('--input-format stream-json')) continue;
    const ids = [...cmd.matchAll(/--(?:resume|session-id)[= ]([0-9a-f-]{36})/g)].map((x) => x[1]);
    if (ids.includes(sessionId)) pids.push(Number(m[1]));
  }
  return pids.filter((pid) => pid !== process.pid);
}

// Returns 'restarted' | 'not running' | 'busy' | 'unsupported'.
function restartT3Claude(sessionId, threadId) {
  if (process.platform === 'win32') return 'unsupported';
  let db;
  try { db = openT3Db(true); } catch { return 'unsupported'; }
  if (!db) return 'unsupported';
  try { if (threadBusy(db, threadId)) return 'busy'; }
  catch { return 'unsupported'; } // the save already landed; don't fail it over this
  finally { db.close(); }
  const pids = claudeProcesses(sessionId);
  if (!pids.length) return 'not running';
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  return 'restarted';
}

// Cheap change check for the open file, polled by the page. With
// ?size=&hash= (from the load) it also says whether the file only grew.
async function statFile(projectName, rel, query) {
  const file = await projectFile(projectName, rel);
  if (!file) return fail(400, 'Invalid path');
  let st;
  try { st = await fsp.stat(file); } catch { return json(200, { exists: false }); }
  const out = { exists: true, mtime: st.mtimeMs, size: st.size };
  const unchanged = Math.abs(st.mtimeMs - Number(query.get('mtime'))) <= 1 && st.size === Number(query.get('size'));
  if (query.has('hash') && !unchanged) {
    out.appendOnly = await onlyAppended(file, st, { size: Number(query.get('size')), hash: query.get('hash') });
  }
  return json(200, out);
}

// T3 Code's own view of the chats: its projects, and each Claude thread's
// title, mapped to the session file it lives in. The sidebar uses this so
// Lobotomy lists chats the way T3 does instead of by encoded folder name.
// Small tables only (threads, provider threads, projects): fast even when
// the database is tens of GB.
async function sessionIndex() {
  const idx = new Map(); // sessionId -> { folder, size, mtime }
  let dirs;
  try { dirs = await fsp.readdir(PROJECTS_ROOT, { withFileTypes: true }); } catch { return idx; }
  await Promise.all(dirs.filter((d) => d.isDirectory()).map(async (d) => {
    let names;
    try { names = await fsp.readdir(path.join(PROJECTS_ROOT, d.name)); } catch { return; }
    for (const n of names) if (n.endsWith('.jsonl')) idx.set(n.slice(0, -6), { folder: d.name });
  }));
  return idx;
}

async function listT3() {
  let db;
  try { db = openT3Db(true); } catch (e) { return json(200, { available: false, reason: e.message }); }
  if (!db) return json(200, { available: false });
  let rows, projects;
  try {
    rows = db.prepare(
      `SELECT t.thread_id, t.title, t.project_id, t.updated_at, t.archived_at,
              json_extract(t.payload_json, '$.worktreePath') AS worktree,
              json_extract(t.payload_json, '$.lineage.relationshipToParent') AS rel,
              json_extract(t.payload_json, '$.createdBy') AS created_by,
              json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS session_id
       FROM orchestration_v2_projection_threads t
       JOIN orchestration_v2_projection_provider_threads pt ON pt.thread_id = t.thread_id
       WHERE pt.driver = 'claudeAgent' AND t.deleted_at IS NULL`).all();
    projects = db.prepare(
      `SELECT project_id, title, workspace_root, archived_at FROM projection_projects WHERE deleted_at IS NULL`).all();
  } catch (e) {
    return json(200, { available: false, reason: 'Unrecognized T3 Code database: ' + e.message });
  } finally { db.close(); }
  const idx = await sessionIndex();
  const byProject = new Map(projects.map((p) => [p.project_id, {
    id: p.project_id, title: p.title, root: p.workspace_root, archived: !!p.archived_at, threads: [],
  }]));
  const seen = new Set();
  for (const r of rows) {
    const where = r.session_id && idx.get(r.session_id);
    if (!where || seen.has(r.session_id)) continue; // no transcript on disk (yet)
    seen.add(r.session_id);
    let proj = byProject.get(r.project_id);
    if (!proj) {
      proj = { id: r.project_id, title: 'Other', root: null, archived: false, threads: [] };
      byProject.set(r.project_id, proj);
    }
    proj.threads.push({
      threadId: r.thread_id,
      title: r.title || '(untitled)',
      sessionId: r.session_id,
      folder: where.folder,
      cwd: r.worktree || proj.root,
      updatedAt: Date.parse(r.updated_at) || 0,
      archived: !!r.archived_at,
      agent: r.rel === 'subagent' || r.created_by === 'agent',
    });
  }
  const out = [...byProject.values()].filter((p) => p.threads.length);
  for (const p of out) {
    p.threads.sort((a, b) => b.updatedAt - a.updatedAt);
    p.updatedAt = p.threads[0].updatedAt;
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return json(200, { available: true, projects: out });
}

// --- Dispatch ---------------------------------------------------------------

async function dispatch(req) {
  const seg = req.path.split('/').filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  const query = req.query || new URLSearchParams();
  if (seg[0] !== 'api') return fail(404, 'Unknown route');
  if (seg.length === 2 && seg[1] === 'info' && m === 'GET')
    return json(200, { version: VERSION, root: PROJECTS_ROOT, host: os.hostname().replace(/\.local$/, ''), platform: process.platform });
  if (seg.length === 2 && seg[1] === 't3' && m === 'GET') return listT3();
  if (seg.length === 2 && seg[1] === 'projects' && m === 'GET') return listProjects();
  if (seg.length === 4 && seg[1] === 'projects' && seg[3] === 'sessions' && m === 'GET') return listSessions(seg[2]);
  // /api/sessions/:name/:id is the original route; it's /api/jsonl for <id>.jsonl.
  if (seg.length === 4 && seg[1] === 'sessions' && m === 'GET') return getJsonl(seg[2], [seg[3] + '.jsonl'], query, true);
  if (seg.length === 4 && seg[1] === 'sessions' && m === 'PUT') return saveJsonl(seg[2], [seg[3] + '.jsonl'], req);
  if (seg.length >= 3 && seg[1] === 'jsonl' && m === 'GET') return getJsonl(seg[2], seg.slice(3), query);
  if (seg.length >= 3 && seg[1] === 'jsonl' && m === 'PUT') return saveJsonl(seg[2], seg.slice(3), req);
  if (seg.length >= 3 && seg[1] === 'files' && m === 'GET') return listFiles(seg[2], seg.slice(3));
  if (seg.length >= 4 && seg[1] === 'stat' && m === 'GET') return statFile(seg[2], seg.slice(3), query);
  if (seg.length >= 4 && seg[1] === 'file') {
    const file = await projectFile(seg[2], seg.slice(3));
    if (!file) return fail(400, 'Invalid path');
    if (m === 'GET') return getFile(file);
    if (m === 'PUT') return putFile(file, req);
    if (m === 'DELETE') return deleteFile(file, req);
  }
  return fail(404, 'Unknown API route');
}

async function safeDispatch(req) {
  try { return await dispatch(req); }
  catch (e) { return e.status ? fail(e.status, e.message) : fail(500, 'Server error: ' + e.message); }
}

// --- Remote helper over a terminal -------------------------------------------
//
// The desktop app types a one-line loader into a T3 terminal, the loader puts
// the tty in raw mode, prints "@@LOB LOADER", reads this file as one base64
// line, and calls serveStdio(). Everything after that is base64 lines, so no
// byte the terminal could interpret ever crosses it.
//
//   app -> helper   Q <base64 gzip JSON {id, method, path, query, headers, body(base64)}>
//                   A <id> <seq>          ack of a response chunk
//   helper -> app   @@LOB READY <version>
//                   @@LOB R <id> <seq> <last 0|1> <base64 chunk of gzip JSON response>
//
// A response goes out in CHUNK-byte pieces with at most WINDOW unacked, so a
// big file never piles up more than a few hundred KB in T3's terminal buffer
// (it resyncs from a bounded snapshot past 8 MiB and would lose data).

const CHUNK = 48 * 1024;
const WINDOW = 6;
// base64 grows a body by 4/3, and the JSON around it must stay one V8 string
// (~512 MB), so bigger bodies get a 413 instead of a dropped connection.
const MAX_REMOTE_BODY = 360 * 1024 * 1024;

function serveStdio(leftover) {
  const zlib = require('zlib');
  const out = (line) => process.stdout.write(line + '\n');
  const pending = new Map(); // id -> { chunks, next, acked }
  const pump = (id) => {
    const p = pending.get(id);
    if (!p) return;
    while (p.next < p.chunks.length && p.next - p.acked < WINDOW) {
      const seq = p.next++;
      out(`@@LOB R ${id} ${seq} ${seq === p.chunks.length - 1 ? 1 : 0} ${p.chunks[seq]}`);
    }
    if (p.acked >= p.chunks.length) pending.delete(id);
  };
  const pack = (res) => zlib.gzipSync(JSON.stringify({
    status: res.status, headers: res.headers || {}, body: (res.body || Buffer.alloc(0)).toString('base64'),
  })).toString('base64');
  const respond = (id, res) => {
    let packed;
    try {
      if (res.body && res.body.length > MAX_REMOTE_BODY) {
        res = fail(413, `Too big to send from a remote machine (${Math.round(res.body.length / 1048576)} MB; the limit is ${MAX_REMOTE_BODY / 1048576} MB).`);
      }
      packed = pack(res);
    } catch (e) { packed = pack(fail(500, 'Could not encode the response: ' + e.message)); }
    const chunks = [];
    for (let i = 0; i < packed.length; i += CHUNK) chunks.push(packed.slice(i, i + CHUNK));
    if (!chunks.length) chunks.push('');
    pending.set(id, { chunks, next: 0, acked: 0 });
    pump(id);
  };
  const handle = (line) => {
    line = line.replace(/\r$/, '');
    if (line.startsWith('A ')) {
      const [, id, seq] = line.split(' ');
      const p = pending.get(id);
      if (p) { p.acked = Math.max(p.acked, Number(seq) + 1); pump(id); }
    } else if (line.startsWith('Q ')) {
      let msg;
      try { msg = JSON.parse(zlib.gunzipSync(Buffer.from(line.slice(2), 'base64')).toString('utf8')); }
      catch { return; }
      safeDispatch({
        method: msg.method, path: msg.path, query: new URLSearchParams(msg.query || ''),
        headers: msg.headers || {}, body: Buffer.from(msg.body || '', 'base64'),
      }).then((res) => respond(String(msg.id), res));
    } else if (line === 'BYE') {
      process.exit(0);
    }
  };
  let buf = leftover || '';
  const drain = () => {
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) handle(l); }
  };
  process.stdin.setEncoding('latin1');
  process.stdin.on('data', (d) => { buf += d; drain(); });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
  out(`@@LOB READY ${VERSION}`);
  drain();
}

module.exports = { dispatch: safeDispatch, serveStdio, PROJECTS_ROOT, VERSION, MAX_BODY, safeJoin, extractText, syncToT3, assistantTexts };
