// SPDX-License-Identifier: GPL-3.0-only
import { connect } from 'cloudflare:sockets';
import { RouteHistory, RoutePreference } from './route-history.js';
import { append, b64, binary, EMPTY, KiB, LaneFault, MAX_PACKET, MiB, random, subtle, view } from './relay-primitives.js';
import { advanceCounter, clientDownlinkMaterial, createCTR, makeHead, obfuscationCipher, packetSize, PacketAssembly, readHead } from './transport-crypto.js';
import { connectKWS, createTCPEngine, createUpstreamDial, dcIndex, dialKWS, dialUpstream, FIRST_RESPONSE_MAX_MS, FIRST_RESPONSE_MS, kwsHosts, peerFeedback, releaseSocket, releaseUpgrade, responseLimit, safeClose, selectUpstream, TCPPeer, telegramTCP, telegramTCPAlternates, UpstreamRouter, zwsHosts } from './upstream.js';
import { runBridge } from './bridge.js';
import { adminPath, loginResponse, logoutPath, portalResponse, publicHomeResponse } from './admin-ui.js';
import { htmlResponse, noStore, overloaded, permissions, publicHtmlResponse, unavailable } from './http-responses.js';
// Derived from ToiCF/CF-Workers-TGProxy, e565c57ff58656fd544755f67e1c266148c0b88f, with modifications through 2026-11-20.

/* @inline route-history.js */

/* @inline relay-primitives.js */

/* @inline http-responses.js */
const WINDOW = 4 * MiB;
const DOWN_FRAME = 64 * KiB;
const TCP_INITIAL_READ = 8 * KiB;
const TCP_READ_HEADROOM = 24 * KiB;
const CRYPT_CHUNK = 512 * KiB;
const SOCKET_BUFFER = 2 * MiB;
const LANE_BUFFER_LIMIT = 32 * MiB;
const SESSION_BUFFER_LIMIT = 36 * MiB;
const INSTANCE_BUFFER_LIMIT = 40 * MiB;
const MAX_MESSAGE = 2 * MiB;
const MAX_FRAME = MiB;
const PACK = 32 * KiB, BULK_PACK = 256 * KiB;
function packLimit(first) {
  // Merge ready media chunks of moderate size. Large chunks bypass the copy.
  return first >= 64 * KiB && first < 128 * KiB ? BULK_PACK : PACK;
}
const OPEN = 1, DATA = 2, CLOSE = 3, CREDIT = 4, PING = 5, PONG = 6, WELCOME = 17;
const BOOTSTRAP = 1, SESSION = 2, RENEWAL = 3, PORTAL_SESSION = 4;
const BOOT_LIFETIME = 120, TICKET_LIFETIME = 300, GRANT_LIFETIME = 12 * 3600;
const FAST_TICKET_LIFETIME = 90, PORTAL_LIFETIME = 30 * 60;
const MAX_SID = 0xffffff;
const SESSION_EXPIRED_CLOSE = 4001;
const ADMIN_BODY_LIMIT = 1024;
const FIRST_TCP_WRITE_MS = 5500;
const FIRST_PACKET_MS = 8000;
const FIRST_PACKET_MAX_MS = 24000;
const textEncoder = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const hexString = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const hex = value => Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
// A canonical 32-byte base64url token has two zero padding bits.
const canonicalTokenPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const accessCodePattern = /^[0-9a-f]{64}$/i;

function decodeToken(value) {
  if (typeof value !== 'string' || !canonicalTokenPattern.test(value)) return null;
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
}

function equalBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(a, b);
  let mismatch = 0;
  for (let i = 0; i < a.byteLength; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}


function canonicalHost(url) {
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.port || host.length > 253) return null;
  if (!host.includes('.') || !/[a-z]/.test(host.split('.').at(-1))) return null;
  return host.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ? host : null;
}

const importMAC = key => subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const derivationSalt = textEncoder.encode('cf-tgproxy-portal-v1');
// The offline setup tool fills this value in the private Dashboard copy.
const dashboardSeed = '';
const configurations = new Map();
const inFlightConfigs = new WeakMap();
const MAX_CONFIGURATIONS = 8;
let storedSeed;

async function derivePasswordSeed(password, host) {
  const key = await subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
  return subtle.deriveBits({
    name: 'PBKDF2',
    hash: 'SHA-256',
    salt: textEncoder.encode('cf-tgproxy-dashboard-v1\0' + host),
    iterations: 16000,
  }, key, 256);
}

export class ProxySeedStore {
  constructor(state) {
    this.storage = state.storage;
  }

  fetch(request) {
    if (request.method !== 'GET' && request.method !== 'PUT') return unavailable();
    const storage = this.storage;
    const seed = request.method === 'PUT' ? storage.transactionSync(() => {
      const existing = storage.kv.get('seed');
      if (existing !== undefined) return existing;
      const generated = hexString(random(32));
      storage.kv.put('seed', generated);
      return generated;
    }) : storage.kv.get('seed');
    return seed === undefined ? unavailable() : new Response(seed, { headers: noStore });
  }
}

async function configuration(env, host, initialize = false, password = portalPassword(env)) {
  let seed = env.PROXY_SEED ?? env.PORTAL_KEY;
  const store = env.PROXY_STATE;
  if (seed === undefined && store) {
    const id = store.idFromName('deployment');
    const storageId = id.toString();
    seed = storedSeed?.id === storageId ? storedSeed.seed : undefined;
    if (seed === undefined) {
      const response = await store.get(id).fetch('https://seed.internal/', {
        method: initialize ? 'PUT' : 'GET',
      });
      if (!response.ok) return null;
      seed = await response.text();
      if (!accessCodePattern.test(seed)) return null;
      storedSeed = { id: storageId, seed };
    }
  }
  // Persisted and manually prepared seeds take precedence over password-only setup.
  seed ??= dashboardSeed || undefined;
  const fromPassword = seed === undefined;
  if (!fromPassword && (typeof seed !== 'string' || !accessCodePattern.test(seed))) return null;
  if (fromPassword && !password) return null;
  if (fromPassword) {
    let active = inFlightConfigs.get(env);
    if (active?.has(host)) return active.get(host);
    if (!active) {
      active = new Map();
      inFlightConfigs.set(env, active);
    }
    const pending = resolvePasswordConfiguration(host, password).finally(() => {
      active.delete(host);
      if (!active.size) inFlightConfigs.delete(env);
    });
    active.set(host, pending);
    return pending;
  }
  const source = seed.toLowerCase();
  return lookupOrDeriveConfiguration(host, null, source, false);
}

async function resolvePasswordConfiguration(host, password) {
  const source = hexString(await passwordDigest(password));
  return lookupOrDeriveConfiguration(host, password, source, true);
}

async function lookupOrDeriveConfiguration(host, password, source, fromPassword) {
  const cached = configurations.get(host);
  if (cached?.source === source && cached?.fromPassword === fromPassword) {
    configurations.delete(host);
    configurations.set(host, cached);
    return cached.result;
  }
  // Only pure WebCrypto work is shared. The legacy binding fetch above
  // stays in the invocation that owns the I/O.
  const result = deriveConfiguration(host, password, source);
  const entry = { source, fromPassword, result };
  configurations.delete(host);
  configurations.set(host, entry);
  if (configurations.size > MAX_CONFIGURATIONS) configurations.delete(configurations.keys().next().value);
  try {
    return await result;
  } catch (error) {
    if (configurations.get(host) === entry) configurations.delete(host);
    throw error;
  }
}

async function deriveConfiguration(host, password, source) {
  const seed = password ? await derivePasswordSeed(password, host) : hex(source);
  const masterKey = await subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
  const derive = (purpose, length) => subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: derivationSalt,
    info: textEncoder.encode(purpose + '\0' + host),
  }, masterKey, length);
  const [proxy, carrierKey] = await Promise.all([
    derive('telegram-proxy', 128).then(async bits => {
      const key = new Uint8Array(bits);
      return { key, bridgeKey: await importMAC(key) };
    }),
    derive('carrier-signing', 256).then(importMAC),
  ]);
  return { secret: hexString(proxy.key), proxyKey: proxy.key, bridgeKey: proxy.bridgeKey, carrierKey };
}

async function verifyBridge(bridgeKey, host, capability) {
  const signature = decodeToken(capability);
  if (!signature) return false;
  const context = textEncoder.encode('tdesktop-web-proxy-bridge-v1\n' + host);
  return subtle.verify('HMAC', bridgeKey, signature, context);
}

async function carrierMAC(cfg, host, purpose, body) {
  const context = textEncoder.encode('cf-tgproxy-token-v1\0' + purpose + '\0' + host + '\0');
  return new Uint8Array(await subtle.sign('HMAC', cfg.carrierKey, append(context, body))).subarray(0, 16);
}

async function issueToken(cfg, host, purpose, expires, id) {
  const bytes = new Uint8Array(32);
  view(bytes).setUint32(0, expires);
  bytes.set(id, 4);
  bytes.set(await carrierMAC(cfg, host, purpose, bytes.subarray(0, 16)), 16);
  return b64(bytes);
}

function decodeLiveToken(purpose, value, clock = now()) {
  const bytes = decodeToken(value);
  if (!bytes) return null;
  const expires = view(bytes).getUint32(0);
  const maxAge = purpose === BOOTSTRAP ? BOOT_LIFETIME :
    purpose === SESSION ? TICKET_LIFETIME + BOOT_LIFETIME : GRANT_LIFETIME + BOOT_LIFETIME;
  if (expires <= clock || expires > clock + maxAge) return null;
  return { bytes, expires };
}

async function authenticateToken(cfg, host, purpose, { bytes, expires }, clock = now()) {
  if (expires <= clock || !equalBytes(bytes.subarray(16), await carrierMAC(cfg, host, purpose, bytes.subarray(0, 16)))) {
    return null;
  }
  return { expires, id: bytes.subarray(4, 16) };
}

async function verifyToken(cfg, host, purpose, value, clock = now()) {
  const token = decodeLiveToken(purpose, value, clock);
  return token && authenticateToken(cfg, host, purpose, token, clock);
}

async function sessionTickets(cfg, host, expires, id) {
  return Promise.all([
    issueToken(cfg, host, SESSION, expires, id),
    issueToken(cfg, host, RENEWAL, view(id).getUint32(0), id),
  ]);
}

function writeFrame(bytes, header, offset, type, sid, payload) {
  header.setUint32(offset, type * 0x1000000 + sid);
  header.setUint32(offset + 4, payload.byteLength);
  bytes.set(payload, offset + 8);
}

function encodeFrame(type, sid, payload = EMPTY) {
  const bytes = new Uint8Array(8 + payload.byteLength);
  writeFrame(bytes, view(bytes), 0, type, sid, payload);
  return bytes;
}

function encodeDataBatch(sid, payload, size) {
  const bytes = new Uint8Array(size);
  const header = view(bytes);
  for (let start = 0, offset = 0; start < payload.length; start += DOWN_FRAME) {
    const part = payload.subarray(start, start + DOWN_FRAME);
    writeFrame(bytes, header, offset, DATA, sid, part);
    offset += part.length + 8;
  }
  return bytes;
}

function visitFrames(value, visit) {
  const bytes = binary(value);
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_MESSAGE) throw new LaneFault('frame');
  const header = view(bytes);
  let frames = 0;
  for (let offset = 0; offset < bytes.length;) {
    if (bytes.length - offset < 8 || ++frames > 4096) throw new LaneFault('frame');
    const id = header.getUint32(offset);
    const size = header.getUint32(offset + 4);
    const end = offset + 8 + size;
    if (size > MAX_FRAME || end > bytes.length) throw new LaneFault('frame');
    visit(id >>> 24, id & MAX_SID, bytes, offset + 8, end);
    offset = end;
  }
}

const helloFrame = Uint8Array.of(16, 0, 0, 0, 0, 0, 0, 1, 1);

async function readExactBody(request, expected) {
  const length = request.headers.get('Content-Length');
  if (length !== null && length !== String(expected.length)) return false;
  const body = await readBoundedBody(request, expected.length);
  return body !== null && equalBytes(body, expected);
}

async function readBoundedBody(request, limit) {
  if (!lengthAllowed(request.headers, limit)) return null;
  if (!request.body) return EMPTY;
  const reader = request.body.getReader();
  const body = new Uint8Array(limit);
  let offset = 0, timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2500); });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (!next) return null;
      if (next.done) return body.subarray(0, offset);
      if (!next.value.byteLength || next.value.byteLength > body.length - offset) return null;
      body.set(next.value, offset);
      offset += next.value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    // Reader cancellation can wait for the sender. It must not delay the response.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function lengthAllowed(headers, limit) {
  const length = headers.get('Content-Length');
  return length === null || (/^\d+$/.test(length) && Number(length) <= limit);
}


// Local admission and memory accounting. Entries never own sockets or other
// request-scoped I/O. Every isolate can independently verify a valid ticket.
const groups = new Map();
// A session that never opened a lane only needs its revocation deadline.
const revokedSessions = new Map();
const MAX_GROUPS = 1024;
const MAX_STANDALONE_REVOCATIONS = 256;
let activeLanes = 0, queuedBytes = 0, recordedIds = 0, nextSweep = 0;

function sweepSessions(force = false) {
  const time = now();
  if (!force && time < nextSweep) return;
  nextSweep = time + 30;
  for (const [id, group] of groups) {
    if (group.expires <= time && !group.active) {
      recordedIds -= group.used.size;
      groups.delete(id);
    }
  }
  for (const [id, expires] of revokedSessions) {
    if (expires <= time) revokedSessions.delete(id);
  }
}

function revokeSession(key, expires) {
  sweepSessions();
  const group = groups.get(key);
  if (group) {
    group.deleted = true;
    recordedIds -= group.used.size;
    group.used.clear();
  } else if (!revokedSessions.has(key)) {
    if (revokedSessions.size >= MAX_STANDALONE_REVOCATIONS) sweepSessions(true);
    if (revokedSessions.size >= MAX_STANDALONE_REVOCATIONS) return false;
    revokedSessions.set(key, expires);
  }
  return true;
}

function isRevoked(key) {
  return revokedSessions.has(key) || groups.get(key)?.deleted;
}

function laneBudget(group) {
  let total = 0;
  const canHold = size => size <= LANE_BUFFER_LIMIT - total &&
    size <= SESSION_BUFFER_LIMIT - group.bytes && size <= INSTANCE_BUFFER_LIMIT - queuedBytes;
  return {
    canHold,
    hold(size) {
      if (!canHold(size)) throw new LaneFault('queue');
      total += size;
      group.bytes += size;
      queuedBytes += size;
    },
    release(size) {
      total -= size;
      group.bytes -= size;
      queuedBytes -= size;
    },
  };
}

function createWorker(dial = dialUpstream, directTCP = false) {
  return {
    async fetch(request, env) {
      try {
        return await routeRequest(request, env, dial, directTCP);
      } catch {
        return unavailable();
      }
    },
  };
}


function sessionID(bootstrap) {
  const id = random(12);
  view(id).setUint32(0, bootstrap + GRANT_LIFETIME);
  return id;
}

const bearer = request => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
const groupKey = (host, id) => host + '/' + b64(id);
const portalCookie = '__Secure-site_session';
const loginAttempts = new Map();
let loginTimestamps = [];
const LOGIN_WINDOW_MS = 60000;
const MAX_LOGIN_KEYS = 512;

function portalPassword(env) {
  const value = env.p;
  if (typeof value !== 'string' || value.length < 16 || value.length > 256) return null;
  const bytes = textEncoder.encode(value);
  return bytes.length <= 256 ? bytes : null;
}

async function probeDC(dc, dialCheck, closePeer = safeClose) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const peer = await dialCheck(dc, controller.signal);
    closePeer(peer);
    return { dc, ok: true, ms: Math.max(0, Date.now() - started) };
  } catch {
    return { dc, ok: false, ms: null };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function runPortalCheck(request) {
  const engine = createTCPEngine(connect, 2000);
  const dcs = await Promise.all([1, 2, 3, 4, 5].map(dc => probeDC(dc, (id, signal) => engine({ dc: id, media: false }, signal))));
  const media = await Promise.all([2, 5].map(dc =>
    probeDC(dc, (id, signal) => connectKWS({ dc: id, media: true }, signal, fetch, 2000, 900, undefined, undefined, 2000), releaseSocket)));
  return new Response(JSON.stringify({
    colo: typeof request.cf?.colo === 'string' ? request.cf.colo : 'local',
    dcs,
    media,
  }), { status: 200, headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8' } });
}

function allowLogin(request, host) {
  const time = Date.now();
  const cutoff = time - LOGIN_WINDOW_MS;
  loginTimestamps = loginTimestamps.filter(ts => ts > cutoff);
  const ip = (request.headers.get('CF-Connecting-IP') ?? '').trim().slice(0, 64) || 'unknown';
  const key = host + '/' + ip;
  const bucket = (loginAttempts.get(key) ?? []).filter(ts => ts > cutoff);
  if (bucket.length >= 8 || loginTimestamps.length >= 120) {
    if (bucket.length) loginAttempts.set(key, bucket);
    else loginAttempts.delete(key);
    return false;
  }
  if (!loginAttempts.has(key) && loginAttempts.size >= MAX_LOGIN_KEYS) {
    for (const [entryKey, list] of loginAttempts) {
      if (!list.some(ts => ts > cutoff)) loginAttempts.delete(entryKey);
    }
    if (loginAttempts.size >= MAX_LOGIN_KEYS) loginAttempts.delete(loginAttempts.keys().next().value);
  }
  bucket.push(time);
  loginAttempts.delete(key);
  loginAttempts.set(key, bucket);
  loginTimestamps.push(time);
  return true;
}

function portalRedirect(location, token = '', age = 0) {
  return new Response(null, { status: 303, headers: {
    ...noStore, Location: location,
    'Set-Cookie': portalCookie + '=' + token + '; Max-Age=' + age + '; Path=' + adminPath + '; Secure; HttpOnly; SameSite=Strict',
  } });
}

const passwordDigest = async bytes => new Uint8Array(await subtle.digest('SHA-256', bytes));

async function portalSessionMAC(cfg, host, password, body) {
  return carrierMAC(cfg, host, PORTAL_SESSION, append(await passwordDigest(password), body));
}

async function routePortal(request, env, url, host, password) {
  const { pathname, search } = url;
  const { method, headers } = request;
  const read = method === 'GET' || method === 'HEAD';
  if (pathname === logoutPath && !search && method === 'POST' && headers.get('Origin') === url.origin) {
    return portalRedirect('/');
  }
  if (pathname !== adminPath) return unavailable();
  if (method === 'POST' && !search) {
    if (headers.get('Origin') !== url.origin ||
        headers.get('Content-Type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded' ||
        !lengthAllowed(headers, ADMIN_BODY_LIMIT)) return unavailable();
    if (!allowLogin(request, host)) return loginResponse(method, '尝试次数过多，请稍后再试。', 429);
    const body = await readBoundedBody(request, ADMIN_BODY_LIMIT);
    const submitted = body && new URLSearchParams(new TextDecoder().decode(body)).getAll('password');
    const value = submitted?.length === 1 && textEncoder.encode(submitted[0]);
    if (!value || value.length > 256 ||
        !equalBytes(await passwordDigest(value), await passwordDigest(password))) {
      return loginResponse(method, '密码有误，请重试。', 401);
    }
    const cfg = await configuration(env, host, true, password).catch(() => null);
    if (!cfg) return loginResponse(method, '页面暂时不可用。', 503);
    const token = random(32);
    view(token).setUint32(0, now() + PORTAL_LIFETIME);
    token.set(await portalSessionMAC(cfg, host, password, token.subarray(0, 16)), 16);
    return portalRedirect(adminPath, b64(token), PORTAL_LIFETIME);
  }
  const check = search === '?check=1' && method === 'POST';
  const probe = search === '?probe=1' && method === 'HEAD';
  if (check && headers.get('Origin') !== url.origin) return unavailable();
  if (!check && (!read || (search && search !== '?diagnostics=1' && !probe))) return unavailable();
  const cookies = (headers.get('Cookie') ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith(portalCookie + '='));
  const token = cookies.length === 1 && decodeToken(cookies[0].slice(portalCookie.length + 1));
  const expiry = token ? view(token).getUint32(0) : 0;
  const clock = now();
  if (expiry <= clock || expiry > clock + PORTAL_LIFETIME + 5) return probe || check ? unavailable() : loginResponse(method);
  const cfg = await configuration(env, host, false, password);
  if (!cfg || !equalBytes(token.subarray(16), await portalSessionMAC(cfg, host, password, token.subarray(0, 16))) || expiry <= now()) {
    return probe || check ? unavailable() : loginResponse(method);
  }
  if (check) return runPortalCheck(request);
  if (probe) return new Response(null, { status: 204, headers: noStore });
  if (search) {
    return new Response(null, {
      status: 303, headers: { ...noStore, Location: adminPath, 'X-Robots-Tag': 'noindex, nofollow' },
    });
  }
  return portalResponse(method, host, cfg.secret, Math.max(0, expiry - now()));
}

async function routeRequest(request, env, dial, directTCP) {
  const url = new URL(request.url);
  const host = canonicalHost(url);
  if (!host) return unavailable();
  const { method } = request;
  const path = url.pathname;
  if (path === '/' && !url.search && (method === 'GET' || method === 'HEAD')) {
    return publicHomeResponse(method, host);
  }
  if (path === adminPath || path === logoutPath) {
    const password = portalPassword(env);
    return password ? routePortal(request, env, url, host, password) : unavailable();
  }
  return routeProxyRequest(request, env, url, host, dial, directTCP);
}

async function routeProxyRequest(request, env, url, host, dial, directTCP) {
  const { method, headers } = request;
  const path = url.pathname;
  const sameOrigin = !headers.has('Origin') || headers.get('Origin') === url.origin;
  const capability = method === 'GET' && path === '/' && /^\?bridge=([A-Za-z0-9_-]{43})$/.exec(url.search)?.[1];
  const api = !url.search && sameOrigin;
  const session = api && path === '/api/v1/session' && (method === 'POST' || method === 'DELETE');
  const renewal = api && path === '/api/v1/session/renew' && method === 'POST';
  const upgrade = api && path === '/api/v1/ws' && method === 'GET' &&
    headers.get('Upgrade')?.toLowerCase() === 'websocket' && parseLaneProtocol(headers);
  if (renewal || (session && method === 'POST')) {
    const length = headers.get('Content-Length');
    if (length !== null && length !== String(renewal ? 0 : helloFrame.length)) return unavailable();
    if (session && headers.get('Content-Type')?.trim().toLowerCase() !== 'application/octet-stream') return unavailable();
  }
  const token = (session || renewal) && !headers.has('Cookie') ? bearer(request) : null;
  const purpose = upgrade || method === 'DELETE' ? SESSION : renewal ? RENEWAL : BOOTSTRAP;
  const claims = decodeLiveToken(purpose, upgrade ? upgrade.token : token);
  if (!((capability && canonicalTokenPattern.test(capability)) || claims)) return unavailable();
  const password = portalPassword(env);
  if (!password) return unavailable();

  const cfg = await configuration(env, host, false, password);
  if (!cfg) return unavailable();

  if (capability) {
    if (!(await verifyBridge(cfg.bridgeKey, host, capability))) return unavailable();
    // The verified Bridge request already authenticates the client. It can
    // carry the first ticket while the bridge validates HELLO locally.
    const issued = now();
    const expires = issued + BOOT_LIFETIME;
    const id = sessionID(expires);
    const fastExpiry = issued + FAST_TICKET_LIFETIME;
    const [boot, [ticket, grant]] = await Promise.all([
      issueToken(cfg, host, BOOTSTRAP, expires, id),
      sessionTickets(cfg, host, fastExpiry, id),
    ]);
    return bridgeResponse(host, boot, { ticket, grant, ttl: fastExpiry - now(), ka: 1 });
  }
  const auth = await authenticateToken(cfg, host, purpose, claims);
  if (!auth || now() >= auth.expires) return unavailable();
  if (upgrade) return upgradeLane(cfg, host, upgrade, auth, dial, directTCP);
  const deadline = view(auth.id).getUint32(0);
  const key = groupKey(host, auth.id);
  if (method === 'DELETE') {
    if (!revokeSession(key, deadline)) return overloaded();
    return new Response(null, { status: 204, headers: noStore });
  }
  if (isRevoked(key)) return unavailable();
  if (renewal) {
    if (!(await readExactBody(request, EMPTY)) || now() >= auth.expires || isRevoked(key)) return unavailable();
    const expires = Math.min(now() + TICKET_LIFETIME, auth.expires);
    const ticket = await issueToken(cfg, host, SESSION, expires, auth.id);
    const ttl = expires - now();
    if (ttl <= 0 || isRevoked(key)) return unavailable();
    return new Response(null, { status: 204, headers: {
      ...noStore, 'X-Session-Token': ticket, 'X-Session-TTL': String(ttl),
    } });
  }
  if (!(await readExactBody(request, helloFrame)) || now() >= auth.expires || isRevoked(key)) return unavailable();
  // Byte-identical creation retries get the same tickets in every isolate.
  const expires = auth.expires - BOOT_LIFETIME + TICKET_LIFETIME;
  const [ticket, refresh] = await sessionTickets(cfg, host, expires, auth.id);
  const issued = now();
  if (issued >= auth.expires || isRevoked(key)) return unavailable();
  return new Response(encodeFrame(WELCOME, 0), {
    headers: {
      ...noStore, 'Content-Type': 'application/octet-stream',
      'X-Carrier-Mode': 'websocket-lanes', 'X-Carrier-Keepalive': '1', 'X-Down-Cursor': '0',
      'X-Session-Token': ticket, 'X-Session-TTL': String(expires - issued), 'X-Session-Renewal': refresh,
    },
  });
}

function parseLaneProtocol(headers) {
  const version = headers.get('Sec-WebSocket-Version');
  if (version !== null && version !== '13') return null;
  const protocol = headers.get('Sec-WebSocket-Protocol');
  const match = /^tproxy-lane-v1\.([A-Za-z0-9_-]{43})\.([1-9][0-9]{0,7})$/.exec(protocol ?? '');
  if (!match || Number(match[2]) > MAX_SID) return null;
  return { protocol, token: match[1], sid: Number(match[2]) };
}

function upgradeLane(cfg, host, { protocol, sid }, auth, dial, directTCP) {
  sweepSessions();
  const key = groupKey(host, auth.id);
  let group = groups.get(key);
  if (revokedSessions.has(key) || group?.deleted || group?.used.has(sid)) return unavailable();
  const atCapacity = () => (!group && groups.size >= MAX_GROUPS) || (group &&
      (group.used.size >= 4096 || group.active >= 64 || group.bytes >= SESSION_BUFFER_LIMIT)) ||
      activeLanes >= 128 || recordedIds >= 16384 || queuedBytes >= INSTANCE_BUFFER_LIMIT;
  if (atCapacity()) {
    sweepSessions(true);
    group = groups.get(key);
    if (revokedSessions.has(key) || group?.deleted || group?.used.has(sid)) return unavailable();
    if (atCapacity()) return overloaded();
  }

  const [client, server] = Object.values(new WebSocketPair());
  const fresh = !group;
  group ??= { expires: view(auth.id).getUint32(0), active: 0, used: new Set(), bytes: 0, deleted: false };
  group.active++;
  group.used.add(sid);
  activeLanes++;
  recordedIds++;
  const release = () => { group.active--; activeLanes--; };
  let lane;
  try {
    lane = new Lane(server, sid, cfg.proxyKey, group, dial, { release, directTCP });
    lane.attach();
    const response = new Response(null, { status: 101, webSocket: client, headers: {
      ...noStore, 'Sec-WebSocket-Protocol': protocol,
    } });
    if (fresh) groups.set(key, group);
    return response;
  } catch {
    if (lane) lane.stop('attach', false);
    else {
      release();
      releaseSocket(server);
    }
    group.used.delete(sid);
    recordedIds--;
    return unavailable();
  }
}

/* @inline transport-crypto.js */

class Queue {
  items = [];
  head = 0;
  bytes = 0;

  get length() { return this.items.length - this.head; }
  prefixBytes(limit) {
    let bytes = 0;
    for (let index = this.head; index < this.items.length; index++) {
      const size = this.items[index].data.length;
      if (bytes + size > limit) break;
      bytes += size;
    }
    return bytes;
  }

  add(item) {
    this.items.push(item);
    this.bytes += item.data.length;
  }

  take() {
    const item = this.items[this.head];
    this.items[this.head++] = null;
    this.bytes -= item.data.length;
    if (this.head === this.items.length) {
      this.items.length = this.head = 0;
    } else if (this.head >= 256 && 2 * this.head >= this.items.length) {
      this.items.splice(0, this.head);
      this.head = 0;
    }
    return item;
  }

  clear(release) {
    while (this.length) release(this.take());
  }
}

/* @inline upstream.js */

export default createWorker();

function pause(ms, signal, waiters, threshold) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    waiters?.set(done, threshold);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      waiters?.delete(done);
      resolve();
    }
  });
}

function nativeBufferedAmount(socket) {
  try {
    const amount = socket?.bufferedAmount;
    return Number.isSafeInteger(amount) && amount >= 0 ? amount : undefined;
  } catch {
    return undefined;
  }
}

function congested(socket, length) {
  return (nativeBufferedAmount(socket) ?? 0) > SOCKET_BUFFER - Math.min(length, SOCKET_BUFFER);
}

class Lane {
  phase = 'waiting';
  up = new Queue();
  down = new Queue();
  controller = new AbortController();
  upItems = 0;
  receiving = WINDOW;
  sending = WINDOW;
  head = new Uint8Array(64);
  headSize = 0;
  peer = null;
  peerEnded = false;
  packets = null;
  upBusy = false;
  downBusy = false;
  downIdle = null;
  downDone = null;
  creditWake = null;
  openTimer = null;
  responseTimer = null;
  firstDispatch = false;
  firstSentAt = null;
  responseAt = null;
  expiryTimer = null;
  packetTimer = null;
  packetProgressAt = 0;
  writeTimer = null;
  nativeTimer = null;
  peerDrainTimer = null;
  nativeBytes = [0, 0];
  nativeProgressAt = [0, 0];

  constructor(socket, sid, secret, group, dial = connectKWS, options = {}) {
    this.socket = socket;
    this.sid = sid;
    this.secret = secret;
    this.group = group;
    this.dial = dial;
    this.directTCP = options.directTCP === true;
    this.budget = laneBudget(group);
    this.release = options.release ?? (() => { group.active--; });
    this.openMs = options.openMs ?? 12000;
    this.responseMs = options.responseMs;
    this.stallMs = options.stallMs ?? 30000;
    this.expiresAt = group.expires === undefined ? Infinity : group.expires * 1000;
    this.firstForwarded = false;
    this.onMessage = event => this.receive(event.data);
    this.onClose = () => this.stop('normal', false);
    this.onError = () => this.stop('client-socket', false);
    this.onDown = event => { void this.enqueueDown(event.data); };
    this.onPeerClose = event => this.closeFromPeer(event.code);
    this.onPeerError = () => this.stop('kws-socket');
  }

  attach() {
    const socket = this.socket;
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', this.onMessage);
    socket.addEventListener('close', this.onClose);
    socket.addEventListener('error', this.onError);
    socket.accept();
    this.openTimer = setTimeout(() => this.stop('stream-timeout'), this.openMs);
    if (this.expiresAt !== Infinity) {
      this.expiryTimer = setTimeout(() => this.stop('session-expired'), Math.max(0, this.expiresAt - Date.now()));
    }
  }

  get ended() { return this.phase === 'closed'; }

  assertLive() {
    if (this.ended) throw new LaneFault('normal');
    if (this.group.deleted) throw new LaneFault('revoked');
    if (this.expiresAt !== Infinity && Date.now() >= this.expiresAt) throw new LaneFault('session-expired');
  }

  assertSocket(socket) {
    this.assertLive();
    if (socket?.readyState !== 1) throw new LaneFault(socket === this.socket ? 'client-socket' : 'kws-socket');
  }

  fault(error) {
    const kind = error instanceof LaneFault ? error.kind : 'internal';
    // A concurrent upload can encounter the closed peer while its final
    // downlink bytes are still being forwarded.
    if (kind !== 'kws-socket' || !this.peerEnded) this.stop(kind);
  }

  closeFromPeer(code) {
    if (this.ended || this.peerEnded) return;
    if (code !== 1000 || !this.downBusy) {
      this.stop('kws-close');
      return;
    }
    this.peerEnded = true;
    this.peerDrainTimer = setTimeout(() => this.stop('kws-close'), this.stallMs);
  }

  receive(value) {
    if (this.ended) return;
    let retention;
    try {
      this.assertLive();
      visitFrames(value, (type, id, bytes, start, end) => {
        if (this.ended) return;
        if (id !== this.sid) throw new LaneFault('frame');
        const length = end - start;
        if (type === OPEN && !length && this.phase === 'waiting') {
          this.phase = 'header';
        } else if (this.phase === 'waiting') {
          throw new LaneFault('frame');
        } else if (type === DATA && length) {
          if (this.peerEnded) return;
          if (length > this.receiving || this.upItems >= 1024) throw new LaneFault('queue');
          const first = !retention;
          this.budget.hold(256 + (first ? bytes.length : 0));
          retention ??= { size: bytes.length, refs: 0 };
          retention.refs++;
          this.receiving -= length;
          this.upItems++;
          this.up.add({ data: bytes.subarray(start, end), retention });
        } else if (type === CREDIT && length === 4) {
          const delta = view(bytes).getUint32(start);
          if (!delta) throw new LaneFault('frame');
          this.sending = Math.min(WINDOW, this.sending + delta);
          this.creditWake?.();
          if (this.clientDrains?.size) {
            const queued = nativeBufferedAmount(this.socket);
            for (const [wake, threshold] of this.clientDrains) {
              if (queued !== undefined && queued <= threshold) wake();
            }
          }
        } else if (type === PING && !length) {
          if (this.socket.readyState === 1 && !congested(this.socket, 8)) {
            this.writeNative(this.socket, encodeFrame(PONG, this.sid));
          }
        } else if (type === CLOSE && !length) {
          this.stop('normal', false);
        } else {
          throw new LaneFault('frame');
        }
      });
      if (!this.upBusy && !this.ended && !this.peerEnded && this.up.length) void this.pumpUp();
    } catch (error) {
      this.fault(error);
    }
  }

  releaseUp(item) {
    const { retention } = item;
    this.upItems--;
    this.budget.release(256 + (--retention.refs ? 0 : retention.size));
  }

  releaseDown(item) {
    this.budget.release(item.charge);
  }

  async drain(socket, length) {
    const threshold = SOCKET_BUFFER - Math.min(length, SOCKET_BUFFER);
    let deadline = 0, delay = 8, previous = Infinity;
    for (let amount; (amount = nativeBufferedAmount(socket) ?? 0) > threshold;) {
      this.assertSocket(socket);
      const time = Date.now();
      const progressed = amount < previous;
      if (progressed) deadline = time + this.stallMs;
      const remaining = deadline - time;
      if (remaining <= 0) throw new LaneFault('socket-backpressure');
      delay = progressed ? 8 : Math.min(delay * 2, 32);
      previous = amount;
      // The client's credit signals consumption. Wake a client writer
      // when its entire next frame fits, with timer polling as fallback.
      const waiters = socket === this.socket ? this.clientDrains ??= new Map() : undefined;
      await pause(Math.min(delay, remaining), this.controller.signal, waiters, threshold);
    }
    this.assertSocket(socket);
  }

  async startStream() {
    const header = this.head;
    // Derive client uplink cipher and client downlink key/IV material.
    // The sole winning upstream receives the reversed downlink material in its
    // obfuscation header so upstream ciphertext flows directly to the client
    // without decrypting and re-encrypting every downstream byte.
    const downPromise = clientDownlinkMaterial(header, this.secret);
    void downPromise.catch(() => {});
    const clientRead = await obfuscationCipher(header, this.secret);
    const info = readHead(await clientRead(header));
    this.assertLive();
    const downMaterial = await downPromise;
    this.assertLive();
    const head = makeHead(info, downMaterial);
    const dialing = Promise.resolve(this.dial(info, this.controller.signal));
    let peer, prepared;
    const prepare = obfuscationCipher(head, EMPTY).then(async peerWrite => {
      const wire = await peerWrite(head);
      wire.set(head.subarray(0, 56));
      return { peerWrite, wire };
    });
    try {
      [prepared, peer] = await Promise.all([prepare, dialing]);
      this.assertLive();
    } catch (error) {
      this.controller.abort();
      void dialing.then(releaseSocket, () => {});
      throw error;
    }
    const { peerWrite, wire } = prepared;
    this.peer = peer;
    this.directTCP ||= peer instanceof TCPPeer;
    // CTR ciphertext = plaintext XOR keystream. Set the unsent header's
    // signed DC bytes to encrypted zero for direct TCP. Only the selected
    // transport ever sees this buffer, and there is no second CTR use.
    if (this.directTCP) {
      wire[60] ^= head[60];
      wire[61] ^= head[61];
    }
    this.clientRead = clientRead;
    this.peerWrite = peerWrite;
    this.packets = new PacketAssembly(info.mode, this.budget);
    this.head = null;
    if (this.directTCP) {
      await this.writeTCP(peer, wire);
    } else {
      peer.binaryType = 'arraybuffer';
      peer.addEventListener('message', this.onDown);
      peer.addEventListener('close', this.onPeerClose);
      peer.addEventListener('error', this.onPeerError);
      peer.accept();
      this.assertSocket(peer);
      this.writeNative(peer, wire);
    }
    this.phase = 'streaming';
    clearTimeout(this.openTimer);
    this.openTimer = null;
    if (this.directTCP) void this.readTCP(peer);
  }

  async writeTCP(peer, bytes) {
    this.assertLive();
    try {
      await new Promise((resolve, reject) => {
        this.cancelWrite = () => reject(new LaneFault('normal'));
        const limit = this.firstSentAt === null ? Math.min(this.stallMs, FIRST_TCP_WRITE_MS) : this.stallMs;
        this.writeTimer = setTimeout(() => this.stop('tcp-write-timeout'), limit);
        Promise.resolve(peer.write(bytes)).then(resolve, reject);
      });
      this.assertLive();
    } catch {
      throw new LaneFault('tcp-write');
    } finally {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
      this.cancelWrite = null;
    }
  }

  async readTCP(peer) {
    let readSize = TCP_INITIAL_READ;
    let previous;
    try {
      while (!this.ended) {
        if (!this.sending) {
          previous = undefined;
          await this.waitForCredit();
        }
        if (congested(this.socket, Math.min(DOWN_FRAME, this.sending) + 8)) {
          previous = undefined;
          await this.drain(this.socket, Math.min(DOWN_FRAME, this.sending) + 8);
        }
        // A BYOB read can neither exceed credit nor allocate an unbounded chunk.
        let size = Math.min(this.sending, readSize);
        // Leave room for a minimum-size crypto slice and its downstream frame.
        // Keep the preferred read size so it can recover as sibling lanes drain.
        while (size > TCP_INITIAL_READ && !this.budget.canHold(size + TCP_READ_HEADROOM)) {
          size = Math.max(TCP_INITIAL_READ, Math.floor(size / 2));
        }
        this.budget.hold(size);
        try {
          const { done, value } = await peer.read(size, previous);
          this.assertLive();
          if (done) {
            this.stop('tcp-close');
            return;
          }
          // Increase capacity only when the reader uses the entire buffer.
          if (size === readSize) {
            if (value.byteLength === size) readSize = Math.min(CRYPT_CHUNK, Math.max(DOWN_FRAME, size * 2));
            else if (value.byteLength < TCP_INITIAL_READ) readSize = TCP_INITIAL_READ;
            else if (size > DOWN_FRAME) readSize = size / 2;
          }
          // The BYOB allocation stays charged until the downlink finishes
          // with the view. Charge only any extra backing bytes in the queue.
          await this.enqueueDown(value, size);
          // The sequential BYOB reader owns the buffer again only after down drains.
          previous = !this.downBusy && !this.down.length && readSize === size && value.byteOffset === 0 ?
            value.buffer : undefined;
        } finally {
          this.budget.release(size);
        }
      }
    } catch (error) {
      this.fault(error instanceof LaneFault ? error : new LaneFault('tcp-read'));
    }
  }

  async feed(raw) {
    this.assertLive();
    if (this.head) {
      const size = Math.min(64 - this.headSize, raw.length);
      this.head.set(raw.subarray(0, size), this.headSize);
      this.headSize += size;
      if (this.headSize < 64) return;
      await this.startStream();
      if (size === raw.length) return;
      raw = raw.subarray(size);
    }
    this.assertLive();
    // Account for input padding and the crypto result while parsing packet spans.
    const transient = 2 * (raw.length + 32);
    this.budget.hold(transient);
    try {
      const plain = await this.clientRead(raw);
      this.assertLive();
      // After the first business packet, Direct TCP streams raw bytes without
      // MTProto packet reassembly or packet-boundary copies.
      if (this.directTCP && this.firstSentAt !== null && !this.packets?.pending) {
        await this.sendPackets(plain, null, true);
      } else {
        await this.writePackets(plain);
      }
    } finally {
      this.budget.release(transient);
    }
  }

  async writePackets(bytes) {
    const assembly = this.packets;
    // Only KWS needs individual packet boundaries when sending a batch.
    const ends = this.directTCP ? null : [];
    for (let offset = 0; offset < bytes.length;) {
      const size = assembly.pending ? 0 : packetSize(bytes, offset, assembly.mode);
      if (!size || size > bytes.length - offset) {
        const part = assembly.add(bytes, offset);
        offset = part.offset;
        if (part.packet) {
          clearTimeout(this.packetTimer);
          this.packetTimer = null;
          try { await this.sendPackets(part.packet, ends && [part.packet.length]); }
          finally { this.budget.release(part.packet.length); }
        } else this.notePacketProgress();
        continue;
      }
      const start = offset;
      offset += size;
      let packets = 1;
      if (ends) ends[0] = size;
      const limit = packLimit(size);
      while (offset < bytes.length && packets < 128 && offset - start < limit) {
        const next = packetSize(bytes, offset, assembly.mode);
        if (!next || next > bytes.length - offset || offset - start + next > limit) break;
        offset += next;
        packets++;
        ends?.push(offset - start);
      }
      const whole = start === 0 && offset === bytes.length;
      await this.sendPackets(whole ? bytes : bytes.subarray(start, offset), ends, whole);
      if (ends) ends.length = 0;
    }
  }

  notePacketProgress() {
    if (this.firstSentAt !== null) {
      this.packetTimer ??= setTimeout(() => this.stop('packet-timeout'), this.stallMs);
      return;
    }
    this.packetProgressAt = Date.now();
    if (this.packetTimer !== null) return;
    const idle = Math.min(this.stallMs, FIRST_PACKET_MS);
    const deadline = this.packetProgressAt + Math.min(this.stallMs, FIRST_PACKET_MAX_MS);
    const check = () => {
      const remaining = Math.min(deadline, this.packetProgressAt + idle) - Date.now();
      if (remaining <= 0) this.stop('packet-timeout');
      else this.packetTimer = setTimeout(check, remaining);
    };
    this.packetTimer = setTimeout(check, idle);
  }

  async sendPackets(bytes, ends, ownsPadding = false) {
    this.assertLive();
    const peer = this.peer;
    let wire;
    // Bound padding and result scratch independently of packet size.
    const chunked = bytes.length > CRYPT_CHUNK;
    const reserve = 2 * (Math.min(bytes.length, CRYPT_CHUNK) + 32);
    this.budget.hold(reserve);
    try {
      if (chunked) {
        // Only consumed plaintext is overwritten. Its private storage stays
        // charged by feed() or PacketAssembly until this send settles.
        wire = bytes;
        for (let offset = 0; offset < bytes.length; offset += CRYPT_CHUNK) {
          const encrypted = await this.peerWrite(bytes.subarray(offset, offset + CRYPT_CHUNK));
          this.assertLive();
          wire.set(encrypted, offset);
        }
      } else {
        wire = await this.peerWrite(bytes, ownsPadding);
      }
      if (this.directTCP) {
        this.firstDispatch = true;
        await this.writeTCP(peer, wire);
        this.businessSent();
        return;
      }
      let start = 0;
      for (const end of ends) {
        this.assertSocket(peer);
        if (congested(peer, end - start)) await this.drain(peer, end - start);
        // Each KWS message is a complete MTProto transport packet.
        this.firstDispatch = true;
        this.writeNative(peer, start === 0 && end === wire.length ? wire : wire.subarray(start, end));
        this.businessSent();
        start = end;
      }
    } finally {
      this.budget.release(reserve);
    }
  }

  businessSent() {
    if (this.firstSentAt !== null || this.ended) return;
    this.firstSentAt = Date.now();
    this.responseMs ??= peerFeedback.get(this.peer)?.limit() ?? FIRST_RESPONSE_MS;
    if (this.responseAt !== null) this.finishResponse('success');
    else this.responseTimer = setTimeout(() => this.stop('first-response-timeout'), this.responseMs);
  }

  finishResponse(outcome) {
    clearTimeout(this.responseTimer);
    this.responseTimer = null;
    const elapsed = outcome === 'success' ? Math.max(0, this.responseAt - this.firstSentAt) : null;
    peerFeedback.get(this.peer)?.report(outcome, elapsed);
  }

  async pumpUp() {
    this.upBusy = true;
    let pendingCredit = 0;
    const flushCredit = async () => {
      if (!pendingCredit) return;
      const amount = pendingCredit;
      pendingCredit = 0;
      this.assertLive();
      if (congested(this.socket, 12)) await this.drain(this.socket, 12);
      this.sendCredit(amount);
      this.receiving += amount;
    };
    try {
      while (!this.ended && !this.peerEnded && this.up.length) {
        let item = this.up.take();
        let raw = item.data, copy = 0;
        // An incomplete large packet already has to await more bytes.
        // Combine ready medium fragments under the existing bulk cap.
        const fragment = raw.length >= PACK && raw.length < 128 * KiB &&
          ((this.directTCP && this.firstSentAt !== null) || this.packets?.length >= BULK_PACK);
        const packing = fragment ? BULK_PACK : packLimit(raw.length);
        let length = raw.length + this.up.prefixBytes(packing - raw.length);
        if (fragment && length !== raw.length && !this.budget.canHold(3 * length + 64)) length = raw.length;
        try {
          if (length !== raw.length) {
            this.budget.hold(length);
            copy = length;
            const packed = new Uint8Array(length);
            packed.set(raw);
            let offset = raw.length;
            this.releaseUp(item);
            item = null;
            while (offset < length) {
              const next = this.up.take();
              packed.set(next.data, offset);
              offset += next.data.length;
              this.releaseUp(next);
            }
            raw = packed;
          }
          await this.feed(raw);
          // The CREDIT notification can block even after the upstream send.
          raw = null;
          if (item) {
            this.releaseUp(item);
            item = null;
          }
          if (copy) {
            this.budget.release(copy);
            copy = 0;
          }
          pendingCredit += length;
          if (pendingCredit >= 256 * KiB || !this.up.length) await flushCredit();
        } finally {
          if (item) this.releaseUp(item);
          if (copy) this.budget.release(copy);
        }
      }
      if (!this.ended && !this.peerEnded && pendingCredit) await flushCredit();
    } catch (error) {
      this.fault(error);
    } finally {
      this.upBusy = false;
    }
  }

  enqueueDown(value, reserved = 0) {
    if (this.ended || this.peerEnded) return;
    try {
      this.assertLive();
      const data = binary(value);
      if (!(data instanceof Uint8Array) || !data.length || data.length > MAX_PACKET) throw new LaneFault('kws-frame');
      if (data.length + this.down.bytes > MAX_PACKET + WINDOW || this.down.length >= 512) throw new LaneFault('queue');
      const charge = 256 + (reserved ? Math.max(0, data.buffer.byteLength - reserved) : data.length);
      this.budget.hold(charge);
      if (this.firstDispatch && this.responseAt === null) {
        this.responseAt = Date.now();
        if (this.firstSentAt !== null) this.finishResponse('success');
      }
      this.down.add({ data, charge });
      return this.downBusy ? this.downIdle : this.pumpDown();
    } catch (error) {
      this.fault(error);
    }
  }

  async waitForCredit() {
    let timer;
    try {
      await new Promise((resolve, reject) => {
        this.creditWake = resolve;
        timer = setTimeout(() => reject(new LaneFault('window-timeout')), this.stallMs);
      });
    } finally {
      clearTimeout(timer);
      this.creditWake = null;
    }
    this.assertLive();
  }

  async dispatchDown(wire) {
    for (let pos = 0; pos < wire.length;) {
      this.assertSocket(this.socket);
      const remaining = wire.length - pos;
      const minimum = Math.min(remaining, DOWN_FRAME) + 8;
      const queued = nativeBufferedAmount(this.socket) ?? null;
      const available = SOCKET_BUFFER - (queued ?? 0);
      if (available < minimum) {
        await this.drain(this.socket, minimum);
        continue;
      }
      let payloadBytes = remaining;
      let framedBytes = remaining + Math.ceil(remaining / DOWN_FRAME) * 8;
      if (available < framedBytes) {
        const frames = Math.floor(available / (DOWN_FRAME + 8));
        payloadBytes = frames * DOWN_FRAME;
        framedBytes = payloadBytes + frames * 8;
      }
      const payload = wire.subarray(pos, pos + payloadBytes);
      const message = payloadBytes <= DOWN_FRAME ? encodeFrame(DATA, this.sid, payload) :
        encodeDataBatch(this.sid, payload, framedBytes);
      this.sending -= payloadBytes;
      this.writeNative(this.socket, message, queued);
      this.firstForwarded = true;
      pos += payloadBytes;
    }
  }

  async pumpDown() {
    this.downBusy = true;
    this.downIdle = new Promise(resolve => { this.downDone = resolve; });
    let processedBytes = 0;
    try {
      while (!this.ended && this.down.length) {
        let item = this.down.take();
        let bytes = item.data, copy = 0;
        let length = bytes.length;
        if (this.down.length && this.sending > length) {
          // Coalesce only data already waiting, never delay the first bytes.
          const cap = length >= 16 * KiB && length < DOWN_FRAME ? DOWN_FRAME : packLimit(length);
          const ready = this.down.prefixBytes(Math.min(this.sending, cap) - length);
          const batch = length + ready;
          // Allow for the copy and framed socket write. No crypto transcoding needed.
          if (ready && this.budget.canHold(2 * batch + 128 + 8 * Math.ceil(batch / DOWN_FRAME))) length = batch;
        }
        try {
          if (length !== bytes.length) {
            this.budget.hold(length);
            copy = length;
            const packed = new Uint8Array(length);
            packed.set(bytes);
            let offset = bytes.length;
            this.releaseDown(item);
            item = null;
            while (offset < length) {
              const next = this.down.take();
              packed.set(next.data, offset);
              offset += next.data.length;
              this.releaseDown(next);
            }
            bytes = packed;
          }
          for (let offset = 0; offset < length;) {
            if (!this.sending) await this.waitForCredit();
            let size = Math.min(this.sending, CRYPT_CHUNK, length - offset);
            // Under shared memory pressure, retain room for the framed socket write
            // and the transient native writeNative() accounting hold.
            while (size > 4 * KiB && !this.budget.canHold(
              2 * size + 128 + 16 * Math.ceil(size / DOWN_FRAME),
            )) {
              size = size > DOWN_FRAME ? Math.max(DOWN_FRAME, Math.floor(size / (2 * DOWN_FRAME)) * DOWN_FRAME) :
                Math.max(4 * KiB, Math.floor(size / 2));
            }
            if (!this.directTCP && size >= DOWN_FRAME && congested(this.socket, DOWN_FRAME + 8)) {
              await this.drain(this.socket, DOWN_FRAME + 8);
              continue;
            }
            const reserve = size + 128 + 8 * Math.ceil(size / DOWN_FRAME);
            this.budget.hold(reserve);
            try {
              const slice = bytes.subarray(offset, offset + size);
              await this.dispatchDown(slice);
            } finally {
              this.budget.release(reserve);
            }
            offset += size;
            processedBytes += size;
            if (processedBytes >= CRYPT_CHUNK && (offset < length || this.down.length)) {
              processedBytes = 0;
              await Promise.resolve();
            }
          }
        } finally {
          if (item) this.releaseDown(item);
          if (copy) this.budget.release(copy);
        }
      }
    } catch (error) {
      this.fault(error);
    } finally {
      this.downBusy = false;
      const done = this.downDone;
      this.downDone = this.downIdle = null;
      done?.();
      if (this.peerEnded) this.stop('kws-close');
    }
  }

  sendCredit(length) {
    this.assertSocket(this.socket);
    const bytes = new Uint8Array(12);
    const header = view(bytes);
    header.setUint32(0, CREDIT * 0x1000000 + this.sid);
    header.setUint32(4, 4);
    header.setUint32(8, length);
    this.writeNative(this.socket, bytes);
  }

  reconcileNative(socket, side, queued = nativeBufferedAmount(socket)) {
    const before = this.nativeBytes[side];
    if (!before) return;
    if (queued === undefined) {
      // This socket previously exposed a nonempty native queue. Its bytes
      // cannot safely be treated as drained when the reading disappears.
      this.stop('socket-buffer-unavailable');
    } else if (queued < before) {
      this.nativeBytes[side] = queued;
      if (queued) this.nativeProgressAt[side] = Date.now();
      this.budget.release(before - queued);
    }
  }

  scheduleNativeCheck(delay = 30) {
    if (this.nativeTimer !== null || !(this.nativeBytes[0] || this.nativeBytes[1])) return;
    const [clientBytes, peerBytes] = this.nativeBytes;
    const deadline = Math.min(
      clientBytes ? this.nativeProgressAt[0] + this.stallMs : Infinity,
      peerBytes ? this.nativeProgressAt[1] + this.stallMs : Infinity,
    );
    this.nativeTimer = setTimeout(() => {
      this.nativeTimer = null;
      if (this.ended) return;
      const before = this.nativeBytes[0] + this.nativeBytes[1];
      if (this.nativeBytes[0]) this.reconcileNative(this.socket, 0);
      if (this.nativeBytes[1]) this.reconcileNative(this.peer, 1);
      const time = Date.now();
      if (this.nativeBytes.some((bytes, side) => bytes && time - this.nativeProgressAt[side] >= this.stallMs)) {
        this.stop('socket-buffer-stall');
        return;
      }
      // Bound the polling cost while the native queue makes no progress.
      const drained = this.nativeBytes[0] + this.nativeBytes[1] < before;
      this.scheduleNativeCheck(drained ? 30 : Math.min(delay * 2, 250));
    }, Math.min(delay, Math.max(0, deadline - Date.now())));
  }

  writeNative(socket, payload, queued = nativeBufferedAmount(socket) ?? null) {
    const side = socket === this.socket ? 0 : 1;
    if (queued === null) {
      if (this.nativeBytes[side]) throw new LaneFault('socket-buffer-unavailable');
      socket.send(payload);
      return;
    }
    this.reconcileNative(socket, side, queued);
    this.budget.hold(payload.byteLength);
    const wasEmpty = this.nativeBytes[side] === 0;
    this.nativeBytes[side] += payload.byteLength;
    socket.send(payload);
    this.reconcileNative(socket, side);
    if (wasEmpty && this.nativeBytes[side]) this.nativeProgressAt[side] = Date.now();
    this.scheduleNativeCheck();
  }

  stop(kind, notify = true) {
    if (this.ended) return;
    this.phase = 'closed';
    if (this.responseTimer !== null) {
      if (kind === 'first-response-timeout') this.finishResponse('timeout');
      else if (['tcp-close', 'tcp-read', 'tcp-write', 'tcp-write-timeout', 'kws-close', 'kws-socket', 'kws-frame'].includes(kind)) {
        this.finishResponse('failed');
      }
    } else if ((kind === 'tcp-write' || kind === 'tcp-write-timeout') && this.firstSentAt === null) {
      // Preserve pre-business TCP initialization failure feedback.
      peerFeedback.get(this.peer)?.report('init-failed', null);
    }
    clearTimeout(this.responseTimer);
    this.responseTimer = null;
    clearTimeout(this.openTimer);
    clearTimeout(this.expiryTimer);
    clearTimeout(this.packetTimer);
    clearTimeout(this.writeTimer);
    clearTimeout(this.nativeTimer);
    clearTimeout(this.peerDrainTimer);
    this.openTimer = this.expiryTimer = this.packetTimer = this.nativeTimer = this.writeTimer = null;
    this.peerDrainTimer = null;
    this.budget.release(this.nativeBytes[0] + this.nativeBytes[1]);
    this.nativeBytes.fill(0);
    this.controller.abort();
    this.cancelWrite?.();
    this.creditWake?.();
    this.up.clear(item => this.releaseUp(item));
    this.down.clear(item => this.releaseDown(item));
    this.packets?.clear();
    this.packets = this.head = null;
    this.clientRead = this.peerWrite = null;
    const { socket, peer } = this;
    this.peer = null;
    if (peer) peerFeedback.delete(peer);
    socket.removeEventListener('message', this.onMessage);
    socket.removeEventListener('close', this.onClose);
    socket.removeEventListener('error', this.onError);
    if (peer && !this.directTCP) {
      peer.removeEventListener('message', this.onDown);
      peer.removeEventListener('close', this.onPeerClose);
      peer.removeEventListener('error', this.onPeerError);
    }
    this.release();
    const parentInvalid = kind === 'session-expired' || kind === 'revoked';
    // These close codes carry parent or policy status. A preceding lane CLOSE
    // would make the Bridge detach before it receives the WebSocket close.
    if (notify && !parentInvalid && kind !== 'frame' && socket.readyState === 1 && !congested(socket, 8)) {
      try { socket.send(encodeFrame(CLOSE, this.sid)); } catch {}
    }
    safeClose(socket, parentInvalid ? SESSION_EXPIRED_CLOSE : kind === 'frame' ? 1008 : kind === 'queue' ? 1013 : 1000);
    safeClose(peer);
  }
}


/* @inline bridge.js */

/* @inline admin-ui.js */

const bridgeSource = runBridge.toString();
function bridgeResponse(host, boot, fast) {
  const nonce = b64(random(18));
  const body = '<!doctype html><meta charset="utf-8"><script nonce="' + nonce + '">' +
    '(' + bridgeSource + ')(' + JSON.stringify('https://' + host) + ',' +
    JSON.stringify(fast) + ',' + JSON.stringify(boot) + ');</script>';
  return htmlResponse(body, [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'",
    "frame-ancestors http://127.0.0.1:*", "connect-src 'self' wss://" + host,
    "script-src 'nonce-" + nonce + "'", 'sandbox allow-same-origin allow-scripts',
  ].join('; '), permissions + ', clipboard-read=(), clipboard-write=()', { noIndex: true });
}

export {
  advanceCounter, configuration, connectKWS, createCTR, createTCPEngine, createUpstreamDial, createWorker, dialKWS, encodeFrame, issueToken,
  Lane, makeHead, packetSize, readHead, telegramTCP, telegramTCPAlternates, UpstreamRouter, verifyBridge, verifyToken, visitFrames, zwsHosts,
};
