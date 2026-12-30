// SPDX-License-Identifier: GPL-3.0-only
import { connect } from 'cloudflare:sockets';
// Derived from ToiCF/CF-Workers-TGProxy, e565c57ff58656fd544755f67e1c266148c0b88f, with modifications through 2026-11-20.

const SAMPLE_LIMIT = 32;
const SAMPLE_TTL = 5 * 60 * 1000;
const MIN_SAMPLES = 4;
const EWMA_WEIGHT = 0.2;

class RouteHistory {
  samples = null;
  total = 0;
  updatedAt = -Infinity;
  successEWMA = null;
  delayEWMA = null;

  record(outcome, elapsed, now) {
    if (now - this.updatedAt > SAMPLE_TTL) {
      this.total = 0;
      this.successEWMA = this.delayEWMA = null;
    }
    this.updatedAt = now;
    const success = outcome === 'success';
    const samples = this.samples ??= new Float64Array(SAMPLE_LIMIT);
    samples[this.total++ % SAMPLE_LIMIT] = success ? elapsed : outcome === 'timeout' ? -2 : -1;
    this.successEWMA = this.average(this.successEWMA, Number(success));
    if (success) this.delayEWMA = this.average(this.delayEWMA, elapsed);
  }

  average(previous, next) {
    return previous === null ? next : previous + EWMA_WEIGHT * (next - previous);
  }

  count(now) {
    return now - this.updatedAt > SAMPLE_TTL ? 0 : Math.min(this.total, SAMPLE_LIMIT);
  }

  confident(now) {
    return this.count(now) >= MIN_SAMPLES;
  }

  summary(now) {
    const count = this.count(now);
    if (!count) return null;
    const samples = this.samples.subarray(0, count);
    const successful = [...samples].filter(value => value >= 0).sort((a, b) => a - b);
    const percentile = p => successful[Math.ceil(p * successful.length) - 1] ?? null;
    return {
      count, successful: successful.length, timeouts: samples.filter(value => value === -2).length,
      p50: percentile(0.5), p95: percentile(0.95), success: this.successEWMA, delay: this.delayEWMA,
    };
  }
}

class RoutePreference {
  choice = 0;
  comparisons = 0;
  lanes = 0;
  explore = 0;

  choose(first, second, now) {
    const firstReady = first.response.confident(now);
    const secondReady = second.response.confident(now);
    if (!firstReady && !secondReady) {
      this.choice = this.comparisons = this.lanes = this.explore = 0;
      return 0;
    }
    if (firstReady !== secondReady) {
      // Periodically sample an unmeasured alternate even when the primary
      // never fails outright, so a slower healthy primary can be replaced.
      const primary = firstReady ? 0 : 1;
      return ++this.explore % 4 === 0 ? 1 - primary : primary;
    }
    this.explore = 0;
    const score = route => (route.dial.count(now) ? route.dial.delayEWMA ?? 0 : 0) +
      (route.response.delayEWMA ?? 0) + (1 - route.response.successEWMA) * 2000 +
      (route.dial.count(now) ? (1 - route.dial.successEWMA) * 1000 : 0);
    const scores = [score(first), score(second)];
    const ahead = scores[this.choice] - scores[1 - this.choice];
    if (ahead > Math.max(60, scores[this.choice] * 0.2)) {
      if (++this.comparisons === 2) {
        this.choice = 1 - this.choice;
        this.comparisons = 0;
      }
    } else {
      this.comparisons = 0;
    }
    // Sample the other route only on an actual client lane, so recovery can
    // be observed even when the two methods have different response times.
    return ++this.lanes % 8 === 0 ? 1 - this.choice : this.choice;
  }
}

const KiB = 1024;

const MiB = 1024 * KiB;

const MAX_PACKET = 8 * MiB + 4;

const EMPTY = new Uint8Array(0);

const subtle = crypto.subtle;

const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const binary = value => value instanceof ArrayBuffer ? new Uint8Array(value) : value;

function append(a, b) {
  const bytes = new Uint8Array(a.byteLength + b.byteLength);
  bytes.set(a);
  bytes.set(b, a.byteLength);
  return bytes;
}

class LaneFault extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

const random = n => crypto.getRandomValues(new Uint8Array(n));
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

const noStore = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
};
const permissions = 'autoplay=(), camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), hid=(), serial=()';

const unavailable = () => new Response(null, { status: 404, headers: noStore });
const overloaded = () => new Response(null, { status: 503, headers: { ...noStore, 'Retry-After': '1' } });

function publicHtmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function disguiseHtmlResponse(body, csp, permissionsPolicy, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-cache',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
      'Content-Security-Policy': csp,
      'Permissions-Policy': permissionsPolicy,
    },
  });
}

function htmlResponse(body, csp, permissionsPolicy, { status = 200, form = false, noIndex = form } = {}) {
  return new Response(body, { status, headers: {
    ...noStore,
    // Navigation form POSTs can send Origin: null under no-referrer.
    'Referrer-Policy': form ? 'same-origin' : noStore['Referrer-Policy'],
    ...(noIndex && { 'X-Robots-Tag': 'noindex, nofollow' }),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Permissions-Policy': permissionsPolicy,
  } });
}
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
const BOOTSTRAP = 1, SESSION = 2, RENEWAL = 3;
const BOOT_LIFETIME = 120, TICKET_LIFETIME = 300, GRANT_LIFETIME = 12 * 3600;
const FAST_TICKET_LIFETIME = 90, PORTAL_VIEW_TTL = 15 * 60;
const MAX_SID = 0xffffff;
const SESSION_EXPIRED_CLOSE = 4001;
const ADMIN_BODY_LIMIT = 1024;
const FIRST_TCP_WRITE_MS = 3500;
const FIRST_PACKET_MS = 8000;
const FIRST_PACKET_MAX_MS = 24000;
const textEncoder = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const hexString = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const hex = value => Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
// A canonical 32-byte base64url token has two zero padding bits.
const isSameOrigin = (headers, origin) => {
  const value = headers.get('Origin');
  return value === origin || value === origin + ':443';
};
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
  // Short passwords (8-15 bytes) use 32k iterations (2x stronger while staying
  // safely under Cloudflare Free Plan's 10ms CPU limit). Passwords >= 16 bytes
  // retain 16k iterations so existing v0.5.x links stay 100% unchanged.
  const iterations = password.byteLength < 16 ? 32000 : 16000;
  return subtle.deriveBits({
    name: 'PBKDF2',
    hash: 'SHA-256',
    salt: textEncoder.encode('cf-tgproxy-dashboard-v1\0' + host),
    iterations,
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
const loginAttempts = new Map();
let loginTimestamps = [];
const LOGIN_WINDOW_MS = 60000;
const MAX_LOGIN_KEYS = 512;
const bridgeFailures = new Map();
let bridgeFailTimestamps = [];
const BRIDGE_FAIL_WINDOW_MS = 60000;
const MAX_BRIDGE_FAIL_KEYS = 512;

function portalPassword(env) {
  const value = env.p;
  if (typeof value !== 'string' || value.length < 8 || value.length > 256) return null;
  const bytes = textEncoder.encode(value);
  return bytes.length <= 256 ? bytes : null;
}

function clientIp(request) {
  return (request.headers.get('CF-Connecting-IP') ?? '').trim().slice(0, 64) || 'unknown';
}

function allowLogin(request, host) {
  const time = Date.now();
  const cutoff = time - LOGIN_WINDOW_MS;
  loginTimestamps = loginTimestamps.filter(ts => ts > cutoff);
  const key = host + '/' + clientIp(request);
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

function bridgeFailBlocked(request, host) {
  const cutoff = Date.now() - BRIDGE_FAIL_WINDOW_MS;
  bridgeFailTimestamps = bridgeFailTimestamps.filter(ts => ts > cutoff);
  if (bridgeFailTimestamps.length >= 240) return true;
  const key = host + '/' + clientIp(request);
  const bucket = bridgeFailures.get(key);
  if (!bucket) return false;
  const live = bucket.filter(ts => ts > cutoff);
  if (!live.length) {
    bridgeFailures.delete(key);
    return false;
  }
  if (live.length !== bucket.length) bridgeFailures.set(key, live);
  return live.length >= 12;
}

function recordBridgeFailure(request, host) {
  const time = Date.now();
  const cutoff = time - BRIDGE_FAIL_WINDOW_MS;
  bridgeFailTimestamps = bridgeFailTimestamps.filter(ts => ts > cutoff);
  const key = host + '/' + clientIp(request);
  const bucket = (bridgeFailures.get(key) ?? []).filter(ts => ts > cutoff);
  if (!bridgeFailures.has(key) && bridgeFailures.size >= MAX_BRIDGE_FAIL_KEYS) {
    for (const [entryKey, list] of bridgeFailures) {
      if (!list.some(ts => ts > cutoff)) bridgeFailures.delete(entryKey);
    }
    if (bridgeFailures.size >= MAX_BRIDGE_FAIL_KEYS) bridgeFailures.delete(bridgeFailures.keys().next().value);
  }
  bucket.push(time);
  bridgeFailures.delete(key);
  bridgeFailures.set(key, bucket);
  bridgeFailTimestamps.push(time);
}

const passwordDigest = async bytes => new Uint8Array(await subtle.digest('SHA-256', bytes));

async function routePortalPost(request, env, url, host) {
  const { method, headers } = request;
  if (!isSameOrigin(headers, url.origin) ||
      headers.get('Content-Type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded' ||
      !lengthAllowed(headers, ADMIN_BODY_LIMIT)) return unavailable();
  if (!allowLogin(request, host)) return disguiseResponse(method, host, { errorKind: 'rate', status: 429 });
  const body = await readBoundedBody(request, ADMIN_BODY_LIMIT);
  if (!body) return disguiseResponse(method, host, { errorKind: 'invalid', status: 401 });
  const field = disguiseFieldName(host);
  const submitted = new URLSearchParams(new TextDecoder().decode(body)).getAll(field);
  if (submitted.length !== 1) return unavailable();
  const password = portalPassword(env);
  const value = textEncoder.encode(submitted[0]);
  if (!password || !value.length || value.length > 256 ||
      !equalBytes(await passwordDigest(value), await passwordDigest(password))) {
    return disguiseResponse(method, host, { errorKind: 'invalid', status: 401 });
  }
  const cfg = await configuration(env, host, true, password).catch(() => null);
  if (!cfg) return disguiseResponse(method, host, { errorKind: 'busy', status: 503 });
  return portalResponse(method, host, cfg.secret, PORTAL_VIEW_TTL);
}

async function routeRequest(request, env, dial, directTCP) {
  const url = new URL(request.url);
  const host = canonicalHost(url);
  if (!host) return unavailable();
  const { method } = request;
  const path = url.pathname;
  if (path === '/' && !url.search) {
    if (method === 'GET' || method === 'HEAD') return disguiseResponse(method, host);
    if (method === 'POST') return routePortalPost(request, env, url, host);
    return unavailable();
  }
  return routeProxyRequest(request, env, url, host, dial, directTCP);
}

async function routeProxyRequest(request, env, url, host, dial, directTCP) {
  const { method, headers } = request;
  const path = url.pathname;
  const sameOrigin = !headers.has('Origin') || isSameOrigin(headers, url.origin);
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
  if (capability && bridgeFailBlocked(request, host)) return unavailable();
  const password = portalPassword(env);
  if (!password) return unavailable();

  const cfg = await configuration(env, host, false, password);
  if (!cfg) return unavailable();

  if (capability) {
    if (!(await verifyBridge(cfg.bridgeKey, host, capability))) {
      recordBridgeFailure(request, host);
      return unavailable();
    }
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
  const protocol = (headers.get('Sec-WebSocket-Protocol') ?? '').trim();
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

// Counters are big-endian, including carries through the highest bytes.
function advanceCounter(counter, blocks) {
  for (let i = counter.length - 1; i >= 0 && blocks; i--) {
    const sum = counter[i] + (blocks & 255);
    counter[i] = sum;
    blocks = Math.floor(blocks / 256) + (sum >>> 8);
  }
  return blocks !== 0;
}

function createCTR(rawKey, counter) {
  const pendingKey = subtle.importKey('raw', rawKey, 'AES-CTR', false, ['encrypt']);
  let key;
  // A lane can close before using every key. The first use still sees a failed import.
  void pendingKey.catch(() => {});
  const iv = new Uint8Array(counter);
  const ivLow = view(iv);
  const start = new Uint8Array(16);
  const tail = new Uint8Array(16);
  let remaining = 0, busy = false, exhausted = false;

  return async function crypt(value, reusePadding = false) {
    if (busy) throw new Error('concurrent CTR use');
    const bytes = binary(value);
    if (!bytes.byteLength) return EMPTY;
    if (bytes.length <= remaining) {
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < out.length; i++) out[i] = bytes[i] ^ tail[16 - remaining + i];
      remaining -= out.length;
      return out;
    }
    if (exhausted) throw new Error('CTR exhausted');
    busy = true;
    try {
      const skip = remaining ? 16 - remaining : 0;
      const end = skip + bytes.length;
      const padded = Math.ceil(end / 16) * 16;
      const blocks = (padded >>> 4) - (skip ? 1 : 0);
      start.set(iv);
      // Check the full counter only when the low word would carry. The
      // common path keeps the original starting block without a second copy.
      if (ivLow.getUint32(12) + blocks - 1 > 0xffffffff) {
        if (advanceCounter(start, blocks - 1)) throw new Error('CTR exhausted');
        start.set(iv);
      }
      if (skip) {
        for (let i = 15; i >= 0; i--) if (start[i]--) break;
      }
      let input = bytes;
      if (padded !== bytes.length) {
        if (reusePadding && bytes.byteOffset === skip && bytes.buffer.byteLength === padded) {
          // Callers pass only a full, freshly decrypted view. Bytes beyond
          // that view are private scratch and the tail must start at zero.
          input = new Uint8Array(bytes.buffer);
          input.fill(0, 0, skip);
          input.fill(0, end);
        } else {
          input = new Uint8Array(padded);
          input.set(bytes, skip);
        }
      }
      key ??= await pendingKey;
      const result = new Uint8Array(await subtle.encrypt(
        { name: 'AES-CTR', counter: start, length: 128 }, key, input,
      ));
      exhausted = advanceCounter(iv, blocks);
      remaining = padded - end;
      if (remaining) tail.set(result.subarray(end), 16 - remaining);
      return skip || remaining ? result.subarray(skip, end) : result;
    } finally {
      busy = false;
    }
  };
}

async function obfuscationCipher(head, secret, reverse = false) {
  const bytes = reverse ? head.slice(8, 56).reverse() : head.subarray(8, 56);
  const raw = bytes.subarray(0, 32);
  const key = secret.length ? await subtle.digest('SHA-256', append(raw, secret)) : raw;
  return createCTR(key, bytes.subarray(32));
}

async function clientDownlinkMaterial(head, secret) {
  const bytes = head.slice(8, 56).reverse();
  const raw = bytes.subarray(0, 32);
  const key = secret.length ? new Uint8Array(await subtle.digest('SHA-256', append(raw, secret))) : raw;
  const material = new Uint8Array(48);
  material.set(key, 0);
  material.set(bytes.subarray(32), 32);
  return material;
}

function readHead(head) {
  const header = view(head);
  const tag = header.getUint32(56, true);
  const mode = tag === 0xefefefef ? 0xef : tag === 0xeeeeeeee ? 0xee : tag === 0xdddddddd ? 0xdd : 0;
  const dc = header.getInt16(60, true);
  if (!mode || Math.abs(dc) < 1 || Math.abs(dc) > 5) throw new LaneFault('obfuscation');
  return { mode, dc: Math.abs(dc), media: dc < 0 };
}

const forbiddenHeadPrefixes = [0x48454144, 0x504f5354, 0x47455420, 0x4f505449, 0xeeeeeeee, 0xdddddddd, 0x16030102];

function makeHead({ mode, dc, media }, downlinkMaterial = null) {
  const head = new Uint8Array(64);
  const header = view(head);
  do {
    crypto.getRandomValues(head);
  } while (head[0] === 0xef || forbiddenHeadPrefixes.includes(header.getUint32(0)) || !header.getUint32(4));
  if (downlinkMaterial) head.set(downlinkMaterial.slice().reverse(), 8);
  head.fill(mode, 56, 60);
  header.setInt16(60, media ? -dc : dc, true);
  return head;
}

function packetSize(bytes, offset, mode) {
  const available = bytes.length - offset;
  let header, payload;
  if (mode === 0xef) {
    const words = bytes[offset] & 127;
    if (words === 127 && available < 4) return 0;
    header = words === 127 ? 4 : 1;
    payload = header === 1 ? words * 4 :
      (bytes[offset + 1] | (bytes[offset + 2] << 8) | (bytes[offset + 3] << 16)) * 4;
  } else {
    if (available < 4) return 0;
    header = 4;
    payload = (bytes[offset] | (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) & 0x7fffffff;
  }
  if (!payload || header + payload > MAX_PACKET) throw new LaneFault('packet');
  return header + payload;
}

class PacketAssembly {
  prefix = new Uint8Array(4);
  size = 0;
  length = 0;
  packet = null;
  filled = 0;

  constructor(mode, budget) {
    this.mode = mode;
    this.budget = budget;
  }

  get pending() { return this.length > 0 || this.size > 0; }

  add(bytes, offset) {
    if (!this.length) {
      const width = this.mode === 0xef && ((this.size ? this.prefix[0] : bytes[offset]) & 127) !== 127 ? 1 : 4;
      const take = Math.min(width - this.size, bytes.length - offset);
      this.prefix.set(bytes.subarray(offset, offset + take), this.size);
      this.size += take;
      offset += take;
      if (this.size < width) return { offset, packet: null };
      this.length = packetSize(this.prefix, 0, this.mode);
      this.filled = width;
      this.size = 0;
    }
    const take = Math.min(this.length - this.filled, bytes.length - offset);
    const required = this.filled + take;
    const previous = this.packet?.length ?? 0;
    if (required > previous) {
      // Grow with received bytes, so a four-byte length cannot reserve an
      // entire maximum-size packet. Charge both buffers during a resize.
      const capacity = Math.min(this.length, Math.max(required, 64 * KiB, 2 * previous));
      this.budget.hold(capacity);
      try {
        const next = new Uint8Array(capacity);
        next.set(this.packet ? this.packet.subarray(0, this.filled) : this.prefix.subarray(0, this.filled));
        this.packet = next;
      } catch (error) {
        this.budget.release(capacity);
        throw error;
      }
      if (previous) this.budget.release(previous);
    }
    this.packet.set(bytes.subarray(offset, offset + take), this.filled);
    this.filled += take;
    offset += take;
    if (this.filled < this.length) return { offset, packet: null };
    const packet = this.packet;
    this.packet = null;
    this.length = 0;
    return { offset, packet };
  }

  clear() {
    if (this.packet) this.budget.release(this.packet.length);
    this.packet = null;
    this.size = this.length = 0;
  }
}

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

const FIRST_RESPONSE_MS = 5000;
const FIRST_RESPONSE_MAX_MS = 8000;

const dcIndex = ({ dc, media }) => (dc - 1) * 2 + Number(media);
const peerFeedback = new WeakMap();

function responseLimit(history, now) {
  const delay = history.confident(now) && history.successEWMA >= 0.75 ? history.delayEWMA : 0;
  return Math.min(FIRST_RESPONSE_MAX_MS, Math.max(FIRST_RESPONSE_MS, Math.ceil(delay * 3 + 750)));
}

const kwsHosts = ({ dc, media }) => [
  'kws' + dc + (media ? '-1' : '') + '.web.telegram.org',
  'kws' + dc + (media ? '' : '-1') + '.web.telegram.org',
];

const zwsHosts = ({ dc, media }) => [
  'zws' + dc + (media ? '-1' : '') + '.web.telegram.org',
  'zws' + dc + (media ? '' : '-1') + '.web.telegram.org',
];

function safeClose(socket, code = 1000) {
  try { socket?.close(code); } catch {}
}

function releaseSocket(socket) {
  try { socket.accept(); } catch {}
  safeClose(socket);
}

function releaseUpgrade(response) {
  if (response.webSocket) releaseSocket(response.webSocket);
  else void response.body?.cancel().catch(() => {});
}

const MAX_PARALLEL_BACKUPS = 8;
const MAX_PENDING_DIALS = 128 + MAX_PARALLEL_BACKUPS;
let parallelBackups = 0;
let pendingDials = 0;

function startDial() {
  if (pendingDials >= MAX_PENDING_DIALS) throw new LaneFault('upstream-dial-limit');
  pendingDials++;
}

const newRoute = () => ({ dial: new RouteHistory(), response: new RouteHistory() });

// Each route keeps state for its two official endpoints only. A new isolate
// starts with the protocol's original control/media preference.
class UpstreamRouter {
  paths = Array.from({ length: 10 }, () => Array.from({ length: 2 }, () => ({
    failures: 0, lastFailure: 0, retryAt: 0, serial: 0, latestDial: 0,
    responseRetryAt: 0, latestResponse: 0, cooldownLevel: 0, ...newRoute(),
  })));
  preferences = Array.from({ length: 10 }, () => new RoutePreference());

  constructor(clock = Date.now) {
    this.clock = clock;
  }

  path(info, candidate) {
    return this.paths[dcIndex(info)][candidate];
  }

  plan(info) {
    const primary = this.retryAt(info, 0);
    const alternate = this.retryAt(info, 1);
    const time = this.clock();
    const [first, second] = this.paths[dcIndex(info)];
    const selected = Math.max(primary, alternate) > time ?
      Number(primary > alternate) : this.preferences[dcIndex(info)].choose(first, second, time);
    return [selected, 1 - selected];
  }

  canHedge(info, candidate) {
    return this.retryAt(info, candidate) <= this.clock();
  }

  retryAt(info, candidate) {
    const path = this.path(info, candidate);
    return Math.max(path.retryAt, path.responseRetryAt);
  }

  start(info, candidate) {
    const path = this.path(info, candidate);
    const generation = ++path.serial;
    const time = this.clock();
    if (path.retryAt && path.retryAt <= time) path.retryAt = time + 5000;
    const record = (success, reason) => {
      if (generation < path.latestDial) return;
      path.latestDial = generation;
      const completed = this.clock();
      path.dial.record(success ? 'success' : reason === 'timeout' ? 'timeout' : 'failed', completed - time, completed);
      if (success) {
        path.failures = path.retryAt = 0;
        if (!path.responseRetryAt) path.cooldownLevel = 0;
      } else {
        path.failures = completed - path.lastFailure <= 30000 ? path.failures + 1 : 1;
        path.lastFailure = completed;
        if (path.failures >= 2) {
          path.cooldownLevel = Math.min(3, path.cooldownLevel + 1);
          path.retryAt = completed + Math.min(60000, 15000 * (2 ** (path.cooldownLevel - 1)));
        }
      }
    };
    record.report = (outcome, elapsed) => {
      if (generation < path.latestResponse) return;
      path.latestResponse = generation;
      const time = this.clock();
      path.response.record(outcome, elapsed, time);
      if (outcome === 'success') {
        path.responseRetryAt = 0;
        path.cooldownLevel = 0;
      } else {
        path.cooldownLevel = Math.min(3, path.cooldownLevel + 1);
        path.responseRetryAt = time + Math.min(60000, 15000 * (2 ** (path.cooldownLevel - 1)));
      }
    };
    record.limit = () => responseLimit(path.response, this.clock());
    return record;
  }
}

const kwsRouter = new UpstreamRouter();

async function dialKWS(info, signal, allowHedge) {
  try {
    return await connectKWS(info, signal, fetch, 2200, 300, kwsRouter, allowHedge, 3400);
  } catch (error) {
    if (signal.aborted || error?.kind === 'obfuscation') throw error;
    return connectKWS(info, signal, fetch, 1600, 250, undefined, undefined, 2000, zwsHosts(info));
  }
}

// Regular IPv4 bootstrap DCs from TDLib's ConnectionCreator.cpp. Media
// destinations have separate options and must keep using the KWS route.
const telegramTCP = Object.freeze([
  '149.154.175.50', '149.154.167.51', '149.154.175.100', '149.154.167.91', '149.154.171.5',
]);
// Official secondary production IPv4/IPv6 addresses from TDLib's ConnectionCreator.cpp.
const telegramTCPAlternates = Object.freeze([
  Object.freeze(['2001:b28:f23d:f001::a']),
  Object.freeze(['95.161.76.100', '2001:67c:4e8:f002::a']),
  Object.freeze(['2001:b28:f23d:f003::a']),
  Object.freeze(['2001:67c:4e8:f004::a']),
  Object.freeze(['2001:b28:f23f:f005::a']),
]);
const tcpEndpoints = dc => [telegramTCP[dc - 1], ...telegramTCPAlternates[dc - 1]];
const TCP_DIAL_MS = 750;
const TCP_COOLDOWN_MS = 15000;

function closeTCP(socket) {
  try { void socket.close().catch(() => {}); } catch {}
}

class TCPPeer {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader({ mode: 'byob' });
    try { this.writer = socket.writable.getWriter(); }
    catch (error) {
      this.reader.releaseLock();
      throw error;
    }
  }

  read(size, previous) {
    return this.reader.read(new Uint8Array(previous?.byteLength === size ? previous : size));
  }

  write(bytes) {
    return this.writer.write(bytes);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    closeTCP(this.socket);
    try { this.reader.releaseLock(); }
    finally { this.writer.releaseLock(); }
  }
}

function createTCPEngine(open, timeout = TCP_DIAL_MS) {
  return async ({ dc, media }, signal, endpointIndex = 0) => {
    if (!Number.isInteger(dc) || dc < 1 || dc > telegramTCP.length || media !== false) {
      throw new LaneFault('obfuscation');
    }
    if (signal.aborted) throw new LaneFault('tcp-cancelled');
    startDial();
    let socket, timer, abort;
    const endpoints = tcpEndpoints(dc);
    const hostname = endpoints[endpointIndex % endpoints.length];
    try {
      socket = open({ hostname, port: 443 }, { secureTransport: 'off', allowHalfOpen: false });
      void socket.closed.catch(() => {});
      const stopped = new Promise((_, reject) => {
        abort = () => reject(new LaneFault('tcp-cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new LaneFault('tcp-connect-timeout')), timeout);
        if (signal.aborted) abort();
      });
      await Promise.race([socket.opened, stopped]);
      if (signal.aborted) throw new LaneFault('tcp-cancelled');
      return new TCPPeer(socket);
    } catch (error) {
      if (socket) closeTCP(socket);
      throw error;
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
      pendingDials--;
    }
  };
}

const tcpRoutes = Array.from({ length: 5 }, newRoute);

function createUpstreamDial(tcpDial, kwsDial = dialKWS, options = {}) {
  const retryAt = new Float64Array(telegramTCP.length);
  const responseRetryAt = new Float64Array(telegramTCP.length);
  const generations = new Float64Array(telegramTCP.length);
  const latestDial = new Float64Array(telegramTCP.length);
  const latestResponse = new Float64Array(telegramTCP.length);
  const endpointIndexes = new Uint8Array(telegramTCP.length);
  const failStreak = new Uint8Array(telegramTCP.length);
  const routes = options.tcpRoutes ?? Array.from({ length: 5 }, newRoute);
  const kwsRoutes = options.kwsRoutes ?? (kwsDial === dialKWS ? kwsRouter : null);
  const coldHedgeMs = options.coldHedgeMs ?? null;
  const preferences = Array.from({ length: 5 }, () => new RoutePreference());
  return async (info, signal) => {
    const { dc, media } = info;
    if (!Number.isInteger(dc) || dc < 1 || dc > telegramTCP.length || typeof media !== 'boolean') {
      throw new LaneFault('obfuscation');
    }
    if (signal.aborted) throw new LaneFault('upstream-cancelled');
    const index = dc - 1;
    if (media) return kwsDial(info, signal);
    const time = Date.now();
    if (Math.max(retryAt[index], responseRetryAt[index]) > time) {
      return kwsDial(info, signal);
    }
    const route = routes[index];
    // A cooling preferred endpoint does not rule out the other endpoint.
    // Leave plan() to the actual dial so we don't advance its sampling twice.
    const preferred = kwsRoutes?.preferences[dcIndex(info)].choice ?? 0;
    const kwsCandidate = kwsRoutes && !kwsRoutes.canHedge(info, preferred) ? 1 - preferred : preferred;
    const kws = kwsRoutes?.path(info, kwsCandidate);
    const available = !kws || kwsRoutes.canHedge(info, kwsCandidate);
    const viable = kws && available && kws.response.confident(time);
    const preferKWS = viable && preferences[index].choose(route, kws, time) === 1;
    const primary = preferKWS ? kws : route;
    const canRace = viable && route.dial.confident(time) && primary.dial.confident(time) &&
      primary.dial.delayEWMA !== null;
    const delay = canRace ? Math.min(500, Math.max(120, Math.round(primary.dial.delayEWMA * 1.5 + 30))) :
      available && !preferKWS ? coldHedgeMs : null;
    const methods = [openTCP, (child, allowHedge) => kwsDial(info, child, allowHedge)];
    if (preferKWS) methods.reverse();
    return selectUpstream(methods, signal, delay);

    async function openTCP(child) {
      const started = Date.now();
      const generation = ++generations[index];
      const ep = endpointIndexes[index];
      const count = 1 + telegramTCPAlternates[index].length;
      const cool = (outcome, elapsed) => {
        if (generation < latestResponse[index]) return;
        latestResponse[index] = generation;
        const completed = Date.now();
        if (outcome !== 'init-failed') route.response.record(outcome, elapsed, completed);
        if (outcome === 'success') {
          failStreak[index] = 0;
          responseRetryAt[index] = 0;
        } else {
          endpointIndexes[index] = (ep + 1) % count;
          failStreak[index] = Math.min(4, failStreak[index] + 1);
          responseRetryAt[index] = completed + Math.min(120000, TCP_COOLDOWN_MS * (2 ** (failStreak[index] - 1)));
        }
      };
      try {
        const peer = await tcpDial(info, child, ep);
        if (child.aborted) {
          safeClose(peer);
          throw new LaneFault('tcp-cancelled');
        }
        const completed = Date.now();
        const elapsed = completed - started;
        if (generation >= latestDial[index]) {
          latestDial[index] = generation;
          route.dial.record('success', elapsed, completed);
          failStreak[index] = 0;
          retryAt[index] = 0;
        }
        peerFeedback.set(peer, { report: cool, limit: () => responseLimit(route.response, Date.now()) });
        return peer;
      } catch (error) {
        if (child.aborted || error?.kind === 'upstream-dial-limit') throw error;
        const timeout = error?.kind === 'tcp-connect-timeout';
        const completed = Date.now();
        if (generation >= latestDial[index]) {
          latestDial[index] = generation;
          route.dial.record(timeout ? 'timeout' : 'failed', completed - started, completed);
          endpointIndexes[index] = (ep + 1) % count;
          failStreak[index] = Math.min(4, failStreak[index] + 1);
          retryAt[index] = completed + Math.min(120000, TCP_COOLDOWN_MS * (2 ** (failStreak[index] - 1)));
        }
        throw error;
      }
    }
  };
}

// Race the transport handshakes only. The Lane creates and sends one
// Obfuscated2 header, after selecting the transport that owns the stream.
function selectUpstream(methods, signal, delay) {
  return new Promise((resolve, reject) => {
    const attempts = [new AbortController(), new AbortController()];
    const pending = [false, false];
    const resumeHedge = [null, null];
    let done = false, fallback = false, reserved = false;
    const timer = delay === null ? null : setTimeout(() => {
      if (parallelBackups >= MAX_PARALLEL_BACKUPS) return;
      reserved = true;
      parallelBackups++;
      startBackup();
    }, delay);
    const abort = () => finish(-1, null, new LaneFault('tcp-cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    start(0);

    function finish(winner, peer, error) {
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (reserved) parallelBackups--;
      resumeHedge.fill(null);
      for (const [index, attempt] of attempts.entries()) if (index !== winner) attempt.abort();
      if (!peer) reject(error);
      else resolve(peer);
    }

    function startBackup() {
      clearTimeout(timer);
      fallback = true;
      start(1);
    }

    function start(index) {
      pending[index] = true;
      const child = attempts[index].signal;
      // Let KWS retry its deferred hedge as soon as the competing transport fails.
      const other = 1 - index;
      const dial = async () => methods[index](child, resume => {
        if (!pending[other]) return true;
        resumeHedge[index] = resume;
        return false;
      });
      void dial().then(peer => {
        pending[index] = false;
        if (done) releaseSocket(peer);
        else finish(index, peer);
      }, error => {
        pending[index] = false;
        if (done) return;
        if (!fallback) {
          startBackup();
        } else if (!pending[other]) {
          finish(-1, null, error);
        } else {
          if (reserved) {
            reserved = false;
            parallelBackups--;
          }
          const resume = resumeHedge[other];
          resumeHedge[other] = null;
          resume?.();
        }
      });
    }
  });
}

const dialUpstream = createUpstreamDial(createTCPEngine(connect), dialKWS, { tcpRoutes, coldHedgeMs: 150 });

async function attemptKWS(host, attempt, fetcher, timeout, record) {
  const signal = attempt.signal;
  if (signal.aborted) return null;
  try { startDial(); }
  catch { return null; }
  let wake;
  const stopped = new Promise(resolve => { wake = () => resolve(null); });
  signal.addEventListener('abort', wake, { once: true });
  const timer = setTimeout(() => {
    record('timeout');
    attempt.abort();
  }, timeout);
  try {
    const response = await Promise.race([stopped, fetcher('https://' + host + '/apiws', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'binary' },
      redirect: 'manual',
      signal,
    }).then(result => {
      if (!signal.aborted) return result;
      releaseUpgrade(result);
      return null;
    })]);
    if (!response) return null;
    // An upgraded connection can close before its response reaches this attempt.
    if (signal.aborted || response.status !== 101 || !response.webSocket || response.webSocket.readyState >= 2 ||
        response.headers.get('Sec-WebSocket-Protocol') !== 'binary') {
      if (!signal.aborted) {
        record(response.status === 101 ? 'protocol' : 'http');
      }
      releaseUpgrade(response);
      return null;
    }
    record(null);
    return response.webSocket;
  } catch {
    if (!signal.aborted) record('network');
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', wake);
    pendingDials--;
  }
}

async function connectKWS(info, signal, fetcher = fetch, timeout = 3000, backupDelay = 900, router, allowHedge, totalMs = Infinity, customHosts) {
  if (!Number.isInteger(info.dc) || info.dc < 1 || info.dc > 5 || typeof info.media !== 'boolean') {
    throw new LaneFault('obfuscation');
  }
  if (signal.aborted) throw new LaneFault('kws-connect');

  const hosts = customHosts ?? kwsHosts(info);
  const order = router?.plan(info) ?? [0, 1];
  const primaryDial = router?.path(info, order[0]).dial;
  const effectiveBackupDelay = primaryDial && primaryDial.confident(router.clock()) && primaryDial.delayEWMA !== null
    ? Math.min(backupDelay, Math.max(150, Math.round(primaryDial.delayEWMA * 2.2 + 70)))
    : backupDelay;
  const attempts = [];
  const started = Date.now();

  return new Promise((resolve, reject) => {
    let done = false, pending = 0, backupStarted = false, parallel = false;
    const timer = setTimeout(tryHedge, effectiveBackupDelay);

    function tryHedge() {
      if (done || backupStarted || parallelBackups >= MAX_PARALLEL_BACKUPS) return;
      if (router && !router.canHedge(info, order[1])) return;
      if (allowHedge && !allowHedge(tryHedge)) return;
      parallel = true;
      parallelBackups++;
      startBackup();
    }

    const abort = () => finish(-1, null);
    signal.addEventListener('abort', abort, { once: true });
    start(0);

    function finish(winner, socket) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (parallel) parallelBackups--;
      for (const [i, attempt] of attempts.entries()) {
        if (i !== winner) attempt.abort();
      }
      if (!socket) {
        reject(new LaneFault('kws-connect'));
        return;
      }
      resolve(socket);
    }

    function startBackup() {
      backupStarted = true;
      clearTimeout(timer);
      start(1);
    }

    function start(index) {
      const remaining = totalMs - (Date.now() - started);
      if (remaining <= 0) {
        if (!pending) finish(-1, null);
        return;
      }
      pending++;
      const attempt = new AbortController();
      attempts[index] = attempt;
      const candidate = order[index];
      const record = router?.start(info, candidate);
      void attemptKWS(hosts[candidate], attempt, fetcher, Math.min(timeout, remaining), reason => {
        record?.(!reason, reason);
      }).then(socket => {
        pending--;
        if (done) {
          if (socket) releaseSocket(socket);
          return;
        }
        if (socket) {
          if (record) peerFeedback.set(socket, record);
          finish(index, socket);
        } else if (!backupStarted) {
          startBackup();
        } else if (!pending) {
          finish(-1, null);
        }
      });
    }
  });
}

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


function runBridge(origin, fast, bootstrap) {
  'use strict';
  const WS = origin.replace(/^https:/, 'wss:') + '/api/v1/ws';
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const lanes = new Map(), used = new Set();
  const lifetime = new AbortController();
  const rejected = Symbol();
  const maxQueued = 32 * 1024 * 1024;
  const socketBufferLimit = 2 * 1024 * 1024;
  const startMs = 20000, firstUploadMs = 7500;
  function startupUpgradeMs(retries) {
    return retries === 0 ? 3500 : retries === 1 ? 5500 : 8000;
  }
  // Include TCP fallback + KWS dialing + the maximum learned response window.
  // Worker-side failures still close ordinary silent upstreams after 5 seconds.
  const firstDataMs = 18000;
  const firstUploadExtensionMs = 24000;
  const HEARTBEAT_MS = 45000;
  const PONG_TIMEOUT_MS = 8000;
  const hashMatch = /^#android=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  const fragment = hashMatch ? hashMatch[1] : undefined;
  try { history.replaceState(null, '', location.pathname); } catch (_e) {}
  let port, started = false, ready = false, delivered = false, closed = false, failing = false, status;
  let startupDeadline = 0, startupTimer, initTimer = 0, onDomReady = null;
  let keepalive = Boolean(fast && fast.ka === 1);
  let lastActiveWall = Date.now();
  let ticket = '', grant = '', until = 0, wallUntil = 0, renewal;
  let renewalNotBefore = 0;
  let pendingBytes = 0, pendingItems = 0, bufferedUpperBound = 0;
  let trafficTimer = null, sentBytes = 0, receivedBytes = 0;

  function report(state) {
    if (state === status || closed) return;
    status = state;
    port.postMessage({ t: 'status', state });
  }

  function noteTraffic(up, down) {
    sentBytes += up;
    receivedBytes += down;
    if (trafficTimer !== null) return;
    trafficTimer = setTimeout(() => {
      trafficTimer = null;
      const report = { t: 'traffic', up: sentBytes, down: receivedBytes };
      sentBytes = receivedBytes = 0;
      if (closed) return;
      try { port.postMessage(report); } catch (_e) { fail(); }
    }, 100);
  }

  function toArrayBuffer(value) {
    if (value instanceof ArrayBuffer) return value;
    if (ArrayBuffer.isView(value)) {
      return value.byteOffset === 0 && value.byteLength === value.buffer.byteLength &&
        value.buffer instanceof ArrayBuffer ?
        value.buffer : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    }
    if (value && Object.prototype.toString.call(value) === '[object ArrayBuffer]') return value;
    return null;
  }

  function eachFrame(buffer, fn) {
    const isBuf = buffer instanceof ArrayBuffer ||
      (buffer && Object.prototype.toString.call(buffer) === '[object ArrayBuffer]');
    if (!isBuf || !buffer.byteLength || buffer.byteLength > 2097152) throw Error();
    const data = new DataView(buffer);
    let n = 0;
    for (let offset = 0; offset < buffer.byteLength;) {
      if (buffer.byteLength - offset < 8 || ++n > 4096) throw Error();
      const id = data.getUint32(offset);
      const length = data.getUint32(offset + 4);
      const end = offset + 8 + length;
      if (length > 1048576 || end > buffer.byteLength) throw Error();
      fn(id >>> 24, id & 0xffffff, length, offset, end, data);
      offset = end;
    }
  }

  function clearHeartbeat(lane) {
    clearTimeout(lane.hbTimer);
    clearTimeout(lane.pongTimer);
    lane.hbTimer = 0;
    lane.pongTimer = 0;
  }

  function scheduleHeartbeat(lane) {
    if (!keepalive || closed || lane.done || !lane.opened || !lane.received) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    clearTimeout(lane.hbTimer);
    lane.hbScheduledAt = Date.now();
    lane.hbTimer = setTimeout(() => {
      lane.hbTimer = 0;
      sendPing(lane, false);
    }, HEARTBEAT_MS);
  }

  function sendPing(lane, forceCheck) {
    const ws = lane.socket;
    if (!keepalive || closed || lane.done || !lane.opened || !lane.received || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (lane.pongTimer) return;
    if (socketBuffer(ws) > 0) {
      scheduleHeartbeat(lane);
      return;
    }
    const slept = !forceCheck && Boolean(lane.hbScheduledAt && Date.now() - lane.hbScheduledAt >= HEARTBEAT_MS + 15000);
    const ping = new ArrayBuffer(8);
    new DataView(ping).setUint32(0, 5 * 0x1000000 + lane.id);
    try { ws.send(ping); } catch (_e) { laneFailed(lane); return; }
    if (lane.pongCapable || forceCheck || slept) {
      clearTimeout(lane.pongTimer);
      lane.pongTimer = setTimeout(() => {
        lane.pongTimer = 0;
        laneFailed(lane);
      }, forceCheck ? 4000 : PONG_TIMEOUT_MS);
    } else {
      scheduleHeartbeat(lane);
    }
  }

  function probeLiveLanes() {
    if (!keepalive || closed) return;
    lastActiveWall = Date.now();
    for (const lane of lanes.values()) {
      if (lane.opened && lane.received && !lane.done) sendPing(lane, true);
    }
  }

  function onOnline() {
    if (ready && ticketRemaining() < 45000 && !renewal && !closed) void currentTicket();
    probeLiveLanes();
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      lastActiveWall = Date.now();
      for (const lane of lanes.values()) clearHeartbeat(lane);
      return;
    }
    if (ready && ticketRemaining() < 45000 && !renewal && !closed) void currentTicket();
    if (Date.now() - lastActiveWall >= 5000) {
      probeLiveLanes();
    } else {
      lastActiveWall = Date.now();
      for (const lane of lanes.values()) scheduleHeartbeat(lane);
    }
  }

  function finish(lane, notify) {
    if (lane.done) return;
    lane.done = true;
    lanes.delete(lane.id);
    clearTimeout(lane.timer);
    clearTimeout(lane.handshake);
    clearTimeout(lane.firstTimer);
    clearTimeout(lane.retryTimer);
    lane.retryTimer = 0;
    clearHeartbeat(lane);
    pendingBytes -= lane.bytes;
    pendingItems -= lane.queue.length - lane.head;
    lane.queue.length = lane.bytes = lane.head = 0;
    const ws = lane.socket;
    lane.socket = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      if (ws.readyState < 2) {
        try { ws.close(); } catch (_e) {}
      }
    }
    if (notify && !closed) {
      const frame = new ArrayBuffer(8);
      new DataView(frame).setUint32(0, 3 * 0x1000000 + lane.id);
      try { port.postMessage(frame, [frame]); } catch (_e) { fail(); }
    }
  }

  function laneFailed(lane, sentClose = false) {
    if (closed || lane.done) return;
    const lastStartupLane = !delivered && lanes.size === 1 && (startupDeadline || lane.initialBytes > 64);
    finish(lane, !lastStartupLane && !sentClose);
    if (lastStartupLane) fail();
  }

  function clearInit() {
    if (initTimer) {
      clearTimeout(initTimer);
      initTimer = 0;
    }
    if (onDomReady && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('DOMContentLoaded', onDomReady);
    }
    onDomReady = null;
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearInit();
    clearTimeout(startupTimer);
    clearTimeout(trafficTimer);
    if (typeof removeEventListener === 'function') removeEventListener('online', onOnline);
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    } else if (typeof removeEventListener === 'function') {
      removeEventListener('visibilitychange', onVisibilityChange);
    }
    for (const lane of lanes.values()) finish(lane, false);
    used.clear();
    try { if (port) port.close(); } catch (_e) {}
    if (ticket && ticketRemaining() > 0) {
      try {
        fetch(origin + '/api/v1/session', {
          method: 'DELETE', keepalive: true, mode: 'same-origin', credentials: 'omit',
          redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + ticket },
        }).catch(() => {});
      } catch (_e) {}
    }
    ticket = grant = '';
  }

  function fail() {
    if (closed || failing) return;
    failing = true;
    try { report('failed'); } catch (_e) {}
    try { if (port) port.postMessage({ t: 'close' }); } catch (_e) {}
    shutdown();
  }

  function parentFailed() {
    until = 0;
    fail();
  }

  async function readWelcome(response) {
    const reader = response.body ? response.body.getReader() : null;
    if (!reader) return null;
    const welcome = new Uint8Array(8);
    let offset = 0, done = false;
    try {
      for (;;) {
        const chunk = await reader.read();
        done = chunk.done;
        if (done) return offset === welcome.length ? welcome.buffer : null;
        if (chunk.value.byteLength > welcome.length - offset) return null;
        welcome.set(chunk.value, offset);
        offset += chunk.value.byteLength;
      }
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function request(path, auth, body, code) {
    const deadline = Math.min(startupDeadline || Infinity, performance.now() + 21500);
    for (let attempt = 0; attempt < 4 && !closed; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      const control = new AbortController();
      let timer;
      const cancel = () => { clearTimeout(timer); control.abort(); };
      lifetime.signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(cancel, Math.min(6500, remaining));
      let retryAfter = 0;
      try {
        const response = await fetch(origin + path, {
          method: 'POST', body, mode: 'same-origin', credentials: 'omit',
          cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + auth, ...(body && { 'Content-Type': 'application/octet-stream' }) },
          signal: control.signal,
        });
        if (response.status === code && !control.signal.aborted) {
          const welcome = body ? await readWelcome(response) : null;
          if (!control.signal.aborted && performance.now() <= deadline) return { response, welcome };
        }
        if (response.body) response.body.cancel().catch(() => {});
        if (!control.signal.aborted) {
          const status = response.status;
          if (status < 500 && status !== 408 && status !== 429) return rejected;
          const after = response.headers.get('Retry-After');
          if (after !== null) {
            const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
            if (delay > 0) {
              retryAfter = delay;
              // Preserve the server's wait across separate renewal batches.
              if (path === '/api/v1/session/renew') renewalNotBefore = performance.now() + delay;
            }
          }
        }
      } catch (_e) {
        if (closed) return null;
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener('abort', cancel);
      }
      if (attempt < 3) {
        const delay = Math.max(retryAfter, 250 * 2 ** attempt) + Math.random() * 120;
        if (closed || delay >= deadline - performance.now()) return null;
        await new Promise(resolve => {
          const timer = setTimeout(done, delay);
          lifetime.signal.addEventListener('abort', done, { once: true });
          if (closed) done();
          function done() {
            clearTimeout(timer);
            lifetime.signal.removeEventListener('abort', done);
            resolve();
          }
        });
      }
    }
    return null;
  }

  function updateTicket(next, ttl) {
    if (!tokenPattern.test(next != null ? next : '') || !Number.isInteger(ttl) || ttl < 1 || ttl > 300) throw Error();
    ticket = next;
    until = performance.now() + 1000 * ttl;
    wallUntil = Date.now() + 1000 * ttl;
  }

  function ticketRemaining() {
    // Sleep can pause one clock. A wall clock adjustment must never extend a ticket.
    return Math.min(until - performance.now(), wallUntil - Date.now());
  }

  async function currentTicket() {
    // All lanes opened together share a renewal, while established lanes continue.
    if (!renewal && performance.now() < renewalNotBefore) return null;
    if (!renewal) renewal = (async () => {
      const result = await request('/api/v1/session/renew', grant, undefined, 204);
      if (closed || !result) return null;
      if (result === rejected) { parentFailed(); return null; }
      try {
        updateTicket(result.response.headers.get('X-Session-Token'), Number(result.response.headers.get('X-Session-TTL')));
        renewalNotBefore = 0;
      } catch (_e) { parentFailed(); return null; }
      return ticket;
    })().finally(() => { renewal = null; });
    return renewal;
  }

  function socketBuffer(socket, fallback = 0) {
    if (!socket) return 0;
    try {
      const amount = socket.bufferedAmount;
      if (Number.isSafeInteger(amount) && amount >= 0) return amount;
    } catch (_e) {}
    // Some WebViews report an invalid value. Keep sampling in those runtimes.
    bufferedUpperBound = Infinity;
    return fallback;
  }

  function setFirstDeadline(lane, delay) {
    clearTimeout(lane.firstTimer);
    lane.firstDeadline = performance.now() + delay;
    lane.firstTimer = setTimeout(() => laneFailed(lane), delay);
  }

  function flush(lane, onCredit = false, bufferedAtWake) {
    const ws = lane.socket;
    if (closed || lane.done || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (lane.timer) {
      // Only bypass a buffer retry. Keep the yield between full send batches.
      if (!onCredit || !lane.stallDelay) return;
      bufferedAtWake = socketBuffer(ws, Infinity);
      if (bufferedAtWake > socketBufferLimit - lane.queue[lane.head].byteLength) return;
      clearTimeout(lane.timer);
      lane.timer = 0;
    }
    if (lane.firstDeadline && performance.now() >= lane.firstDeadline) {
      laneFailed(lane);
      return;
    }
    let progressed = false;
    for (let sends = 0; lane.head < lane.queue.length && sends < 64; sends++) {
      const first = lane.queue[lane.head];
      const buffered = bufferedAtWake !== undefined ? bufferedAtWake : socketBuffer(ws);
      bufferedAtWake = undefined;
      if (buffered > socketBufferLimit - first.byteLength) break;
      let length = first.byteLength, last = lane.head + 1;
      while (last < lane.queue.length && length + lane.queue[last].byteLength <= 32768 &&
             buffered + length + lane.queue[last].byteLength <= socketBufferLimit) {
        length += lane.queue[last++].byteLength;
      }
      let data = first;
      if (last > lane.head + 1) {
        const joined = new Uint8Array(length);
        let offset = 0;
        for (let i = lane.head; i < last; i++) {
          joined.set(new Uint8Array(lane.queue[i]), offset);
          offset += lane.queue[i].byteLength;
        }
        data = joined.buffer;
      }
      ws.send(data);
      bufferedUpperBound += length;
      if (lane.received) scheduleHeartbeat(lane);
      if (lane.firstBusinessEnd && last >= lane.firstBusinessEnd) {
        lane.firstBusinessEnd = 0;
        setFirstDeadline(lane, firstDataMs);
        lane.firstReplyCeiling = lane.firstDeadline + firstUploadExtensionMs;
      }
      progressed = true;
      pendingItems -= last - lane.head;
      pendingBytes -= length;
      lane.bytes -= length;
      while (lane.head < last) lane.queue[lane.head++] = null;
      noteTraffic(length, 0);
    }
    if (lane.head === lane.queue.length) {
      lane.queue.length = lane.head = 0;
      lane.stalled = lane.stallDelay = lane.lastBuffered = undefined;
      return;
    }
    if (lane.head >= 128 && lane.head * 2 >= lane.queue.length) {
      lane.queue.splice(0, lane.head);
      if (lane.firstBusinessEnd) lane.firstBusinessEnd -= lane.head;
      lane.head = 0;
    }
    const buffered = socketBuffer(ws);
    const blocked = buffered > socketBufferLimit - lane.queue[lane.head].byteLength;
    // The native queue can drain without enough room for the next frame.
    const stalled = blocked && !progressed && !(buffered < lane.lastBuffered) ? lane.stalled : undefined;
    lane.lastBuffered = blocked ? buffered : undefined;
    const time = blocked ? performance.now() : 0;
    lane.stalled = blocked ? (stalled !== undefined ? stalled : time) : undefined;
    if (blocked && time - lane.stalled >= 30000) {
      laneFailed(lane);
      return;
    }
    lane.stallDelay = blocked ? Math.min(80, (stalled === undefined ? 5 : lane.stallDelay) * 2) : 0;
    lane.timer = setTimeout(() => {
      lane.timer = 0;
      try { flush(lane); } catch (_e) { laneFailed(lane); }
    }, lane.stallDelay);
  }

  function retryStartupLane(lane, ws, delayMs) {
    const retries = lane.retries || 0;
    if (lane.opened || retries >= 2 || !startupDeadline || startupDeadline - performance.now() <= 2500) return false;
    lane.retries = retries + 1;
    lane.opening = false;
    lane.socket = null;
    clearTimeout(lane.handshake);
    ws.onopen = ws.onmessage = ws.onclose = null;
    if (ws.readyState < 2) {
      try { ws.close(); } catch (_e) {}
    }
    if (delayMs > 0) {
      lane.retryTimer = setTimeout(() => {
        lane.retryTimer = 0;
        if (!closed && !lane.done) void openLane(lane);
      }, delayMs);
    } else if (!closed && !lane.done) {
      void openLane(lane);
    }
    return true;
  }

  async function openLane(lane) {
    if (lane.opening || lane.done || closed) return;
    lane.opening = true;
    try {
      const remainingTicket = ticketRemaining();
      if (remainingTicket > 10000 && remainingTicket < 45000 && !renewal && !closed) {
        void currentTicket();
      }
      const auth = remainingTicket > 10000 ? ticket : await currentTicket();
      if (closed || lane.done) return;
      if (!auth) { laneFailed(lane); return; }
      const upgradeMs = delivered ? 8000 : startupUpgradeMs(lane.retries || 0);
      const remaining = startupDeadline ? startupDeadline - performance.now() : upgradeMs;
      if (remaining <= 0) { fail(); return; }
      const handshakeMs = Math.min(upgradeMs, remaining);
      const handshakeDeadline = performance.now() + handshakeMs;
      const protocol = 'tproxy-lane-v1.' + auth + '.' + lane.id;
      const ws = lane.socket = new WebSocket(WS, protocol);
      // A queued first packet can already be timing a ticket renewal.
      // While CONNECTING only the bounded handshake timer owns this wait.
      clearTimeout(lane.firstTimer);
      lane.firstDeadline = 0;
      ws.binaryType = 'arraybuffer';
      lane.handshake = setTimeout(() => {
        if (!lane.done && lane.socket === ws && !lane.opened && !retryStartupLane(lane, ws, 0)) laneFailed(lane);
      }, handshakeMs);
      ws.onopen = () => {
        if (closed || lane.done || lane.socket !== ws) return;
        if (ws.protocol !== protocol) { fail(); return; }
        if (performance.now() >= handshakeDeadline) { laneFailed(lane); return; }
        clearTimeout(lane.handshake);
        lane.opened = true;
        if (startupDeadline) {
          clearTimeout(startupTimer);
          startupDeadline = 0;
        }
        if (lane.firstBusinessEnd) setFirstDeadline(lane, firstUploadMs);
        try { flush(lane); } catch (_e) { laneFailed(lane); }
      };
      ws.onmessage = event => {
        if (closed || lane.done || lane.socket !== ws) return;
        try {
          const payload = toArrayBuffer(event.data);
          if (!payload) throw Error();
          let ended = false, hasData = false, credit = 0, pongs = 0, frameCount = 0;
          let boundaries;
          eachFrame(payload, (type, id, length, start, end, view) => {
            if (id !== lane.id || ended) throw Error();
            frameCount++;
            if (type === 6 && !length) {
              pongs++;
              return;
            }
            if (port.postFrames && (start || end < payload.byteLength)) {
              if (!boundaries) boundaries = [];
              boundaries.push(end);
            }
            if (type === 3 && !length) ended = true;
            else if (type === 2 && length) hasData = true;
            else if (type === 4 && length === 4) {
              const delta = view.getUint32(start + 8);
              if (!delta) throw Error();
              credit += delta;
            }
            else throw Error();
          });
          if (lane.pongTimer) {
            clearTimeout(lane.pongTimer);
            lane.pongTimer = 0;
          }
          if (pongs) {
            lane.pongCapable = true;
            if (pongs === frameCount) {
              scheduleHeartbeat(lane);
              return;
            }
          }
          if (lane.firstDeadline && performance.now() >= lane.firstDeadline) {
            laneFailed(lane);
            return;
          }
          let forward = payload;
          let forwardBounds = boundaries;
          if (pongs) {
            const keepSlices = [];
            eachFrame(payload, (type, _id, _len, start, end) => {
              if (type !== 6) keepSlices.push([start, end]);
            });
            let total = 0;
            for (let i = 0; i < keepSlices.length; i++) total += keepSlices[i][1] - keepSlices[i][0];
            const joined = new Uint8Array(total);
            const src = new Uint8Array(payload);
            const nextBounds = [];
            let pos = 0;
            for (let i = 0; i < keepSlices.length; i++) {
              const part = src.subarray(keepSlices[i][0], keepSlices[i][1]);
              joined.set(part, pos);
              pos += part.byteLength;
              nextBounds.push(pos);
            }
            forward = joined.buffer;
            forwardBounds = port.postFrames && nextBounds.length > 1 ? nextBounds : undefined;
          }
          noteTraffic(0, forward.byteLength);
          if (forwardBounds) port.postFrames(forward, forwardBounds);
          else port.postMessage(forward, [forward]);
          if (hasData && !lane.received) {
            delivered = lane.received = true;
            clearTimeout(lane.firstTimer);
            lane.firstDeadline = lane.firstBusinessEnd = 0;
            lane.firstReplyCeiling = 0;
          }
          if (ended) laneFailed(lane, true);
          else {
            if (lane.received) scheduleHeartbeat(lane);
            if (credit) {
              if (lane.firstReplyCeiling) extendFirstReply(lane, credit);
              if (lane.timer) {
                try { flush(lane, true); } catch (_e) { laneFailed(lane); }
              }
            }
          }
        } catch (_e) { fail(); }
      };
      ws.onclose = event => {
        if (closed || lane.done || lane.socket !== ws) return;
        if (event && event.code === 4001) { parentFailed(); return; }
        if (event && event.code === 1008) { fail(); return; }
        if (retryStartupLane(lane, ws, (lane.retries || 0) ? 300 : 80)) return;
        laneFailed(lane);
      };
    } catch (_e) {
      laneFailed(lane);
    }
  }

  function extendFirstReply(lane, credit) {
    // Count confirmed upload bytes. Small control exchanges cannot keep a
    // silent startup alive, and sustained uploads still have a hard limit.
    lane.firstReplyCredit = (lane.firstReplyCredit != null ? lane.firstReplyCredit : 0) + credit;
    if (lane.firstReplyCredit < 65536) return;
    lane.firstReplyCredit = 0;
    const time = performance.now();
    const deadline = Math.min(time + firstDataMs, lane.firstReplyCeiling);
    if (deadline > lane.firstDeadline) setFirstDeadline(lane, deadline - time);
  }

  function enqueue(buffer) {
    let buffered = bufferedUpperBound;
    let firstLane, firstBuffered, otherLanes;
    // Only send() can increase bufferedAmount. Between scans, count every
    // accepted send and ignore drains, which keeps this an upper bound.
    if (pendingBytes + buffered + buffer.byteLength > maxQueued) {
      buffered = 0;
      for (const lane of lanes.values()) buffered += socketBuffer(lane.socket);
      if (bufferedUpperBound !== Infinity) bufferedUpperBound = buffered;
    }
    eachFrame(buffer, (type, id, length, start, end, view) => {
      if (closed) return;
      if (!id) throw Error();
      let lane = lanes.get(id);
      if (type === 1 && !length) {
        if (lane || used.has(id) || lanes.size >= 128 || used.size >= 4096) throw Error();
        used.add(id);
        lane = { id, head: 0, bytes: 0, initialBytes: 0, firstDeadline: 0, firstBusinessEnd: 0, queue: [], socket: null };
        lanes.set(id, lane);
      } else if (type === 3 && !length) {
        if (lane) finish(lane, false);
        return;
      } else if (!(type === 2 && length) &&
                 !(type === 4 && length === 4 && view.getUint32(start + 8))) throw Error();
      if (!lane) return; // Late DATA or WINDOW for a lane that has closed.
      const size = end - start;
      const queued = socketBuffer(lane.socket);
      if (pendingBytes + buffered + size > maxQueued || pendingItems >= 16384 ||
          lane.bytes + queued + size > 8388608 ||
          lane.queue.length - lane.head >= 1024) {
        finish(lane, true);
        return;
      }
      pendingBytes += size;
      pendingItems++;
      lane.bytes += size;
      lane.queue.push(start === 0 && end === buffer.byteLength ? buffer : buffer.slice(start, end));
      if (type === 2 && !lane.received && lane.initialBytes <= 64) {
        lane.initialBytes += length;
        // Mark the first frame reaching past the header during its existing parse.
        if (lane.initialBytes > 64) lane.firstBusinessEnd = lane.queue.length;
      }
      if (!firstLane) firstLane = lane;
      if (lane === firstLane) firstBuffered = queued;
      else {
        if (!otherLanes) otherLanes = new Set();
        otherLanes.add(lane);
      }
    });
    // The first lane has had no send or event-loop turn since admission.
    // Later sends, timer wakes and CREDIT read bufferedAmount again.
    if (firstLane) dispatch(firstLane, firstBuffered);
    if (otherLanes) for (const lane of otherLanes) dispatch(lane);
  }

  function dispatch(lane, buffered) {
    if (lane.done || !ready) return;
    if (!lane.opening) void openLane(lane);
    else {
      try { flush(lane, false, buffered); } catch (_e) { laneFailed(lane); }
    }
    // An open WebSocket can still have bytes parked in its local send queue.
    if (!lane.done && (!lane.socket || lane.opened) && lane.firstBusinessEnd && !lane.firstDeadline) {
      setFirstDeadline(lane, firstUploadMs);
    }
  }

  async function create(first) {
    try {
      let welcome;
      const remaining = fast ? Math.floor(fast.ttl - performance.now() / 1000) : NaN;
      if (remaining > 10 && remaining <= 90 && tokenPattern.test(fast.ticket != null ? fast.ticket : '') &&
          tokenPattern.test(fast.grant != null ? fast.grant : '')) {
        updateTicket(fast.ticket, remaining);
        grant = fast.grant;
        welcome = new Uint8Array([17, 0, 0, 0, 0, 0, 0, 0]).buffer;
      } else {
        const result = await request('/api/v1/session', bootstrap, first, 200);
        if (!result || result === rejected || closed) { fail(); return; }
        welcome = result.welcome;
        const { headers } = result.response;
        if (headers.get('X-Carrier-Mode') !== 'websocket-lanes' || !welcome) throw Error();
        const frame = new DataView(welcome);
        if (frame.getUint32(0) !== 0x11000000 || frame.getUint32(4)) throw Error();
        grant = headers.get('X-Session-Renewal');
        if (!tokenPattern.test(grant != null ? grant : '')) throw Error();
        keepalive = headers.get('X-Carrier-Keepalive') === '1';
        updateTicket(headers.get('X-Session-Token'), Number(headers.get('X-Session-TTL')));
      }
      fast = null;
      bootstrap = '';
      ready = true;
      port.postMessage(welcome, [welcome]);
      report('connected');
      for (const lane of lanes.values()) void openLane(lane);
    } catch (_e) { fail(); }
  }

  function start(next, beforeConnect) {
    if (port || closed) return;
    port = next;
    port.onmessage = event => {
      if (closed || failing) return;
      const data = event.data;
      try {
        const binary = toArrayBuffer(data);
        if (binary) {
          if (!started) {
            const hello = new DataView(binary);
            if (hello.byteLength !== 9 || hello.getUint32(0) !== 0x10000000 ||
                hello.getUint32(4) !== 1 || hello.getUint8(8) !== 1) throw Error();
            started = true;
            clearInit();
            void create(binary);
          } else if (ready) enqueue(binary);
          else throw Error();
        } else if (data && data.t === 'close') shutdown();
      } catch (_e) { fail(); }
    };
    try {
      startupDeadline = performance.now() + startMs;
      startupTimer = setTimeout(fail, startMs);
      port.start();
      if (beforeConnect) beforeConnect();
      report('connecting');
    } catch (_e) { fail(); }
  }

  addEventListener('message', event => {
    const { source, data, ports } = event;
    if (port || closed || source !== parent || !data || typeof data !== 'object' ||
        Object.keys(data).length !== 2 || data.t !== 'tproxy-init' || data.v !== 1 ||
        ports.length !== 1) return;
    let supplied;
    try { supplied = new URL(event.origin); } catch (_e) { return; }
    if (supplied.protocol !== 'http:' || supplied.hostname !== '127.0.0.1' ||
        !supplied.port || supplied.origin !== event.origin) return;
    start(ports[0]);
  });
  addEventListener('pagehide', shutdown, { once: true });
  addEventListener('online', onOnline);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  } else if (typeof addEventListener === 'function') {
    addEventListener('visibilitychange', onVisibilityChange);
  }
  const injected = (typeof window !== 'undefined' && window.TelegramWebProxy) ||
    (typeof TelegramWebProxy !== 'undefined' ? TelegramWebProxy : null);
  if (fragment && injected && typeof injected.postMessage === 'function') {
    const adapter = {
      onmessage: null,
      start() {},
      close() { injected.onmessage = null; },
      postMessage(value) {
        injected.postMessage(toArrayBuffer(value) || JSON.stringify(value));
      },
      postFrames(buffer, boundaries) {
        let start = 0;
        for (const end of boundaries) {
          injected.postMessage(buffer.slice(start, end));
          start = end;
        }
      },
    };
    injected.onmessage = event => {
      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_e) { return; }
      }
      if (adapter.onmessage) adapter.onmessage({ data });
    };
    const initGaps = [40, 120, 300, 700, 1300];
    function sendAndroidInit() {
      if (started || closed) return;
      injected.postMessage(JSON.stringify({ t: 'tproxy-android-init', v: 1, nonce: fragment }));
    }
    function scheduleInitRetry(step) {
      if (started || closed || step >= initGaps.length) return;
      initTimer = setTimeout(() => {
        initTimer = 0;
        if (started || closed) return;
        try { sendAndroidInit(); } catch (_e) { fail(); return; }
        scheduleInitRetry(step + 1);
      }, initGaps[step]);
    }
    if (typeof document !== 'undefined' && document.readyState === 'loading' &&
        typeof document.addEventListener === 'function') {
      onDomReady = () => {
        onDomReady = null;
        try { sendAndroidInit(); } catch (_e) {}
      };
      document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    }
    // Wire adapter.onmessage before sending init, and retry idempotently in case
    // Android WebView.getUrl() has not yet committed on microsecond 0.
    try {
      start(adapter, () => {
        sendAndroidInit();
        scheduleInitRetry(0);
      });
    } catch (_e) {
      clearInit();
      adapter.close();
      shutdown();
    }
  }
}

const portalStyles = `
:root {
  color-scheme: dark;
  --ink: #f5f7fb;
  --ink-secondary: rgba(235, 241, 250, 0.62);
  --ink-tertiary: rgba(226, 235, 248, 0.44);
  --sheet-top: rgba(23, 36, 58, 0.86);
  --sheet-bottom: rgba(14, 24, 42, 0.94);
  --sheet-edge: rgba(255, 255, 255, 0.085);
  --hairline: rgba(255, 255, 255, 0.068);
  --well: rgba(6, 13, 25, 0.72);
  --well-edge: rgba(255, 255, 255, 0.095);
  --btn-bg: #0a84ff;
  --btn-hover: #2492ff;
  --btn-active: #0071e3;
  --btn-copied: #2ca857;
  --btn-copied-hover: #33b660;
  --focus: rgba(10, 132, 255, 0.34);
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  background: #0b1629;
  color: var(--ink);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  min-height: 100vh;
  min-height: 100svh;
  margin: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: clamp(20px, 5vw, 48px);
  padding-bottom: clamp(28px, 9vh, 80px);
  background:
    radial-gradient(90% 55% at 50% -10%, rgba(173, 206, 245, 0.085) 0%, rgba(11, 22, 41, 0) 70%),
    linear-gradient(180deg, #0c182c 0%, #091222 100%);
}
main {
  width: 100%;
  max-width: 468px;
  min-width: 0;
  padding: 22px 26px 26px;
  border: 1px solid var(--sheet-edge);
  border-radius: 22px;
  background: linear-gradient(180deg, var(--sheet-top) 0%, var(--sheet-bottom) 100%);
  -webkit-backdrop-filter: blur(24px) saturate(135%);
  backdrop-filter: blur(24px) saturate(135%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.085),
    0 2px 6px rgba(2, 8, 20, 0.34),
    0 24px 64px rgba(2, 8, 20, 0.56);
  animation: sheet-enter 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes sheet-enter {
  from { opacity: 0; transform: translateY(6px) scale(0.992); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
h1, p, form { margin: 0; }
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--hairline);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  color: rgba(245, 247, 251, 0.92);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.brand-mark { width: 22px; height: 22px; flex: none; }
.sheet-body { padding-top: 26px; }
h1 {
  font-size: 23px;
  font-weight: 600;
  line-height: 1.24;
  letter-spacing: -0.02em;
  color: var(--ink);
}
.host {
  margin-top: 5px;
  color: var(--ink-secondary);
  font: 13.5px/1.45 var(--mono);
  letter-spacing: -0.005em;
  overflow-wrap: anywhere;
}
.vault {
  margin-top: 24px;
  display: grid;
  gap: 12px;
}
button, .home-link { color: inherit; font: inherit; }
button {
  cursor: pointer;
  border: 0;
  background: transparent;
  padding: 0;
}
button:disabled { opacity: 0.45; cursor: default; }
.quiet {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 11px;
  border-radius: 999px;
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  text-decoration: none;
  transition: background-color 140ms ease, color 140ms ease;
}
.quiet:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  color: var(--ink);
}
.quiet:active:not(:disabled) { background: rgba(255, 255, 255, 0.12); }
.panel-header .quiet { margin-inline-end: -6px; }
.link-field {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  padding: 8px 8px 8px 15px;
  border: 1px solid var(--well-edge);
  border-radius: 13px;
  background: var(--well);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.28);
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.link-field:focus-within {
  border-color: rgba(10, 132, 255, 0.65);
  box-shadow: 0 0 0 3.5px var(--focus), inset 0 1px 2px rgba(0, 0, 0, 0.28);
}
.link-field .quiet {
  flex: none;
  min-height: 36px;
  padding: 0 13px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.055);
  color: rgba(235, 241, 250, 0.86);
  font-size: 12.5px;
}
.link-field .quiet:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.11);
  color: #fff;
}
.link-value {
  min-width: 0;
  color: #e9eff8;
  font: 13px/1.52 var(--mono);
  overflow-wrap: anywhere;
  word-break: break-all;
  user-select: all;
  -webkit-user-select: all;
}
.link-value[aria-label] {
  color: rgba(218, 228, 244, 0.56);
  font-size: 14px;
  letter-spacing: 0.18em;
  user-select: none;
  -webkit-user-select: none;
}
.primary {
  --current-btn: var(--btn-bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  min-height: 48px;
  padding: 0 18px;
  border: 0;
  border-radius: 13px;
  background: var(--current-btn);
  color: #fff;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.24),
    0 1px 2px rgba(2, 8, 20, 0.28);
  font-size: 15px;
  font-weight: 590;
  letter-spacing: -0.01em;
  white-space: nowrap;
  transition: background-color 140ms ease, transform 90ms ease, box-shadow 140ms ease;
}
.primary:hover:not(:disabled) { --current-btn: var(--btn-hover); }
.primary:active:not(:disabled) {
  --current-btn: var(--btn-active);
  transform: scale(0.988);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.18);
}
.primary[data-copied] { --current-btn: var(--btn-copied); }
.primary[data-copied]:hover:not(:disabled) { --current-btn: var(--btn-copied-hover); }
#copy::before {
  content: "";
  flex: 0 0 auto;
  width: 9px;
  height: 11px;
  margin-left: 3px;
  border: 1.5px solid currentColor;
  border-radius: 2.2px;
  box-shadow: -3px 3px 0 -1px var(--current-btn), -3px 3px 0 0 currentColor;
  transform: translateY(-0.5px);
  transition: box-shadow 140ms ease;
}
#copy[data-copied]::before {
  width: 11px;
  height: 6px;
  margin: 0;
  border: solid currentColor;
  border-width: 0 0 2px 2px;
  border-radius: 0;
  box-shadow: none;
  transform: translateY(-2px) rotate(-45deg);
}
.status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
  margin-top: 15px;
}
.feedback, noscript p {
  color: var(--ink-tertiary);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.feedback[data-result] { color: rgba(168, 212, 255, 0.92); }
.home-link {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  color: var(--ink-secondary);
  font-size: 13px;
  text-decoration: none;
  transition: color 140ms ease;
}
.home-link:hover { color: var(--ink); }
#relogin { color: #6cb4ff; font-weight: 500; }
#relogin:hover { color: #96cbff; }
:focus-visible { outline: 2px solid #0a84ff; outline-offset: 2px; }
.link-field:focus-within { outline: none; }
::selection { background: rgba(10, 132, 255, 0.45); color: #fff; }
@media (max-width: 520px) {
  body { padding: 16px; }
  main { padding: 20px 18px 22px; border-radius: 20px; }
  .sheet-body { padding-top: 22px; }
  .vault { margin-top: 20px; }
  .link-field { padding: 6px 6px 6px 13px; }
  .link-field .quiet { min-height: 38px; padding: 0 12px; }
  .primary { min-height: 50px; }
}
@media (prefers-reduced-motion: reduce) {
  main { animation: none; }
  .quiet, .link-field, .primary, #copy::before, .home-link { transition: none; }
}
@media (forced-colors: active) {
  main, .link-field, .primary, .link-field .quiet { border: 1px solid ButtonText; }
  .quiet, .primary { color: ButtonText; }
  :focus-visible { outline-color: Highlight; }
}
`;

function portalLinkActions() {
  const link = document.getElementById('link');
  const feedback = document.getElementById('feedback');
  const copy = document.getElementById('copy');
  const reveal = document.getElementById('reveal');
  const relogin = document.getElementById('relogin');
  const payload = document.getElementById('link-data');
  const mask = link.textContent;
  const copyLabel = copy.textContent;
  let credential = payload.content.textContent;
  payload.remove();
  // Count transport time against the session and cover sleep on either clock.
  const limit = Number(link.dataset.ttl) * 1000;
  const wallLimit = Date.now() + Math.max(0, limit - performance.now());
  let hideTimer;
  let copyTimer;

  function resetCopy() {
    clearTimeout(copyTimer);
    copy.textContent = copyLabel;
    delete copy.dataset.copied;
  }

  function hide() {
    clearTimeout(hideTimer);
    if (document.activeElement === link && !reveal.disabled) reveal.focus();
    link.textContent = mask;
    link.setAttribute('aria-label', '代理链接已隐藏');
    link.removeAttribute('tabindex');
    reveal.textContent = '查看链接';
  }

  function show(ms) {
    clearTimeout(hideTimer);
    link.textContent = credential;
    link.removeAttribute('aria-label');
    link.tabIndex = 0;
    reveal.textContent = '收起链接';
    hideTimer = setTimeout(hide, ms);
  }

  function discard() {
    hide();
    resetCopy();
    credential = '';
    copy.disabled = reveal.disabled = true;
    feedback.textContent = '';
  }

  function expire() {
    discard();
    feedback.textContent = '登录已过期。';
    relogin.hidden = false;
  }

  function canUse() {
    if (!credential || document.hidden) return false;
    if (performance.now() < limit && Date.now() < wallLimit) return true;
    expire();
    return false;
  }

  reveal.addEventListener('click', () => {
    if (!canUse()) return;
    if (link.textContent === mask) show(15000);
    else hide();
    feedback.textContent = '请妥善保管此链接。';
  });

  copy.addEventListener('click', async () => {
    if (!canUse()) return;
    resetCopy();
    try {
      await navigator.clipboard.writeText(credential);
      if (!canUse()) return;
      copy.textContent = '已复制';
      copy.dataset.copied = '';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(resetCopy, 2200);
      feedback.textContent = '链接已复制';
    } catch (_e) {
      if (!canUse()) return;
      resetCopy();
      show(30000);
      link.focus();
      const selection = window.getSelection();
      if (!selection) {
        feedback.textContent = '请选中链接后手动复制';
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(link);
      selection.removeAllRanges();
      selection.addRange(range);
      feedback.textContent = '链接已选中，请手动复制';
    } finally {
      if (credential) feedback.dataset.result = '';
    }
  });

  if (document.hidden) hide();
  else if (canUse()) copy.disabled = reveal.disabled = false;
  setTimeout(expire, Math.max(0, limit - performance.now()));
  addEventListener('pagehide', discard);
  addEventListener('pageshow', event => {
    if (event.persisted && !credential) expire();
  });
  const onVis = () => {
    if (document.hidden) {
      hide();
      return;
    }
    if (!credential) expire();
    else canUse();
  };
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVis);
  else addEventListener('visibilitychange', onVis);
}

const portalLinkSource = portalLinkActions.toString();

function loginFormActions() {
  const input = document.getElementById('k');
  const toggle = document.getElementById('t');
  if (!input || !toggle) return;
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
    input.focus();
  });
}

const portalLoginSource = loginFormActions.toString();

const tgflareBrand = '<svg class="brand-mark" aria-hidden="true" viewBox="0 0 64 64"><path fill="#ff9947" d="M1 57Q13 40 32 39Q14 47 1 57"/><path fill="#fff" d="M4 25 62 4 23 34Z"/><path fill="#48beff" d="M23 34 62 4 43 54 29 39 51 15Z"/><path fill="#ff9947" d="M23 34 51 15 29 39 20 46Z"/></svg>TGFlare';

function portalResponse(method, host, secret, remainingSeconds = 900) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";
  const link = 'tg://webproxy?server=' + encodeURIComponent(host) + '&amp;secret=' + encodeURIComponent(secret);
  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TGFlare</title>
<style nonce="${nonce}">${portalStyles}</style>
</head>
<body>
<main>
  <header class="panel-header">
    <p class="brand">${tgflareBrand}</p>
    <a class="quiet" href="/">退出登录</a>
  </header>
  <section class="sheet-body" aria-labelledby="proxy-link">
    <h1 id="proxy-link">代理链接</h1>
    <p class="host">${host}</p>
    <div class="vault">
      <div class="link-field">
        <code class="link-value" id="link" aria-label="代理链接已隐藏" data-ttl="${remainingSeconds}">•••• •••• ••••</code>
        <button class="quiet" type="button" id="reveal" aria-controls="link" disabled>查看链接</button>
      </div>
      <button class="primary" type="button" id="copy" disabled>一键复制</button>
    </div>
    <template id="link-data">${link}</template>
    <div class="status-row">
      <p class="feedback" id="feedback" role="status">请妥善保管，复制后发至 Telegram 收藏夹点击启用。</p>
      <a class="home-link" id="relogin" href="/" hidden>重新登录</a>
    </div>
    <noscript><p>请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </section>
</main>
<script nonce="${nonce}">(${portalLinkSource})();</script>
</body>
</html>`;
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=(self)', { form: true });
}

const disguiseFields = ['code', 'key', 'passphrase', 'access', 'pin', 'token'];

const disguiseArchetypes = [
  {
    eyebrow: 'Draft Review',
    title: 'Protected Draft',
    summary: 'This working copy is kept private while edits are underway. Enter the passcode to open it.',
    label: 'Passcode',
    placeholder: 'Enter passcode',
    button: 'Continue',
    footer: 'Unpublished document copy.',
    invalid: 'Passcode not recognized. Please try again.',
    rate: 'Too many attempts. Please wait a moment and try again.',
    busy: 'Document service is temporarily unavailable.',
  },
  {
    eyebrow: 'Staging',
    title: 'Preview Environment',
    summary: 'Access to this pre-release snapshot is restricted to reviewers with a shared access key.',
    label: 'Access key',
    placeholder: 'Enter access key',
    button: 'Open preview',
    footer: 'Non-production preview build.',
    invalid: 'Access key not recognized. Please check and retry.',
    rate: 'Rate limit reached. Please retry shortly.',
    busy: 'Preview environment is temporarily unavailable.',
  },
  {
    eyebrow: 'Archive',
    title: 'Shared Archive',
    summary: 'This static collection contains read-only reference files shared outside the public index.',
    label: 'Archive key',
    placeholder: 'Enter archive key',
    button: 'Unlock',
    footer: 'Read-only static bundle.',
    invalid: 'Incorrect archive key. Try again.',
    rate: 'Too many requests. Please wait before trying again.',
    busy: 'Archive is temporarily unavailable.',
  },
  {
    eyebrow: 'Review Copy',
    title: 'Client Proof',
    summary: 'A private review page prepared for feedback prior to final delivery. Enter your review code below.',
    label: 'Review code',
    placeholder: 'Enter review code',
    button: 'View proof',
    footer: 'Prepared for review.',
    invalid: 'Review code not accepted. Please verify and retry.',
    rate: 'Too many tries. Please pause briefly before retrying.',
    busy: 'Review copy is temporarily unavailable.',
  },
  {
    eyebrow: 'Reference',
    title: 'Internal Reference',
    summary: 'Configuration checklists and plain-text technical notes intended for team circulation only.',
    label: 'Entry code',
    placeholder: 'Enter entry code',
    button: 'Proceed',
    footer: 'Reference edition.',
    invalid: 'Entry code not valid. Please try again.',
    rate: 'Attempt limit reached. Please try again later.',
    busy: 'Reference index is temporarily unavailable.',
  },
  {
    eyebrow: 'Release',
    title: 'Release Gate',
    summary: 'Release notes and verification artifacts for this milestone are gated until sign-off completes.',
    label: 'Gate passphrase',
    placeholder: 'Enter passphrase',
    button: 'Enter',
    footer: 'Milestone verification package.',
    invalid: 'Passphrase did not match. Please try again.',
    rate: 'Too many attempts. Please wait a minute.',
    busy: 'Release package is temporarily unavailable.',
  },
  {
    eyebrow: 'Notebook',
    title: 'Project Notes',
    summary: 'Short architecture drafts and meeting summaries kept off search indexes while active.',
    label: 'Note password',
    placeholder: 'Enter password',
    button: 'Open notes',
    footer: 'Updated periodically.',
    invalid: 'Incorrect password. Please try again.',
    rate: 'Too many attempts. Please slow down and retry.',
    busy: 'Notebook is temporarily unavailable.',
  },
  {
    eyebrow: 'Reading Room',
    title: 'Private Reader',
    summary: 'A focused reading view for long-form technical drafts shared via direct link.',
    label: 'Reader key',
    placeholder: 'Enter reader key',
    button: 'Read',
    footer: 'Direct-link edition.',
    invalid: 'Reader key not recognized. Please try again.',
    rate: 'Too many attempts. Please try again shortly.',
    busy: 'Reader view is temporarily unavailable.',
  },
];

const disguisePalettes = [
  // Clean paper light
  { scheme: 'light', bg: '#f6f7f9', card: '#ffffff', edge: '#e2e6ed', ink: '#18202c', muted: '#5a6577', well: '#f8f9fb', wellEdge: '#cfd6e2', btn: '#1d4ed8', btnHover: '#1e40af', btnInk: '#ffffff', accent: '#1d4ed8', errBg: '#fef2f2', errEdge: '#fecaca', errInk: '#991b1b', font: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif' },
  // Warm ivory editorial
  { scheme: 'light', bg: '#f5f1e8', card: '#fdfbf7', edge: '#e4dccd', ink: '#262118', muted: '#6b6252', well: '#f8f4ec', wellEdge: '#d6ccb8', btn: '#2d261c', btnHover: '#17130e', btnInk: '#fdfbf7', accent: '#8c5a2b', errBg: '#fbf2ef', errEdge: '#e8c4b8', errInk: '#7d2f1a', font: 'Iowan Old Style, "Palatino Linotype", Georgia, serif' },
  // Cool slate light
  { scheme: 'light', bg: '#edf1f5', card: '#f9fbfd', edge: '#d5dde7', ink: '#16202e', muted: '#536275', well: '#ffffff', wellEdge: '#c6d1df', btn: '#0f766e', btnHover: '#115e59', btnInk: '#ffffff', accent: '#0f766e', errBg: '#fdf2f2', errEdge: '#f5c2c7', errInk: '#842029', font: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  // Soft neutral gray
  { scheme: 'light', bg: '#f2f2f0', card: '#ffffff', edge: '#dededb', ink: '#1f1f1d', muted: '#60605a', well: '#f7f7f5', wellEdge: '#d0d0ca', btn: '#262624', btnHover: '#111110', btnInk: '#ffffff', accent: '#4b5563', errBg: '#fdf3f2', errEdge: '#f3c6c0', errInk: '#8a2c22', font: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  // Crisp charcoal dark
  { scheme: 'dark', bg: '#111316', card: '#191c21', edge: '#2a2f38', ink: '#eef1f5', muted: '#959fad', well: '#101216', wellEdge: '#323844', btn: '#e6eaf0', btnHover: '#ffffff', btnInk: '#111316', accent: '#9bb4d8', errBg: 'rgba(239,68,68,0.12)', errEdge: 'rgba(248,113,113,0.34)', errInk: '#fca5a5', font: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif' },
  // Subtle pine dark
  { scheme: 'dark', bg: '#0f1615', card: '#16201e', edge: '#253532', ink: '#eaf1ef', muted: '#8fa5a0', well: '#0d1312', wellEdge: '#2e423e', btn: '#2c8a7b', btnHover: '#359e8d', btnInk: '#f4fbf9', accent: '#5db9a8', errBg: 'rgba(248,113,113,0.11)', errEdge: 'rgba(248,113,113,0.32)', errInk: '#fda4af', font: 'system-ui, -apple-system, "Segoe UI", sans-serif' },
];

function hostHash(host) {
  let h = 2166136261;
  for (let i = 0; i < host.length; i++) {
    h ^= host.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function disguiseFieldName(host = '') {
  const h = hostHash(host);
  return disguiseFields[(h >>> 7) % disguiseFields.length];
}

function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function disguiseResponse(method, host = '', { errorKind = '', status = 200 } = {}) {
  const h = hostHash(host);
  const arch = disguiseArchetypes[h % disguiseArchetypes.length];
  const pal = disguisePalettes[(h >>> 3) % disguisePalettes.length];
  const layout = (h >>> 11) % 3;
  const field = disguiseFieldName(host);
  const labelHost = escapeAttr(host ? host.split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || arch.eyebrow : arch.eyebrow);
  const error = errorKind === 'invalid' ? arch.invalid : errorKind === 'rate' ? arch.rate : errorKind === 'busy' ? arch.busy : '';
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";

  const layoutCss = layout === 0
    ? 'body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:420px;padding:32px;border-radius:14px;border:1px solid var(--edge);background:var(--card);box-shadow:0 10px 30px rgba(0,0,0,.06)}'
    : layout === 1
      ? 'body{padding:clamp(32px,9vh,88px) 24px}main{max-width:520px;margin:0 auto;padding:28px 0;border-top:2px solid var(--accent)}'
      : 'body{padding:0}header.bar{border-bottom:1px solid var(--edge);background:var(--card);padding:14px 24px;font-size:13px;color:var(--muted)}header.bar strong{color:var(--ink);font-weight:600;margin-right:10px}.wrap{max-width:440px;margin:clamp(40px,10vh,96px) auto;padding:0 24px}main{padding:28px;border:1px solid var(--edge);border-radius:10px;background:var(--card)}';

  const css = `:root{color-scheme:${pal.scheme};--bg:${pal.bg};--card:${pal.card};--edge:${pal.edge};--ink:${pal.ink};--muted:${pal.muted};--well:${pal.well};--well-edge:${pal.wellEdge};--btn:${pal.btn};--btn-hover:${pal.btnHover};--btn-ink:${pal.btnInk};--accent:${pal.accent};--err-bg:${pal.errBg};--err-edge:${pal.errEdge};--err-ink:${pal.errInk};font:15px/1.55 ${pal.font};background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}body{min-height:100vh;min-height:100svh;margin:0}h1,p,form{margin:0}${layoutCss}.tag{display:inline-block;margin-bottom:10px;font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--accent)}h1{font-size:24px;font-weight:650;line-height:1.25;letter-spacing:-.02em}.desc{margin-top:8px;color:var(--muted);font-size:14.5px;line-height:1.58}form{margin-top:22px;display:grid;gap:12px}label{font-size:13px;font-weight:550;color:var(--ink);margin-bottom:-4px}.field{display:flex;align-items:center;gap:8px;min-height:46px;padding:4px 6px 4px 12px;border:1px solid var(--well-edge);border-radius:8px;background:var(--well)}.field:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}.field.inv{border-color:var(--err-ink)}input{flex:1 1 auto;min-width:0;min-height:36px;border:0;background:transparent;color:var(--ink);font:inherit;outline:none}.tog{flex:none;border:0;background:transparent;color:var(--muted);font:500 12.5px/1 inherit;padding:8px 10px;border-radius:6px;cursor:pointer}.tog:hover{color:var(--ink)}.err{padding:9px 12px;border:1px solid var(--err-edge);border-radius:8px;background:var(--err-bg);color:var(--err-ink);font-size:13px;line-height:1.45}.go{min-height:46px;padding:0 18px;border:0;border-radius:8px;background:var(--btn);color:var(--btn-ink);font:600 14.5px/1 inherit;cursor:pointer;transition:background-color 140ms ease}.go:hover{background:var(--btn-hover)}footer{margin-top:20px;padding-top:14px;border-top:1px solid var(--edge);font-size:12.5px;color:var(--muted);display:flex;justify-content:space-between;gap:12px}.site-id{overflow-wrap:anywhere}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.field input:focus-visible{outline:none}@media(max-width:480px){main{padding:22px 18px}.wrap{margin:32px auto;padding:0 16px}.go,.field{min-height:48px}}`;

  const inner = `<main>
  ${layout === 2 ? '' : `<p class="tag">${arch.eyebrow}</p>`}
  <h1>${arch.title}</h1>
  <p class="desc">${arch.summary}</p>
  <form action="/" method="post">
    <label for="k">${arch.label}</label>
    <div class="field${errorKind === 'invalid' ? ' inv' : ''}">
      <input id="k" name="${field}" type="password" maxlength="256" required autocomplete="current-password" placeholder="${arch.placeholder}"${error ? ' aria-describedby="m"' : ''}${errorKind === 'invalid' ? ' aria-invalid="true" autofocus' : ''}>
      <button class="tog" type="button" id="t" aria-controls="k" aria-pressed="false" hidden>Show</button>
    </div>
    ${error ? `<p class="err" id="m" role="alert">${error}</p>` : ''}
    <button class="go" type="submit">${arch.button}</button>
  </form>
  <footer><span>${arch.footer}</span><span class="site-id">${labelHost}</span></footer>
</main>`;

  const wrapped = layout === 2
    ? `<header class="bar"><strong>${labelHost}</strong>${arch.eyebrow}</header><div class="wrap">${inner}</div>`
    : inner;

  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${arch.title}</title>
<style nonce="${nonce}">${css}</style>
</head>
<body>
${wrapped}
<script nonce="${nonce}">(${portalLoginSource})();</script>
</body>
</html>`;

  return disguiseHtmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=()', status);
}

const bridgeSource = runBridge.toString();
function bridgeResponse(host, boot, fast) {
  const nonce = b64(random(18));
  const body = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connection</title></head><body><script nonce="' + nonce + '">' +
    '(' + bridgeSource + ')(' + JSON.stringify('https://' + host) + ',' +
    JSON.stringify(fast) + ',' + JSON.stringify(boot) + ');</script></body></html>';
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
