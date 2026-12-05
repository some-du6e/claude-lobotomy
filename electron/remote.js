'use strict';

// Runs the Lobotomy core on another machine through a T3 terminal.
//
// T3's own file RPCs can't do this job: reads stop at 1 MiB, writes only work
// inside registered projects, and there's no delete or mtime check. So we open
// a private terminal (terminal.open + terminal.attach), type a one-line Node
// loader into it, send core/lobotomy-core.js as one base64 line, and from then
// on speak the line protocol documented in core/lobotomy-core.js serveStdio().
// Same code, same safety checks, as on this computer.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Rpc, T3Error } = require('./t3');

const CORE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'core', 'lobotomy-core.js'), 'utf8');
const CORE_LINE = zlib.gzipSync(CORE_SOURCE).toString('base64');
const WRITE_SLICE = 60000; // terminal.write takes at most 65,536 characters
const CLEAR_EVERY = 2 * 1024 * 1024; // keep T3's stored scrollback small

// No quote characters at all (strings come from regex .source), so it passes
// through bash, zsh, fish and PowerShell inside single quotes. The marker is
// split so the shell's echo of this command can't be mistaken for it.
const LOADER = [
  'process.stdin.isTTY&&process.stdin.setRawMode(true)',
  'var N=String.fromCharCode(10),b=[].join(),z=require(/zlib/.source)',
  'process.stdin.setEncoding(/latin1/.source)',
  'var h=function(d){b+=d;var i=b.indexOf(N);if(i<0)return;process.stdin.removeListener(/data/.source,h);' +
    'var m={exports:{}};new Function(/module/.source,/exports/.source,/require/.source,' +
    'z.gunzipSync(Buffer.from(b.slice(0,i).trim(),/base64/.source)).toString())(m,m.exports,require);' +
    'm.exports.serveStdio(b.slice(i+1))}',
  'process.stdin.on(/data/.source,h)',
  'process.stdout.write(/@@LOB LOADE/.source+/R/.source+N)',
].join(';');

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\r/g, '');

class RemoteMachine {
  /**
   * getSession() -> a live environment session (renewed as needed)
   * key          -> DpopKey
   * label        -> shown in errors
   */
  constructor({ getSession, key, label, onStatus }) {
    this.getSession = getSession;
    this.key = key;
    this.label = label;
    this.onStatus = onStatus || (() => {});
    this.ready = false;
    this.starting = null;
    this.reqs = new Map();
    this.nextId = 0;
    this.buf = '';
    this.tail = '';
    this.waiters = [];
    this.sinceClear = 0;
    this.wq = Promise.resolve();
  }

  async request(req) {
    await this.ensure();
    const id = String(++this.nextId);
    const msg = {
      id,
      method: req.method,
      path: req.path,
      query: req.query || '',
      headers: req.headers || {},
      body: req.body ? Buffer.from(req.body).toString('base64') : '',
    };
    const line = 'Q ' + zlib.gzipSync(JSON.stringify(msg)).toString('base64') + '\n';
    const done = new Promise((resolve, reject) => {
      // Generous: a 400 MB session save is a lot of terminal writes.
      const ms = 60_000 + Math.ceil(line.length / 50_000) * 1000;
      const timer = setTimeout(() => {
        this.reqs.delete(id);
        reject(new T3Error(`${this.label} didn't answer in time`));
      }, ms);
      this.reqs.set(id, { chunks: [], total: -1, got: 0, resolve, reject, timer });
    });
    for (let i = 0; i < line.length; i += WRITE_SLICE) {
      this.write(line.slice(i, i + WRITE_SLICE)).catch((e) => this.fail(id, e));
    }
    return done;
  }

  fail(id, error) {
    const r = this.reqs.get(id);
    if (!r) return;
    clearTimeout(r.timer);
    this.reqs.delete(id);
    r.reject(error);
  }

  ensure() {
    if (this.ready) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.start().catch((e) => { this.reset(e); throw e; }).finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  async start() {
    this.onStatus('connecting');
    const session = await this.getSession();
    let os = 'linux';
    try {
      const d = await (await fetch(new URL('/.well-known/t3/environment', session.httpBaseUrl))).json();
      os = d.platform?.os || os;
    } catch { /* assume POSIX */ }
    this.rpc = await Rpc.open(this.key, session);
    this.rpc.onclose = () => this.reset(new T3Error(`Lost the connection to ${this.label}`));
    this.ids = { threadId: 'claude-lobotomy', terminalId: 'lob-' + Math.random().toString(36).slice(2, 10) };
    this.onStatus('starting helper');
    await this.rpc.call('terminal.open', {
      ...this.ids, cwd: os === 'windows' || os === 'win32' ? 'C:\\' : '/', cols: 200, rows: 50,
    });
    this.stopAttach = this.rpc.stream('terminal.attach', this.ids, (ev) => this.onTerminal(ev),
      (err) => this.reset(err || new T3Error(`The helper on ${this.label} stopped`)));
    // Leading space keeps it out of shell history where HISTCONTROL=ignorespace.
    await this.write(` node -e '${LOADER}'\r`);
    await this.waitFor('LOADER', 25_000,
      "Couldn't start Node on it. Claude Lobotomy needs `node` on that machine's PATH.");
    await this.write(CORE_LINE + '\n');
    await this.waitFor('READY', 20_000, "The helper didn't start.");
    this.ready = true;
    this.onStatus('ready');
  }

  write(data) {
    const rpc = this.rpc;
    const ids = this.ids;
    const p = this.wq.then(() => {
      if (!rpc || rpc.closed) throw new T3Error(`Not connected to ${this.label}`);
      return rpc.call('terminal.write', { ...ids, data });
    });
    this.wq = p.catch(() => {});
    return p;
  }

  waitFor(word, ms, hint) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        const seen = stripAnsi(this.tail).trim().split('\n').slice(-4).join(' / ');
        reject(new T3Error(`${hint}${seen ? ` Terminal said: ${seen.slice(-300)}` : ''}`));
      }, ms);
      const waiter = { word, resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      this.waiters.push(waiter);
    });
  }

  onTerminal(ev) {
    if (ev.type === 'output') this.feed(ev.data);
    else if (ev.type === 'exited' || ev.type === 'closed') this.reset(new T3Error(`The helper on ${this.label} exited`));
    else if (ev.type === 'snapshot' && ev.snapshot && ev.snapshot.history && !this.ready) this.feed(ev.snapshot.history);
  }

  feed(data) {
    this.tail = (this.tail + data).slice(-4000);
    this.buf += data;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r/g, '');
      this.buf = this.buf.slice(i + 1);
      const k = line.indexOf('@@LOB ');
      if (k >= 0) this.onLine(line.slice(k + 6));
    }
  }

  onLine(l) {
    const parts = l.split(' ');
    const tag = parts[0];
    if (tag === 'LOADER' || tag === 'READY') {
      const w = this.waiters.find((x) => x.word === tag);
      if (w) { this.waiters = this.waiters.filter((x) => x !== w); w.resolve(); }
      return;
    }
    if (tag !== 'R') return;
    const [, id, seqS, lastS, chunk = ''] = parts;
    const seq = Number(seqS);
    this.write(`A ${id} ${seq}\n`).catch(() => {});
    const r = this.reqs.get(id);
    if (!r || r.chunks[seq] !== undefined) return;
    r.chunks[seq] = chunk;
    r.got++;
    this.sinceClear += chunk.length;
    if (lastS === '1') r.total = seq + 1;
    if (r.total < 0 || r.got < r.total) return;
    clearTimeout(r.timer);
    this.reqs.delete(id);
    try {
      const res = JSON.parse(zlib.gunzipSync(Buffer.from(r.chunks.join(''), 'base64')).toString('utf8'));
      r.resolve({ status: res.status, headers: res.headers, body: Buffer.from(res.body, 'base64') });
    } catch (e) {
      r.reject(new T3Error('Garbled answer from ' + this.label + ': ' + e.message));
    }
    if (this.sinceClear > CLEAR_EVERY) {
      this.sinceClear = 0;
      this.rpc.call('terminal.clear', this.ids).catch(() => {});
    }
  }

  reset(error) {
    const wasReady = this.ready;
    this.ready = false;
    for (const w of this.waiters) w.reject(error);
    this.waiters = [];
    for (const id of [...this.reqs.keys()]) this.fail(id, error);
    if (this.stopAttach) { try { this.stopAttach(); } catch {} this.stopAttach = null; }
    if (this.rpc && !this.rpc.closed) {
      const rpc = this.rpc;
      rpc.call('terminal.close', { ...this.ids, deleteHistory: true }).catch(() => {}).finally(() => rpc.close());
    }
    this.rpc = null;
    this.buf = '';
    if (wasReady) this.onStatus('disconnected');
  }

  async close() {
    if (this.rpc && !this.rpc.closed) {
      try { await this.write('BYE\n'); } catch {}
    }
    this.reset(new T3Error('Closed'));
  }
}

module.exports = { RemoteMachine, LOADER };
