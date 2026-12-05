#!/usr/bin/env node
'use strict';

/*
 * Claude Lobotomy, browser version. Serves public/ and the API from
 * core/lobotomy-core.js on 127.0.0.1. The desktop app (electron/) is the
 * other way to run it, and the one that reaches other machines.
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');
const core = require('./core/lobotomy-core');

// --- Config ---------------------------------------------------------------

const PROJECTS_ROOT = core.PROJECTS_ROOT;
const PUBLIC_DIR = path.join(__dirname, 'public');

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : null;
};
let PORT = Number(getArg('--port') || process.env.PORT || 4517);
// Must be a valid TCP port. This also guarantees the value is a plain integer
// with no shell metacharacters before it is ever used to open a browser.
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) PORT = 4517;
const NO_OPEN = args.includes('--no-open');
const MAX_BODY = core.MAX_BODY;

// --- Small helpers --------------------------------------------------------

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body)
    ? body
    : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body)
      ? 'application/json; charset=utf-8'
      : headers['Content-Type'] || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function fail(res, status, message) {
  send(res, status, { error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Reject path traversal; ensure the resolved path stays inside `root`.
const { dispatch, safeJoin } = core;

// --- Static file serving --------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = decodeURIComponent(rel.split('?')[0]);
  const file = safeJoin(PUBLIC_DIR, ...rel.split('/').filter(Boolean));
  if (!file) return fail(res, 400, 'Bad path');
  try {
    const data = await fsp.readFile(file);
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  } catch {
    fail(res, 404, 'Not found');
  }
}

// --- Router ---------------------------------------------------------------

const LOOPBACK = ['localhost', '127.0.0.1', '::1'];

const server = http.createServer(async (req, res) => {
  try {
    // Defense-in-depth for a tool that reads/writes private session files.
    // The socket is already bound to 127.0.0.1, but a malicious web page could
    // still try to reach it. Reject any Host that isn't loopback (blocks DNS
    // rebinding) and any cross-origin state-changing request (blocks CSRF).
    const hostHeader = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (hostHeader && !LOOPBACK.includes(hostHeader)) return fail(res, 403, 'Forbidden host');
    if (req.method !== 'GET' && req.headers.origin) {
      let originHost = null;
      try { originHost = new URL(req.headers.origin).hostname.replace(/^\[|\]$/g, ''); } catch { /* malformed */ }
      if (!LOOPBACK.includes(originHost)) return fail(res, 403, 'Cross-origin request blocked');
    }

    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;

    if (p.startsWith('/api/')) {
      let body = Buffer.alloc(0);
      if (req.method === 'PUT' || req.method === 'POST') {
        try { body = await readBody(req); } catch (e) { return fail(res, 413, e.message); }
      }
      const out = await dispatch({ method: req.method, path: p, query: url.searchParams, headers: req.headers, body });
      res.writeHead(out.status, { 'Cache-Control': 'no-store', ...out.headers });
      return res.end(out.body);
    }

    // Static
    if (req.method === 'GET') return await serveStatic(res, p);
    fail(res, 405, 'Method not allowed');
  } catch (e) {
    fail(res, 500, 'Server error: ' + e.message);
  }
});

// Bind to loopback only — never expose Claude's session files to the LAN.
server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log('\n  Claude Lobotomy 🧠');
  console.log('  ─────────────────────');
  console.log(`  Projects: ${PROJECTS_ROOT}`);
  console.log(`  Serving:  ${url}\n`);
  if (!NO_OPEN) {
    // `url` contains only "http://localhost:<integer>" — no user-controlled
    // text — but we still avoid a shell where we can. `start` is a cmd.exe
    // builtin, so Windows needs one; the numeric-only PORT makes it safe.
    if (process.platform === 'win32') exec(`start "" "${url}"`, () => {});
    else if (process.platform === 'darwin') execFile('open', [url], () => {});
    else execFile('xdg-open', [url], () => {});
  }
});
