'use strict';

// T3 Connect client for the desktop app's main process: Clerk sign-in, a DPoP
// key, the relay, environment sessions, and the RPC socket. Ported from
// some-du6e/tern (poc/public/t3.js), whose docs/t3-connect.md describes the
// protocol. Running in Node instead of a browser means:
//   - Clerk is called directly. Node's fetch sends no Origin, so tern's proxy
//     isn't needed.
//   - The DPoP key is an extractable JWK, saved through the encrypted store.

const zlib = require('zlib');

const RELAY_URL = 'https://relay.t3.codes';
const CLERK_FAPI = 'https://clerk.t3.codes/v1';
const CLERK_TEMPLATE = 't3-relay';
const PROTOCOL = '2';
const CLIENT_LABEL = 'Claude Lobotomy';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));
const sha256 = async (text) => b64url(await subtle.digest('SHA-256', enc.encode(text)));
const form = (fields) => new URLSearchParams(fields).toString();
const jwtExp = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp;

class T3Error extends Error {
  constructor(message, detail) {
    super(message);
    this.detail = detail;
  }
}

async function readJson(response, what) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) {
    const reason =
      body.errors?.[0]?.long_message ??
      body.errors?.[0]?.message ??
      ([body._tag, body.reason, body.dpopFailureReason].filter(Boolean).join(' ') || body.message || '');
    throw new T3Error(`${what} failed (${response.status}) ${reason}`.trim(), body);
  }
  return body;
}

// ---------- Clerk (native Frontend API) ----------

class Clerk {
  constructor(store) {
    this.store = store;
    this.token = null;
  }

  get signedIn() { return !!this.store.get('clerkClient'); }

  async fapi(path, fields) {
    const url = `${CLERK_FAPI}${path}${path.includes('?') ? '&' : '?'}_is_native=1`;
    const response = await fetch(url, {
      method: fields ? 'POST' : 'GET',
      headers: {
        authorization: this.store.get('clerkClient') || '',
        'content-type': 'application/x-www-form-urlencoded',
      },
      ...(fields ? { body: form(fields) } : {}),
    });
    const rotated = response.headers.get('authorization');
    if (rotated) this.store.set('clerkClient', rotated);
    return readJson(response, `Clerk ${path.split('?')[0]}`);
  }

  async startSignIn(email) {
    const { response } = await this.fapi('/client/sign_ins', { identifier: email });
    const factors = response.supported_first_factors ?? [];
    const emailCode = factors.find((f) => f.strategy === 'email_code');
    this.pending = {
      id: response.id,
      email,
      hasPassword: factors.some((f) => f.strategy === 'password'),
      emailAddressId: emailCode?.email_address_id ?? null,
    };
    return { hasPassword: this.pending.hasPassword, hasEmailCode: !!this.pending.emailAddressId };
  }

  async sendEmailCode() {
    const p = this.pending;
    if (!p) throw new T3Error('Start sign-in first.');
    if (!p.emailAddressId) throw new T3Error('This account has no email-code sign-in.');
    await this.fapi(`/client/sign_ins/${p.id}/prepare_first_factor`, {
      strategy: 'email_code',
      email_address_id: p.emailAddressId,
    });
  }

  async finishSignIn({ code, password }) {
    const p = this.pending;
    if (!p) throw new T3Error('Start sign-in first.');
    const fields = code ? { strategy: 'email_code', code } : { strategy: 'password', password };
    const { response } = await this.fapi(`/client/sign_ins/${p.id}/attempt_first_factor`, fields);
    if (response.status !== 'complete') {
      throw new T3Error(`Sign-in needs another step (${response.status}), which Claude Lobotomy doesn't support yet.`);
    }
    this.store.set('email', p.email);
    this.pending = null;
    this.token = null; // never reuse a JWT fetched for a previous account
  }

  async sessionId() {
    const { response } = await this.fapi('/client');
    const id = response?.last_active_session_id ?? response?.sessions?.[0]?.id;
    if (!id) throw new T3Error('Not signed in to T3 Connect.');
    return id;
  }

  /** A Clerk session JWT with the relay audience. Lives about a minute. */
  async relayToken() {
    if (this.token && jwtExp(this.token) - Date.now() / 1000 > 10) return this.token;
    const sid = await this.sessionId();
    const { jwt } = await this.fapi(`/client/sessions/${sid}/tokens/${CLERK_TEMPLATE}`, {});
    this.token = jwt;
    return jwt;
  }

  async signOut() {
    try {
      const sid = await this.sessionId();
      await this.fapi(`/client/sessions/${sid}/end`, {});
    } catch { /* already gone */ }
    this.token = null;
    this.store.delete('clerkClient');
    this.store.delete('email');
  }
}

// ---------- DPoP key ----------

class DpopKey {
  static async load(store) {
    let jwk = store.get('dpopKey');
    if (!jwk) {
      const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
      jwk = await subtle.exportKey('jwk', pair.privateKey);
      store.set('dpopKey', jwk);
    }
    const privateKey = await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pub = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    // RFC 7638: members in lexicographic order, no whitespace.
    const thumbprint = await sha256(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`);
    return new DpopKey(privateKey, pub, thumbprint);
  }

  constructor(privateKey, jwk, thumbprint) {
    this.privateKey = privateKey;
    this.jwk = jwk;
    this.thumbprint = thumbprint;
    this.skew = 0; // seconds to add to our clock, learned from a time_window failure
  }

  /** A single-use proof for one request. `boundToken` fills `ath`. */
  async proof(method, url, boundToken) {
    const htu = new URL(url);
    htu.search = '';
    htu.hash = '';
    const payload = {
      htm: method,
      htu: htu.toString(),
      jti: globalThis.crypto.randomUUID(),
      iat: Math.floor(Date.now() / 1000) + this.skew,
      ...(boundToken ? { ath: await sha256(boundToken) } : {}),
    };
    const input = `${b64urlJson({ typ: 'dpop+jwt', alg: 'ES256', jwk: this.jwk })}.${b64urlJson(payload)}`;
    const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.privateKey, enc.encode(input));
    return `${input}.${b64url(signature)}`;
  }
}

// ---------- Relay ----------

class Relay {
  constructor(clerk, key) {
    this.clerk = clerk;
    this.key = key;
    this.access = null;
    this.gen = 0;
  }

  /** Forget the relay token; called on every account change. */
  reset() {
    this.access = null;
    this.gen++;
  }

  async accessToken() {
    if (this.access && this.access.expiresAt - Date.now() > 60_000) return this.access.token;
    const gen = this.gen;
    const url = `${RELAY_URL}/v1/client/dpop-token`;
    const body = await readJson(
      await fetch(url, {
        method: 'POST',
        headers: { dpop: await this.key.proof('POST', url), 'content-type': 'application/x-www-form-urlencoded' },
        body: form({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          subject_token: await this.clerk.relayToken(),
          subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
          requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          resource: RELAY_URL,
          scope: 'environment:connect environment:status',
          client_id: 't3-web',
        }),
      }),
      'Relay token exchange',
    );
    if (gen !== this.gen) throw new T3Error('Signed out of T3 Connect.');
    this.access = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  async dpopPost(path, json) {
    const url = `${RELAY_URL}${path}`;
    const token = await this.accessToken();
    return readJson(
      await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await this.key.proof('POST', url, token),
          ...(json ? { 'content-type': 'application/json' } : {}),
        },
        ...(json ? { body: JSON.stringify(json) } : {}),
      }),
      `Relay ${path}`,
    );
  }

  async listEnvironments() {
    const body = await readJson(
      await fetch(`${RELAY_URL}/v1/environments`, {
        headers: { authorization: `Bearer ${await this.clerk.relayToken()}` },
      }),
      'List environments',
    );
    return body.environments || [];
  }

  status(environmentId) {
    return this.dpopPost(`/v1/environments/${encodeURIComponent(environmentId)}/status`);
  }

  connect(environmentId) {
    return this.dpopPost(`/v1/environments/${encodeURIComponent(environmentId)}/connect`, {
      clientProofKeyThumbprint: this.key.thumbprint,
    });
  }
}

// ---------- Environment sessions ----------
//
// A session is { environmentId, label, httpBaseUrl, wsBaseUrl, auth, accessToken, expiresAt }
// where auth is 'dpop' (T3 Connect, 1 hour) or 'bearer' (pairing link, 30 days).

async function exchangeCredential(httpBaseUrl, credential, key) {
  const url = new URL('/oauth/token', httpBaseUrl).toString();
  return readJson(
    await fetch(url, {
      method: 'POST',
      headers: {
        ...(key ? { dpop: await key.proof('POST', url) } : {}),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: credential,
        subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        client_label: CLIENT_LABEL,
        client_device_type: 'desktop',
      }),
    }),
    'Environment token exchange',
  );
}

/** T3 Connect: relay connect, then trade the bootstrap credential with the environment. */
async function openRelaySession(relay, environmentId, label) {
  const connected = await relay.connect(environmentId);
  const { httpBaseUrl, wsBaseUrl } = connected.endpoint;
  const body = await exchangeCredential(httpBaseUrl, connected.credential, relay.key);
  return {
    environmentId, label, httpBaseUrl, wsBaseUrl, auth: 'dpop',
    accessToken: body.access_token, expiresAt: Date.now() + body.expires_in * 1000,
  };
}

/** A `t3 pair` link: https://host/pair#token=... -> 30-day bearer session. */
async function openPairedSession(pairingUrl) {
  let u;
  try { u = new URL(pairingUrl.trim()); } catch { throw new T3Error("That doesn't look like a pairing link."); }
  const token = new URLSearchParams(u.hash.replace(/^#/, '')).get('token') || u.searchParams.get('token');
  if (!token) throw new T3Error('The pairing link has no #token=… part.');
  const loopback = /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new T3Error('Pairing links must use https:// (plain http:// only works for this computer).');
  }
  const httpBaseUrl = `${u.protocol}//${u.host}`;
  const descriptor = await readJson(await fetch(new URL('/.well-known/t3/environment', httpBaseUrl)), 'Environment lookup');
  const body = await exchangeCredential(httpBaseUrl, token, null);
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label || u.host,
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace(/^http/, 'ws'),
    auth: 'bearer',
    accessToken: body.access_token,
    expiresAt: Date.now() + (body.expires_in || 2592000) * 1000,
  };
}

async function authHeaders(session, key, method, url, bound) {
  if (session.auth === 'bearer') return { authorization: `Bearer ${session.accessToken}` };
  return {
    authorization: `DPoP ${session.accessToken}`,
    dpop: await key.proof(method, url, bound ?? session.accessToken),
  };
}

async function socketUrl(key, session) {
  const mint = async (path) => {
    const url = new URL(path, session.httpBaseUrl).toString();
    return fetch(url, {
      method: 'POST',
      headers: { ...(await authHeaders(session, key, 'POST', url)), 'x-t3-orchestration-protocol': PROTOCOL },
    });
  };
  // Servers older than ticket audiences only have the bare route.
  let response = await mint('/api/auth/websocket-ticket/rpc');
  if (response.status === 404) response = await mint('/api/auth/websocket-ticket');
  const { ticket } = await readJson(response, 'WebSocket ticket');
  const ws = new URL(session.wsBaseUrl);
  ws.pathname = ws.pathname === '' || ws.pathname === '/' ? '/ws' : ws.pathname;
  const proofUrl = `${ws.protocol === 'wss:' ? 'https:' : 'http:'}//${ws.host}${ws.pathname}`;
  ws.searchParams.set('orchestrationProtocol', PROTOCOL);
  ws.searchParams.set('wsTicket', ticket);
  // The upgrade proof names the socket as an HTTP URL and binds the ticket.
  if (session.auth === 'dpop') ws.searchParams.set('dpop', await key.proof('GET', proofUrl, ticket));
  ws.searchParams.set('clientSurface', 'desktop');
  ws.searchParams.set('connectionMethod', session.auth === 'dpop' ? 'relay' : 'direct');
  return ws.toString();
}

// ---------- Effect RPC over WebSocket (JSON serialization) ----------

const CALL_TIMEOUT = 30_000;

// An encoded Effect Cause is a tree ({_tag:'Fail', error}, {_tag:'Die', defect},
// {_tag:'Sequential'|'Parallel', left, right}, ...); older servers sent an
// array. Returns the first Fail's error, else the first Die's defect.
function causeError(cause) {
  const nodes = [];
  const walk = (c) => {
    if (!c || typeof c !== 'object') return;
    if (Array.isArray(c)) return c.forEach(walk);
    if (c._tag === 'Sequential' || c._tag === 'Parallel') { walk(c.left); walk(c.right); return; }
    nodes.push(c);
  };
  walk(cause);
  const fail = nodes.find((c) => c._tag === 'Fail');
  if (fail) return fail.error;
  const die = nodes.find((c) => c._tag === 'Die');
  if (die) return die.defect;
  return nodes[0] ?? cause;
}

class Rpc {
  static async open(key, session) {
    const rpc = new Rpc();
    rpc.session = session;
    rpc.key = key;
    const url = await socketUrl(key, session);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => { reject(new T3Error('Connecting to the machine timed out')); try { ws.close(); } catch {} }, 20_000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new T3Error('Could not open a connection to the machine')); };
      rpc.ws = ws;
    });
    rpc.seen = Date.now();
    rpc.ws.onmessage = (event) => { rpc.seen = Date.now(); rpc.receive(event.data); };
    rpc.ws.onclose = (event) => rpc.shutdown(event);
    rpc.ping = setInterval(() => {
      if (Date.now() - rpc.seen > 15_000) return rpc.shutdown({ code: 4000, reason: 'no pong' });
      rpc.send({ _tag: 'Ping' });
    }, 5_000);
    return rpc;
  }

  constructor() {
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.onclose = () => {};
  }

  shutdown(event) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.ping);
    this.ws.onclose = this.ws.onmessage = null;
    try { if (this.ws.readyState <= 1) this.ws.close(); } catch {}
    this.onclose(event);
    for (const pending of this.pending.values()) pending.fail(new T3Error('Connection closed'));
    this.pending.clear();
  }

  send(message) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  receive(data) {
    let parsed;
    try { parsed = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message._tag === 'Pong') continue;
      if (message._tag === 'Defect') { this.close(); continue; }
      const pending = this.pending.get(String(message.requestId));
      if (!pending) continue;
      if (message._tag === 'Chunk') {
        // The server sends nothing more on this stream until we Ack.
        this.send({ _tag: 'Ack', requestId: message.requestId });
        pending.chunk(message.values);
      } else if (message._tag === 'Exit') {
        this.pending.delete(String(message.requestId));
        const exit = message.exit;
        if (exit._tag === 'Success') pending.done(exit.value);
        else {
          let error;
          try { error = causeError(exit.cause); } catch { error = undefined; }
          pending.fail(new T3Error(String(error?.message ?? error?._tag ?? 'RPC failed'), error));
        }
      }
    }
  }

  request(tag, payload, handlers) {
    const id = this.nextId++;
    this.pending.set(String(id), handlers);
    this.send({ _tag: 'Request', id, tag, payload, headers: [] });
    return id;
  }

  /** A call that hasn't answered in `ms` fails, and drops the connection
   *  (its side effect is unknown, so the caller should start clean). */
  call(tag, payload = {}, ms = CALL_TIMEOUT) {
    if (this.closed) return Promise.reject(new T3Error('Connection closed'));
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(String(id))) return;
        fail(new T3Error(`${tag} timed out`));
        this.close();
      }, ms);
      const id = this.request(tag, payload, {
        chunk() {},
        done: (v) => { clearTimeout(timer); done(v); },
        fail: (e) => { clearTimeout(timer); fail(e); },
      });
    });
  }

  /** Calls onValue for each streamed item. Returns a function that cancels. */
  stream(tag, payload, onValue, onEnd = () => {}) {
    const id = this.request(tag, payload, {
      chunk: (values) => values.forEach(onValue),
      done: () => onEnd(null),
      fail: (error) => onEnd(error),
    });
    return () => {
      if (this.pending.delete(String(id))) this.send({ _tag: 'Interrupt', requestId: id, interruptors: [] });
    };
  }

  close() {
    if (this.ws) this.shutdown({ code: 1000, reason: 'closed' });
  }
}

module.exports = {
  T3Error, Clerk, DpopKey, Relay, Rpc, causeError,
  openRelaySession, openPairedSession, readJson, zlib,
};
