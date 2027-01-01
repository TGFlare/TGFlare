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

function disguiseHtmlResponse(body, csp, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-cache',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
    },
  });
}

function htmlResponse(body, csp, permissionsPolicy, { status = 200, form = false, noIndex = form } = {}) {
  return new Response(body, { status, headers: {
    ...noStore,
    // Navigation form POSTs can send Origin: null under no-referrer.
    'Referrer-Policy': form ? 'same-origin' : noStore['Referrer-Policy'],
    ...(noIndex && { 'X-Robots-Tag': 'noindex, nofollow' }),
    'X-DNS-Prefetch-Control': 'off',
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
const CHAT_RESERVE_SESSION = 4 * MiB;
const CHAT_RESERVE_INSTANCE = 6 * MiB;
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
const FIRST_TCP_WRITE_MS = 5500;
const STANDBY_CHECK_MS = 3000;
const VERIFY_AFTER_MS = 300;
const VERIFIED_CHECK_MS = 600;
const VERIFIED_CHECK_MAX_MS = 1200;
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
  const [proxy, carrierKey, routeTag] = await Promise.all([
    derive('telegram-proxy', 128).then(async bits => {
      const key = new Uint8Array(bits);
      return { key, bridgeKey: await importMAC(key) };
    }),
    derive('carrier-signing', 256).then(importMAC),
    derive('carrier-routes', 96).then(bits => hexString(new Uint8Array(bits))),
  ]);
  const base = '/r/' + routeTag.slice(0, 6);
  const routes = { session: base, renew: base + '/u', ws: base + '/w', proto: 's' + routeTag.slice(6, 11) + '.' };
  return { secret: hexString(proxy.key), proxyKey: proxy.key, bridgeKey: proxy.bridgeKey, carrierKey, routes };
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

function laneBudget(group, isMedia = () => false) {
  let total = 0;
  const canHold = size => {
    const media = isMedia();
    const sessionCap = media ? SESSION_BUFFER_LIMIT - CHAT_RESERVE_SESSION : SESSION_BUFFER_LIMIT;
    const instanceCap = media ? INSTANCE_BUFFER_LIMIT - CHAT_RESERVE_INSTANCE : INSTANCE_BUFFER_LIMIT;
    return size <= LANE_BUFFER_LIMIT - total &&
      size <= sessionCap - group.bytes && size <= instanceCap - queuedBytes;
  };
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
const stripProxyHeaders = new Set([
  'set-cookie', 'alt-svc', 'cf-ray', 'cf-cache-status', 'report-to', 'nel', 'server', 'x-powered-by',
]);
const polymorphicPathPattern = /^\/r\/([0-9a-f]{6})(?:\/([uw]))?$/;

function camouflageTarget(env, host) {
  const raw = env?.CAMOUFLAGE;
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return null;
  let target;
  try { target = new URL(raw); } catch { return null; }
  if (target.username || target.password || target.search || target.hash) return null;
  const targetHost = canonicalHost(target);
  if (!targetHost || targetHost === host ||
      /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/i.test(targetHost)) return null;
  return target;
}

async function serveCamouflage(request, env, host, fallbackStatus = 200) {
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const url = new URL(request.url);
  const target = camouflageTarget(env, host);
  if (target) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const basePath = target.pathname.endsWith('/') ? target.pathname.slice(0, -1) : target.pathname;
      const upstreamUrl = target.origin + basePath + url.pathname;
      const headers = new Headers();
      const accept = request.headers.get('Accept');
      if (accept) headers.set('Accept', accept);
      const acceptLang = request.headers.get('Accept-Language');
      if (acceptLang) headers.set('Accept-Language', acceptLang);
      const response = await fetch(upstreamUrl, {
        method, headers, redirect: 'manual', signal: controller.signal,
      });
      const outHeaders = new Headers();
      for (const [k, v] of response.headers) {
        if (!stripProxyHeaders.has(k.toLowerCase())) outHeaders.set(k, v);
      }
      if (!outHeaders.has('X-Content-Type-Options')) outHeaders.set('X-Content-Type-Options', 'nosniff');
      return new Response(method === 'HEAD' ? null : response.body, {
        status: response.status, headers: outHeaders,
      });
    } catch {
      // Fall through to local static camouflage.
    } finally {
      clearTimeout(timer);
    }
  }
  if (url.pathname === '/robots.txt' && !url.search) {
    return new Response(method === 'HEAD' ? null : 'User-agent: *\nDisallow:\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (url.pathname === '/favicon.ico' && !url.search) {
    return new Response(method === 'HEAD' ? null : faviconSvg(host), {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  return disguiseResponse(method, host, { status: fallbackStatus });
}

async function routePortalPost(request, env, url, host) {
  const { method, headers } = request;
  if (!isSameOrigin(headers, url.origin) ||
      headers.get('Content-Type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded' ||
      !lengthAllowed(headers, ADMIN_BODY_LIMIT)) return unavailable();
  if (!allowLogin(request, host)) return disguiseResponse(method, host, { errorKind: 'rate', status: 429 });
  const body = await readBoundedBody(request, ADMIN_BODY_LIMIT);
  if (!body) return disguiseResponse(method, host, { errorKind: 'invalid', status: 200 });
  const field = disguiseFieldName(host);
  const submitted = new URLSearchParams(new TextDecoder().decode(body)).getAll(field);
  if (submitted.length !== 1) return unavailable();
  const password = portalPassword(env);
  const value = textEncoder.encode(submitted[0]);
  if (!password || !value.length || value.length > 256 ||
      !equalBytes(await passwordDigest(value), await passwordDigest(password))) {
    return disguiseResponse(method, host, { errorKind: 'invalid', status: 200 });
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
    if (method === 'GET' || method === 'HEAD') return serveCamouflage(request, env, host);
    if (method === 'POST') return routePortalPost(request, env, url, host);
    return unavailable();
  }
  if ((path === '/robots.txt' || path === '/favicon.ico') && !url.search && (method === 'GET' || method === 'HEAD')) {
    return serveCamouflage(request, env, host);
  }
  if (path === '/' && url.search && (method === 'GET' || method === 'HEAD')) {
    if (method === 'GET' && /^\?bridge=([A-Za-z0-9_-]{43})$/.test(url.search)) {
      const response = await routeProxyRequest(request, env, url, host, dial, directTCP);
      if (response.status !== 404) return response;
    }
    return serveCamouflage(request, env, host);
  }
  const response = await routeProxyRequest(request, env, url, host, dial, directTCP);
  if (response.status === 404 && (method === 'GET' || method === 'HEAD') && camouflageTarget(env, host) &&
      !path.startsWith('/api/v1/') && !polymorphicPathPattern.test(path)) {
    return serveCamouflage(request, env, host, 404);
  }
  return response;
}

async function routeProxyRequest(request, env, url, host, dial, directTCP) {
  const { method, headers } = request;
  const path = url.pathname;
  const sameOrigin = !headers.has('Origin') || isSameOrigin(headers, url.origin);
  const capability = method === 'GET' && path === '/' && /^\?bridge=([A-Za-z0-9_-]{43})$/.exec(url.search)?.[1];
  const api = !url.search && sameOrigin;
  const poly = api ? polymorphicPathPattern.exec(path) : null;
  const isPoly = Boolean(poly);
  const isSessionPath = path === '/api/v1/session' || (poly && !poly[2]);
  const isRenewPath = path === '/api/v1/session/renew' || (poly && poly[2] === 'u');
  const isWsPath = path === '/api/v1/ws' || (poly && poly[2] === 'w');
  const session = api && isSessionPath && (method === 'POST' || method === 'DELETE' || method === 'HEAD');
  const renewal = api && isRenewPath && method === 'POST';
  const upgrade = api && isWsPath && method === 'GET' &&
    headers.get('Upgrade')?.toLowerCase() === 'websocket' && parseLaneProtocol(headers);
  if (renewal || (session && method === 'POST')) {
    const length = headers.get('Content-Length');
    if (length !== null && length !== String(renewal ? 0 : helloFrame.length)) return unavailable();
    if (session && headers.get('Content-Type')?.trim().toLowerCase() !== 'application/octet-stream') return unavailable();
  }
  const token = (session || renewal) && !headers.has('Cookie') ? bearer(request) : null;
  const purpose = upgrade || method === 'DELETE' || method === 'HEAD' ? SESSION : renewal ? RENEWAL : BOOTSTRAP;
  const claims = decodeLiveToken(purpose, upgrade ? upgrade.token : token);
  if (!((capability && canonicalTokenPattern.test(capability)) || claims)) return unavailable();
  if (bridgeFailBlocked(request, host)) return unavailable();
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
    const ep = [cfg.routes.session, cfg.routes.renew, cfg.routes.ws, cfg.routes.proto];
    return bridgeResponse(host, boot, { ticket, grant, ttl: fastExpiry - now(), ka: 1, pw: 1, kp: 1, ep });
  }
  if (isPoly) {
    const expected = session ? cfg.routes.session : renewal ? cfg.routes.renew : cfg.routes.ws;
    if (path !== expected) {
      recordBridgeFailure(request, host);
      return unavailable();
    }
  }
  if (upgrade && !upgrade.legacy && upgrade.prefix !== cfg.routes.proto) {
    recordBridgeFailure(request, host);
    return unavailable();
  }
  const auth = await authenticateToken(cfg, host, purpose, claims);
  if (!auth || now() >= auth.expires) {
    recordBridgeFailure(request, host);
    return unavailable();
  }
  if (upgrade) return upgradeLane(cfg, host, upgrade, auth, dial, directTCP);
  const deadline = view(auth.id).getUint32(0);
  const key = groupKey(host, auth.id);
  if (method === 'DELETE') {
    if (!revokeSession(key, deadline)) return overloaded();
    return new Response(null, { status: 204, headers: noStore });
  }
  if (isRevoked(key)) return unavailable();
  // A local hint only. A different isolate may already have accepted the
  // upgrade. Do not allocate a group, extend a ticket or expose lane counts.
  if (method === 'HEAD') {
    if (groups.has(key)) return unavailable();
    const idleHeader = isPoly ? 'X-Sync-Idle' : 'X-Carrier-Idle';
    return new Response(null, { status: 204, headers: { ...noStore, [idleHeader]: '1' } });
  }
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
      'X-Carrier-Mode': 'websocket-lanes', 'X-Carrier-Keepalive': '1', 'X-Carrier-Prewarm': '1', 'X-Down-Cursor': '0',
      'X-Session-Token': ticket, 'X-Session-TTL': String(expires - issued), 'X-Session-Renewal': refresh,
    },
  });
}

function parseLaneProtocol(headers) {
  const version = headers.get('Sec-WebSocket-Version');
  if (version !== null && version !== '13') return null;
  const protocol = (headers.get('Sec-WebSocket-Protocol') ?? '').trim();
  const match = /^(tproxy-lane-v1\.|s[0-9a-f]{5}\.)([A-Za-z0-9_-]{43})\.(0|[1-9][0-9]{0,7})$/.exec(protocol);
  if (!match || Number(match[3]) > MAX_SID) return null;
  return { protocol, prefix: match[1], legacy: match[1] === 'tproxy-lane-v1.', token: match[2], sid: Number(match[3]) };
}

function upgradeLane(cfg, host, { protocol, sid }, auth, dial, directTCP) {
  sweepSessions();
  const key = groupKey(host, auth.id);
  const standby = sid === 0;
  let group = groups.get(key);
  if (revokedSessions.has(key) || group?.deleted || (!standby && group?.used.has(sid))) return unavailable();
  const atCapacity = () => (!group && groups.size >= MAX_GROUPS) || (group &&
      ((standby && group.standby >= 4) || (!standby && group.used.size >= 4096) ||
        group.active >= 64 || group.bytes >= SESSION_BUFFER_LIMIT)) ||
      activeLanes >= 128 || (!standby && recordedIds >= 16384) || queuedBytes >= INSTANCE_BUFFER_LIMIT;
  if (atCapacity()) {
    sweepSessions(true);
    group = groups.get(key);
    if (revokedSessions.has(key) || group?.deleted || (!standby && group?.used.has(sid))) return unavailable();
    if (atCapacity()) return overloaded();
  }

  const [client, server] = Object.values(new WebSocketPair());
  const fresh = !group;
  group ??= { expires: view(auth.id).getUint32(0), active: 0, standby: 0, used: new Set(), bytes: 0, deleted: false };
  group.active++;
  activeLanes++;
  let standbyHeld = standby;
  if (standby) {
    group.standby++;
  } else {
    group.used.add(sid);
    recordedIds++;
  }
  const releaseStandby = () => {
    if (!standbyHeld) return;
    standbyHeld = false;
    group.standby--;
  };
  const bind = id => {
    if (id < 1 || id > MAX_SID || group.deleted || group.used.has(id)) return false;
    if (group.used.size >= 4096 || recordedIds >= 16384) {
      sweepSessions(true);
      if (group.deleted || group.used.has(id) || group.used.size >= 4096 || recordedIds >= 16384) return false;
    }
    group.used.add(id);
    recordedIds++;
    releaseStandby();
    return true;
  };
  const release = () => { releaseStandby(); group.active--; activeLanes--; };
  let lane;
  try {
    lane = new Lane(server, sid, cfg.proxyKey, group, dial, { release, directTCP, bind: standby ? bind : undefined });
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
    if (!standby) {
      group.used.delete(sid);
      recordedIds--;
    }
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
    // The primary lost a race and was cancelled before it could be timed.
    // A real response on its sibling is useful for the next media stream,
    // even before the normal history reaches its four-sample threshold.
    if (info.media && primary <= time && !alternate && !second.failures &&
        !first.dial.count(time) && !second.response.confident(time) &&
        time >= second.response.updatedAt && time - second.response.updatedAt < 15000) return [1, 0];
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
          path.cooldownLevel = Math.min(2, path.cooldownLevel + 1);
          path.retryAt = completed + Math.min(30000, 15000 * path.cooldownLevel);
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
        path.cooldownLevel = Math.min(2, path.cooldownLevel + 1);
        path.responseRetryAt = time + Math.min(30000, 15000 * path.cooldownLevel);
      }
    };
    record.limit = () => responseLimit(path.response, this.clock());
    return record;
  }
}

const kwsRouter = new UpstreamRouter();
const mediaColdUntil = new Float64Array(5);

async function dialKWS(info, signal, allowHedge, verified) {
  let backupDelay = 650;
  // Media has no direct TCP race. Let only the first unmeasured download
  // try the other official endpoint early. Concurrent siblings keep the
  // usual delay, with the same global dial limits and per-host cooldown.
  if (info.media === true && !signal.aborted && Number.isInteger(info.dc) && info.dc >= 1 && info.dc <= 5) {
    const time = Date.now();
    const index = info.dc - 1;
    if (time >= mediaColdUntil[index] && kwsRouter.paths[dcIndex(info)].every(path => !path.dial.count(time))) {
      mediaColdUntil[index] = time + 300000;
      backupDelay = 120;
    }
  }
  try {
    return await connectKWS(info, signal, fetch, 2800, backupDelay, kwsRouter, allowHedge, 4200, undefined, verified);
  } catch (error) {
    if (signal.aborted || error?.kind === 'obfuscation') throw error;
    return connectKWS(info, signal, fetch, 1800, 400, undefined, undefined, 2200, zwsHosts(info));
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
  closed = false;

  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader({ mode: 'byob' });
    try { this.writer = socket.writable.getWriter(); }
    catch (error) {
      this.reader.releaseLock();
      throw error;
    }
  }

  read(size, previous, prefix = 0) {
    const length = size + prefix;
    const buffer = previous?.byteLength === length ? previous : new ArrayBuffer(length);
    return this.reader.read(new Uint8Array(buffer, prefix, size));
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

// A successful upgrade alone does not tell us whether Telegram will answer.
// Use a disposable transport, independent of the client's header and request.
// One short intermediate packet, no authentication or further exchange.
async function verifyKWS(dc, candidate, attempt, fetcher) {
  if (parallelBackups >= MAX_PARALLEL_BACKUPS) return false;
  parallelBackups++;
  const { signal } = attempt;
  let socket, detach;
  try {
    const host = kwsHosts({ dc, media: false })[candidate];
    socket = await attemptKWS(host, attempt, fetcher, 750, () => {});
    if (!socket) return false;
    if (signal.aborted) {
      releaseSocket(socket);
      socket = null;
      return false;
    }
    socket.binaryType = 'arraybuffer';
    socket.accept();
    const head = makeHead({ dc, media: false, mode: 0xee });
    const write = await obfuscationCipher(head, EMPTY);
    const read = await obfuscationCipher(head, EMPTY, true);
    const wire = await write(head);
    wire.set(head.subarray(0, 56));
    const request = new Uint8Array(44);
    const fields = view(request);
    fields.setUint32(0, 40, true);
    fields.setBigUint64(12, (BigInt(Date.now()) << 32n) / 1000n & ~3n, true);
    fields.setUint32(20, 20, true);
    fields.setUint32(24, 0xbe7e8ef1, true); // req_pq_multi
    const nonce = random(16);
    request.set(nonce, 28);
    const packet = await write(request);
    if (signal.aborted || socket.readyState !== 1) return false;
    const data = await new Promise(resolve => {
      const cancel = () => resolve(null);
      const receive = event => resolve(binary(event.data));
      detach = () => {
        signal.removeEventListener('abort', cancel);
        socket.removeEventListener('message', receive);
        socket.removeEventListener('close', cancel);
        socket.removeEventListener('error', cancel);
      };
      signal.addEventListener('abort', cancel);
      socket.addEventListener('message', receive);
      socket.addEventListener('close', cancel);
      socket.addEventListener('error', cancel);
      socket.send(wire);
      socket.send(packet);
    });
    if (!(data instanceof Uint8Array) || data.length < 80 || data.length > 1024 || data.length % 4) return false;
    const bytes = await read(data);
    const reply = view(bytes);
    if (signal.aborted || socket.readyState !== 1 || reply.getUint32(0, true) !== bytes.length - 4 ||
        reply.getBigUint64(4) || !(bytes[12] & 1) || reply.getUint32(20, true) !== bytes.length - 24 ||
        reply.getUint32(24, true) !== 0x05162463 || !nonce.every((b, i) => b === bytes[28 + i])) return false;
    // Require a complete resPQ, including the vector of server fingerprints.
    const size = bytes[60];
    const vector = 60 + 4 * Math.ceil((size + 1) / 4);
    return size > 0 && size < 254 && vector + 16 <= bytes.length &&
      reply.getUint32(vector, true) === 0x1cb5c415 &&
      vector + 8 + 8 * reply.getUint32(vector + 4, true) === bytes.length;
  } catch {
    return false;
  } finally {
    detach?.();
    safeClose(socket);
    parallelBackups--;
  }
}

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
  const firstColdHedgeMs = options.firstColdHedgeMs ?? null;
  const coldProbedAt = new Float64Array(telegramTCP.length);
  const nextCheck = new Float64Array(telegramTCP.length);
  const preferences = Array.from({ length: 5 }, () => new RoutePreference());
  return async (info, signal, group) => {
    const { dc, media } = info;
    if (!Number.isInteger(dc) || dc < 1 || dc > telegramTCP.length || typeof media !== 'boolean') {
      throw new LaneFault('obfuscation');
    }
    if (signal.aborted) throw new LaneFault('upstream-cancelled');
    const index = dc - 1;
    if (media) return kwsDial(info, signal);
    const time = Date.now();
    const hint = group?.verifiedKWS;
    if (hint?.dc === dc) group.verifiedKWS = null;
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
    const isFirstCold = firstColdHedgeMs !== null && !route.dial.count(time) &&
      (!coldProbedAt[index] || time - coldProbedAt[index] > 300000);
    if (isFirstCold) coldProbedAt[index] = time;
    const delay = canRace ? Math.min(500, Math.max(120, Math.round(primary.dial.delayEWMA * 1.5 + 30))) :
      available && !preferKWS ? (isFirstCold ? firstColdHedgeMs : coldHedgeMs) : null;
    const verified = hint?.dc === dc && time < hint.until && hint.candidate === kwsCandidate && available;
    if (verified) endpointIndexes[index] = (hint.endpoint + 1) % (1 + telegramTCPAlternates[index].length);
    const methods = [openTCP, (child, allowHedge) => kwsDial(info, child, allowHedge, verified ? kwsCandidate : undefined)];
    // Give a verified path one head start, retaining TCP on failure or a
    // slow upgrade. No route penalty for unrelated sessions.
    if (verified) return selectUpstream(methods.reverse(), signal, 250);
    if (preferKWS) methods.reverse();
    return selectUpstream(methods, signal, delay);

    async function openTCP(child) {
      const started = Date.now();
      const generation = ++generations[index];
      const count = 1 + telegramTCPAlternates[index].length;
      const ep = verified ? (hint.endpoint + 1) % count : endpointIndexes[index];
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
          failStreak[index] = Math.min(2, failStreak[index] + 1);
          responseRetryAt[index] = completed + Math.min(30000, TCP_COOLDOWN_MS * failStreak[index]);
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
        // A slow dial, an unhealthy route or no eligible fallback rules out
        // an early exit from a silent connectivity check.
        const fastCheck = available && !preferKWS && !verified && elapsed >= 0 && elapsed <= 250 &&
          route.dial.successEWMA >= 0.95 && (!route.response.count(completed) ||
            (route.response.successEWMA >= 0.95 && route.response.delayEWMA <= 400));
        const feedback = { report: cool, limit: () => responseLimit(route.response, Date.now()), fastCheck };
        if (fastCheck && options.checkFetch) feedback.verify = async attempt => {
          const now = Date.now();
          const eligible = () => generation === generations[index] &&
            (!kwsRoutes || kwsRoutes.canHedge(info, kwsCandidate));
          if (nextCheck[index] > now || !eligible()) return null;
          nextCheck[index] = now + TCP_COOLDOWN_MS;
          if (await verifyKWS(dc, kwsCandidate, attempt, options.checkFetch)) {
            return () => eligible() ? { dc, candidate: kwsCandidate, endpoint: ep, until: Date.now() + 2000 } : null;
          }
          return null;
        };
        peerFeedback.set(peer, feedback);
        return peer;
      } catch (error) {
        if (child.aborted || error?.kind === 'upstream-dial-limit') throw error;
        const timeout = error?.kind === 'tcp-connect-timeout';
        const completed = Date.now();
        if (generation >= latestDial[index]) {
          latestDial[index] = generation;
          route.dial.record(timeout ? 'timeout' : 'failed', completed - started, completed);
          endpointIndexes[index] = (ep + 1) % count;
          failStreak[index] = Math.min(2, failStreak[index] + 1);
          retryAt[index] = completed + Math.min(30000, TCP_COOLDOWN_MS * failStreak[index]);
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

const dialUpstream = createUpstreamDial(createTCPEngine(connect), dialKWS, {
  tcpRoutes, coldHedgeMs: 400, firstColdHedgeMs: 50, checkFetch: (...args) => fetch(...args),
});

async function attemptKWS(host, attempt, fetcher, timeout, record) {
  const signal = attempt.signal;
  if (signal.aborted) return null;
  try { startDial(); }
  catch { return null; }
  let wake, timer;
  const stopped = new Promise(resolve => { wake = () => { clearTimeout(timer); resolve(null); }; });
  signal.addEventListener('abort', wake, { once: true });
  timer = setTimeout(() => {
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

async function connectKWS(info, signal, fetcher = fetch, timeout = 3000, backupDelay = 900, router, allowHedge, totalMs = Infinity, customHosts, verified) {
  if (!Number.isInteger(info.dc) || info.dc < 1 || info.dc > 5 || typeof info.media !== 'boolean') {
    throw new LaneFault('obfuscation');
  }
  if (signal.aborted) throw new LaneFault('kws-connect');

  const hosts = customHosts ?? kwsHosts(info);
  const order = verified === undefined ? router?.plan(info) ?? [0, 1] : [verified, 1 - verified];
  const primaryDial = router?.path(info, order[0]).dial;
  const effectiveBackupDelay = primaryDial && primaryDial.count(router.clock()) >= 2 && primaryDial.delayEWMA !== null
    ? Math.min(backupDelay, Math.max(350, Math.round(primaryDial.delayEWMA * 2.2 + 100)))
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

// Telegram Desktop checks connectivity with one plain req_pq. Only inspect
// its envelope and constructor, never the nonce or authenticated content.
// req_pq_multi (key creation) is deliberately excluded.
function isConnectionCheck(bytes, mode) {
  // 20-byte envelope, 20-byte body, up to 63 extra words, transport padding.
  const start = mode === 0xef ? 1 : 4;
  if (bytes.length < start + 40 || bytes.length > start + 40 + 63 * 4 + 15 ||
      (start === 1 && (bytes[0] & 127) === 127)) return false;
  const header = view(bytes);
  if (header.getUint32(start) || header.getUint32(start + 4) || (bytes[start + 8] & 3)) return false;
  const length = header.getUint32(start + 16, true);
  const padding = bytes.length - start - 20 - length;
  return length >= 20 && length <= 272 && !(length & 3) && padding >= 0 &&
    padding <= (mode === 0xdd ? 15 : 0) && header.getUint32(start + 20, true) === 0x60469778;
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
  creditWake = null;
  isMedia = false;
  clientDrains = null;
  clientRead = null;
  peerWrite = null;
  cancelWrite = null;
  openTimer = null;
  responseTimer = null;
  checkOnly = false;
  verification = null;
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
    this.budget = laneBudget(group, () => this.isMedia);
    this.release = options.release ?? (() => { group.active--; });
    this.bind = options.bind ?? null;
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
        if (this.sid && id !== this.sid) throw new LaneFault('frame');
        const length = end - start;
        if (type === OPEN && !length && this.phase === 'waiting') {
          if (!this.sid) {
            if (!this.bind?.(id)) throw new LaneFault('frame');
            this.sid = id;
            this.bind = null;
          }
          this.phase = 'header';
        } else if (this.phase === 'waiting') {
          throw new LaneFault('frame');
        } else if (type === DATA && length) {
          if (this.peerEnded) return;
          if (length > this.receiving || this.upItems >= 1024) throw new LaneFault('queue');
          if (this.checkOnly) this.cancelCheck();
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
        } else if (type === PING && length <= 128) {
          const pad = length ? random(1 + (random(1)[0] & 63)) : EMPTY;
          if (this.socket.readyState === 1 && !congested(this.socket, 8 + pad.length)) {
            this.writeNative(this.socket, encodeFrame(PONG, this.sid, pad));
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
    this.isMedia = info.media;
    this.assertLive();
    const downMaterial = await downPromise;
    this.assertLive();
    const head = makeHead(info, downMaterial);
    const dialing = Promise.resolve(this.group.verifiedKWS
      ? this.dial(info, this.controller.signal, this.group)
      : this.dial(info, this.controller.signal));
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
        // Leave room for the frame headers in the private read buffer.
        const headers = 8 * Math.ceil(size / DOWN_FRAME);
        const prefix = peer instanceof TCPPeer && this.budget.canHold(size + headers) ? headers : 0;
        const allocation = size + prefix;
        this.budget.hold(allocation);
        try {
          const { done, value } = await peer.read(size, previous, prefix);
          this.assertLive();
          if (done) {
            this.stop('tcp-close');
            return;
          }
          // Increase capacity only when the reader uses the entire buffer.
          if (size === readSize) {
            if (value.byteLength === size) readSize = Math.min(CRYPT_CHUNK, Math.max(DOWN_FRAME, size * 2));
            else if (value.byteLength < TCP_INITIAL_READ) readSize = TCP_INITIAL_READ;
            else if (size > DOWN_FRAME && value.byteLength < size / 2) readSize = size / 2;
          }
          const length = value.byteLength;
          const queued = prefix ? nativeBufferedAmount(this.socket) : null;
          const overhead = 8 * Math.ceil(length / DOWN_FRAME);
          if (prefix && length && value.byteOffset === prefix && value.buffer.byteLength === allocation &&
              length <= this.sending && (queued ?? 0) + length + overhead <= SOCKET_BUFFER &&
              this.budget.canHold(length + overhead)) {
            this.assertSocket(this.socket);
            const message = this.frameTCPRead(value, overhead);
            this.noteResponse();
            this.sending -= length;
            this.writeNative(this.socket, message, queued ?? null);
            this.firstForwarded = true;
            // Let ready credit and sibling stream continuations run before
            // issuing the next read. No timer or wait for more network data.
            await Promise.resolve();
          } else {
            await this.enqueueDown(value, allocation);
          }
          // The sequential BYOB reader owns the buffer again only after down drains.
          previous = !this.downBusy && !this.down.length && readSize === size && value.byteOffset === prefix ?
            value.buffer : undefined;
        } finally {
          this.budget.release(allocation);
        }
      }
    } catch (error) {
      this.fault(error instanceof LaneFault ? error : new LaneFault('tcp-read'));
    }
  }

  // Right-align the message against the end of the actual read, not the
  // allocation. Moving frames toward lower offsets keeps all unread bytes
  // intact. The last frame (often the only one) is already in position.
  frameTCPRead(value, overhead) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset - overhead, value.length + overhead);
    const header = view(bytes);
    for (let src = overhead, dst = 0; src < bytes.length; src += DOWN_FRAME, dst += DOWN_FRAME + 8) {
      const size = Math.min(DOWN_FRAME, bytes.length - src);
      header.setUint32(dst, DATA * 0x1000000 + this.sid);
      header.setUint32(dst + 4, size);
      if (src > dst + 8) bytes.copyWithin(dst + 8, src, src + size);
    }
    return bytes;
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
      // The browser may not start its second upgrade until the first
      // socket has uploaded. Check spare availability at expiry only.
      if (!this.firstDispatch && this.directTCP && whole && packets === 1 && !this.up.length &&
          this.responseMs === undefined && peerFeedback.get(this.peer)?.fastCheck) {
        this.checkOnly = isConnectionCheck(bytes, assembly.mode);
      }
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
    else if (this.checkOnly) {
      const verify = peerFeedback.get(this.peer)?.verify;
      if (verify) this.scheduleVerification(verify);
      this.responseTimer = setTimeout(() => {
        // A second DATA or a consumed standby removes the fast path. Keep
        // the original deadline, measured from the completed first write.
        if (this.checkOnly && this.group.standby > 0) this.stop('first-response-timeout');
        else {
          const remaining = this.firstSentAt + this.responseMs - Date.now();
          this.responseTimer = setTimeout(() => this.stop('first-response-timeout'), Math.max(0, remaining));
        }
      }, STANDBY_CHECK_MS);
    } else this.responseTimer = setTimeout(() => this.stop('first-response-timeout'), this.responseMs);
  }

  scheduleVerification(verify) {
    // Keep the original deadline running independently. A slow, unavailable
    // or malformed alternate must never take away a working TCP response.
    const eligible = () => this.checkOnly && !this.ended && this.group.standby > 0 &&
      !this.group.deleted && Date.now() < this.expiresAt && this.socket.readyState === 1 &&
      !nativeBufferedAmount(this.socket) && !this.downBusy && !this.upBusy;
    const check = this.verification = { controller: new AbortController(), timer: null, maxTimer: null };
    check.timer = setTimeout(() => {
      if (!eligible()) return;
      let verified, graceDone = false;
      const tryCutover = () => {
        if (!graceDone || !verified || !eligible()) return;
        clearTimeout(check.timer);
        clearTimeout(check.maxTimer);
        check.timer = check.maxTimer = null;
        check.controller.abort();
        const hint = verified();
        if (!hint) return;
        this.group.verifiedKWS = hint;
        this.stop('verified-alternate');
      };
      const remaining = this.firstSentAt + VERIFIED_CHECK_MS - Date.now();
      if (remaining <= 0) return;
      const maxRemaining = this.firstSentAt + VERIFIED_CHECK_MAX_MS - Date.now();
      if (maxRemaining <= 0) return;
      check.timer = setTimeout(() => {
        check.timer = null;
        graceDone = true;
        tryCutover();
      }, remaining);
      check.maxTimer = setTimeout(() => {
        check.maxTimer = null;
        check.controller.abort();
        if (this.verification === check) this.verification = null;
      }, maxRemaining);
      void verify(check.controller).then(result => {
        verified = result;
        if (graceDone) tryCutover();
      }, () => {});
    }, VERIFY_AFTER_MS);
  }

  cancelCheck() {
    this.checkOnly = false;
    if (this.verification) {
      clearTimeout(this.verification.timer);
      clearTimeout(this.verification.maxTimer);
      this.verification.controller.abort();
      this.verification = null;
    }
  }

  finishResponse(outcome) {
    this.cancelCheck();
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

  noteResponse() {
    if (this.firstDispatch && this.responseAt === null) {
      this.responseAt = Date.now();
      if (this.firstSentAt !== null) this.finishResponse('success');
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
      this.noteResponse();
      this.down.add({ data, charge });
      // Only the sequential TCP reader awaits a drain. WebSocket messages
      // arriving while the pump is running simply join its queue.
      if (!this.downBusy) return this.pumpDown();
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

  // While the first write is in flight more media may already be queued.
  // Frame those bytes directly into one socket message. Never wait to fill
  // a batch, and leave a partial window to the normal streaming path.
  sendReadyDown() {
    const queue = this.down;
    const first = queue.items[queue.head].data.length;
    const cap = Math.min(BULK_PACK, this.sending);
    if (first >= cap) return 0;
    const length = queue.prefixBytes(cap);
    if (length <= first) return 0;
    const framed = length + 8 * Math.ceil(length / DOWN_FRAME);
    const queued = nativeBufferedAmount(this.socket) ?? null;
    if ((queued ?? 0) + framed > SOCKET_BUFFER || !this.budget.canHold(2 * framed + 128)) return 0;
    this.assertSocket(this.socket);
    this.budget.hold(framed + 128);
    try {
      const bytes = new Uint8Array(framed);
      const header = view(bytes);
      let pos = 0, remaining = length, space = 0;
      while (remaining) {
        const item = queue.take();
        const data = item.data;
        try {
          for (let start = 0; start < data.length;) {
            if (!space) {
              space = Math.min(remaining, DOWN_FRAME);
              header.setUint32(pos, DATA * 0x1000000 + this.sid);
              header.setUint32(pos + 4, space);
              pos += 8;
            }
            const size = Math.min(space, data.length - start);
            bytes.set(size === data.length ? data : data.subarray(start, start + size), pos);
            pos += size;
            start += size;
            remaining -= size;
            space -= size;
          }
        } finally { this.releaseDown(item); }
      }
      this.sending -= length;
      this.writeNative(this.socket, bytes, queued);
      this.firstForwarded = true;
      return length;
    } finally { this.budget.release(framed + 128); }
  }

  async pumpDown() {
    this.downBusy = true;
    let processedBytes = 0;
    try {
      while (!this.ended && this.down.length) {
        if (this.down.length > 1) {
          const sent = this.sendReadyDown();
          if (sent) {
            processedBytes = 0;
            await Promise.resolve();
            continue;
          }
        }
        const item = this.down.take();
        const bytes = item.data, length = bytes.length;
        try {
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
          this.releaseDown(item);
        }
      }
    } catch (error) {
      this.fault(error);
    } finally {
      this.downBusy = false;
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
    this.cancelCheck();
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
    this.clientDrains?.clear();
    this.clientDrains = null;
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
    if (notify && !parentInvalid && kind !== 'frame' && this.sid && socket.readyState === 1 && !congested(socket, 8)) {
      try { socket.send(encodeFrame(CLOSE, this.sid)); } catch {}
    }
    safeClose(socket, parentInvalid ? SESSION_EXPIRED_CLOSE : kind === 'frame' ? 1008 : kind === 'queue' ? 1013 : 1000);
    safeClose(peer);
  }
}


function runBridge(origin, fast, bootstrap) {
  'use strict';
  const legacyEp = ['/api/v1/session', '/api/v1/session/renew', '/api/v1/ws', 'tproxy-lane-v1.'];
  const validEp = fast && Array.isArray(fast.ep) && fast.ep.length === 4 &&
    fast.ep.every(part => typeof part === 'string' && part.length > 0 && part.length <= 64);
  let customEp = Boolean(validEp);
  let sessionPath = validEp ? fast.ep[0] : legacyEp[0];
  let renewPath = validEp ? fast.ep[1] : legacyEp[1];
  let wsPath = validEp ? fast.ep[2] : legacyEp[2];
  let protoPrefix = validEp ? fast.ep[3] : legacyEp[3];
  let padPing = Boolean(fast && fast.kp === 1);
  let epFallbackUsed = false;
  function wsUrl() {
    return origin.replace(/^https:/, 'wss:') + wsPath;
  }
  function fallbackLegacyEp() {
    if (!customEp || epFallbackUsed) return false;
    epFallbackUsed = true;
    customEp = false;
    padPing = false;
    sessionPath = legacyEp[0];
    renewPath = legacyEp[1];
    wsPath = legacyEp[2];
    protoPrefix = legacyEp[3];
    while (standbyPool.length) discardStandby(standbyPool[0]);
    return true;
  }
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const lanes = new Map(), used = new Set();
  const lifetime = new AbortController();
  const rejected = Symbol();
  const maxQueued = 32 * 1024 * 1024;
  const socketBufferLimit = 2 * 1024 * 1024;
  const startMs = 20000, firstUploadMs = 7500;
  function startupUpgradeMs(retries) {
    return retries === 0 ? 6500 : retries === 1 ? 7500 : 8500;
  }
  // Include TCP fallback + KWS dialing + the maximum learned response window.
  // Worker-side failures still close ordinary silent upstreams after 5 seconds.
  const firstDataMs = 18000;
  const firstUploadExtensionMs = 24000;
  const HEARTBEAT_MS = 45000;
  const HEARTBEAT_JITTER_MS = 14000;
  const PONG_TIMEOUT_MS = 8000;
  const WAKE_TIMEOUT_MS = 8000;
  const TX_ACK_MS = 4500;
  const TX_PROBE_TIMEOUT_MS = 4000;
  const VISIBILITY_PROBE_MS = 8000;
  const HIDDEN_HEARTBEAT_MS = 55000;
  const HIDDEN_JITTER_MS = 16000;
  const STANDBY_POOL_TARGET = 2;
  const STANDBY_MAX_CREATED = 3;
  const STANDBY_IDLE_MS = 10000;
  const ACTIVE_WARM_COOLDOWN_MS = 8000;
  const ACTIVE_WARM_LIMIT = 24;
  const hashMatch = /^#android=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  const fragment = hashMatch ? hashMatch[1] : undefined;
  try { history.replaceState(null, '', location.pathname); } catch (_e) {}
  // The inline invocation contains the bootstrap and short-lived tickets.
  // After argument evaluation they need not remain in a DOM snapshot.
  try {
    if (typeof document !== 'undefined' && document.currentScript) document.currentScript.remove();
  } catch (_e) {}
  let port, started = false, ready = false, delivered = false, closed = false, failing = false, status;
  let startupDeadline = 0, startupTimer, initTimer = 0, onDomReady = null;
  let earlyRetryUsed = false, hintUsed = false, recoveryUsed = false, recoveryTimer = 0;
  let keepalive = Boolean(fast && fast.ka === 1);
  let prewarm = Boolean(fast && fast.pw === 1);
  let standbyCreated = 0, activeStandbyCount = 0, lastActiveWarm = -Infinity;
  const standbyPool = [];
  let switchTimer = 0, switchAt = -Infinity, lastReplacement = -Infinity, lastCascadeAt = -Infinity;
  let lastActiveWall = Date.now();
  let network, networkType;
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

  function heartbeatInterval(hidden) {
    const base = hidden ? HIDDEN_HEARTBEAT_MS : HEARTBEAT_MS;
    const spread = hidden ? HIDDEN_JITTER_MS : HEARTBEAT_JITTER_MS;
    return base + Math.round((Math.random() - 0.5) * spread);
  }

  function makePingFrame(id) {
    let padLen = 0;
    if (padPing && typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      padLen = 1 + Math.floor(Math.random() * 64);
    }
    const ping = new ArrayBuffer(8 + padLen);
    const dv = new DataView(ping);
    dv.setUint32(0, 5 * 0x1000000 + id);
    if (padLen) {
      dv.setUint32(4, padLen);
      crypto.getRandomValues(new Uint8Array(ping, 8, padLen));
    }
    return ping;
  }

  function clearHeartbeat(lane) {
    clearTimeout(lane.hbTimer);
    clearTimeout(lane.pongTimer);
    clearTimeout(lane.txAckTimer);
    clearTimeout(lane.probeRetry);
    clearTimeout(lane.switchCheck);
    lane.probeRetry = lane.switchCheck = 0;
    lane.hbTimer = 0;
    lane.pongTimer = 0;
    lane.txAckTimer = 0;
    lane.pongMisses = 0;
    lane.pongAllowRetry = false;
  }

  function scheduleHeartbeat(lane) {
    if (!keepalive || closed || lane.done || !lane.opened || !lane.received) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    lane.hbScheduledAt = Date.now();
    // A busy download generates both DATA and CREDIT. Keep one wake-up
    // and move the idle deadline, instead of replacing a timer per frame.
    if (lane.hbTimer && lane.hbMode === hidden) {
      lane.hbRefresh = performance.now();
      return;
    }
    clearTimeout(lane.hbTimer);
    const interval = heartbeatInterval(hidden);
    lane.hbMode = hidden;
    lane.hbInterval = interval;
    lane.hbRefresh = undefined;
    const wake = () => {
      if (lane.hbRefresh !== undefined) {
        const elapsed = Math.max(performance.now() - lane.hbRefresh, Date.now() - lane.hbScheduledAt);
        lane.hbRefresh = undefined;
        if (elapsed < lane.hbInterval) {
          lane.hbTimer = setTimeout(wake, Math.ceil(lane.hbInterval - Math.max(0, elapsed)));
          return;
        }
      }
      lane.hbTimer = 0;
      sendPing(lane, false);
    };
    lane.hbTimer = setTimeout(wake, interval);
  }

  function waitForPong(lane, timeout, allowRetry) {
    const deadline = performance.now() + timeout;
    if (lane.pongTimer && lane.pongDeadline <= deadline) {
      if (!allowRetry) lane.pongAllowRetry = false;
      return;
    }
    clearTimeout(lane.pongTimer);
    lane.pongDeadline = deadline;
    lane.pongAllowRetry = Boolean(allowRetry);
    lane.pongTimer = setTimeout(() => {
      lane.pongTimer = 0;
      if (lane.pongAllowRetry && !lane.pongMisses) {
        const ws = lane.socket;
        if (!closed && !lane.done && lane.opened && ws && ws.readyState === WebSocket.OPEN) {
          if (socketBuffer(ws) > 0) {
            lane.pongMisses = 0;
            scheduleHeartbeat(lane);
            return;
          }
          lane.pongMisses = 1;
          try { ws.send(makePingFrame(lane.id)); } catch (_e) { laneFailed(lane); return; }
          waitForPong(lane, PONG_TIMEOUT_MS, false);
          return;
        }
      }
      const wasEstablished = Boolean(lane.received);
      laneFailed(lane);
      if (wasEstablished) cascadeSilentFailure();
    }, timeout);
  }

  function cascadeSilentFailure() {
    if (!keepalive || closed || !lanes.size) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const now = performance.now();
    if (now - switchAt < 4000 || now - lastCascadeAt < 4000) return;
    lastCascadeAt = now;
    const nowWall = Date.now();
    for (const other of lanes.values()) {
      if (other.done || !other.opened || !other.received || other.pongTimer) continue;
      if (!other.lastRxWall || nowWall - other.lastRxWall > 4000) {
        sendPing(other, true, false, TX_PROBE_TIMEOUT_MS);
      }
    }
    if (prewarm && ready && !standbyPool.length && now - switchAt >= STANDBY_IDLE_MS) {
      const auth = standbyTicket();
      if (auth) addStandby(auth, 2);
    }
  }

  function armTxWatchdog(lane) {
    if (!keepalive || closed || lane.done || !lane.opened || !lane.received || lane.txAckTimer || lane.pongTimer) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    lane.txAckTimer = setTimeout(() => {
      lane.txAckTimer = 0;
      const ws = lane.socket;
      if (!keepalive || closed || lane.done || !lane.opened || !ws || ws.readyState !== WebSocket.OPEN || lane.pongTimer) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      // Keep waiting while outbound bytes are still draining inside the browser buffer.
      if (socketBuffer(ws) > 0) {
        armTxWatchdog(lane);
        return;
      }
      sendPing(lane, true, false, TX_PROBE_TIMEOUT_MS);
    }, TX_ACK_MS);
  }

  function sendPing(lane, forceCheck, changedNetwork = false, customTimeout) {
    const ws = lane.socket;
    if (!keepalive || closed || lane.done || !lane.opened || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (!lane.received && !(changedNetwork && prewarm && lane.firstReplyCeiling)) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    const timeout = customTimeout !== undefined ? customTimeout : (forceCheck ? WAKE_TIMEOUT_MS : PONG_TIMEOUT_MS);
    if (lane.pongTimer) {
      if (forceCheck || changedNetwork) waitForPong(lane, timeout, false);
      return;
    }
    if (socketBuffer(ws) > 0) {
      // The final DATA may still be in the browser's native send queue.
      // Recheck once, but never challenge a congested upload.
      if (changedNetwork && prewarm && !lane.probeRetry) {
        lane.probeRetry = setTimeout(() => {
          lane.probeRetry = 0;
          if (!socketBuffer(ws)) sendPing(lane, true, true);
        }, 150);
      }
      scheduleHeartbeat(lane);
      return;
    }
    try { ws.send(makePingFrame(lane.id)); } catch (_e) { laneFailed(lane); return; }
    if (hidden && !forceCheck) {
      // Passive keepalive resets Cloudflare's 100s idle timeout while hidden
      // without risking false kills from OS background timer throttling.
      scheduleHeartbeat(lane);
      return;
    }
    const slept = !forceCheck && Boolean(lane.hbScheduledAt && Date.now() - lane.hbScheduledAt >= (lane.hbInterval || HEARTBEAT_MS) + 15000);
    if (lane.pongCapable || forceCheck || slept) {
      waitForPong(lane, timeout, !forceCheck && !slept);
    } else {
      scheduleHeartbeat(lane);
    }
  }

  function probeLiveLanes(changedNetwork = false) {
    if (!keepalive || closed) return;
    lastActiveWall = Date.now();
    for (const lane of lanes.values()) sendPing(lane, true, changedNetwork);
  }

  function onOnline() {
    if (closed) return;
    if (ready && ticketRemaining() < 45000 && !renewal && !closed) void currentTicket();
    const now = performance.now();
    if (now - switchAt < 350) return;
    switchAt = now;
    // A socket can still say OPEN on a defunct interface. Never hand one
    // of those unused sockets to the next native OPEN.
    while (standbyPool.length) discardStandby(standbyPool[0]);
    if (startupDeadline) for (const lane of lanes.values()) scheduleEarlyRetry(lane, true);
    probeLiveLanes(true);
    // Do not inspect bufferedAmount synchronously after sending PING.
    // Chromium counts that frame itself until the next network turn.
    if (prewarm && !switchTimer && now - lastReplacement >= STANDBY_IDLE_MS && lanes.size) {
      switchTimer = setTimeout(() => {
        switchTimer = 0;
        const auth = standbyTicket();
        const stalled = stalledLaneCount();
        if (closed || !prewarm || !auth || !stalled) return;
        lastReplacement = performance.now();
        const count = Math.min(2, stalled);
        for (let i = 0; i < count; i++) addStandby(auth, 1);
      }, 350);
    }
  }

  function stalledLaneCount() {
    let count = 0;
    for (const lane of lanes.values()) {
      if (lane.pongTimer && lane.socket && !socketBuffer(lane.socket)) count++;
    }
    return count;
  }

  function confirmReplacement(entry) {
    // A fresh authenticated handshake proves the new interface works.
    // Keep the original PONG window if either path is slow or congested.
    const now = performance.now();
    const elapsed = now - entry.startedAt;
    if (elapsed < 0 || elapsed > 750) return;
    for (const lane of lanes.values()) {
      if (!lane.pongTimer || lane.slowReply || !lane.socket || socketBuffer(lane.socket)) continue;
      const grace = Math.max(1600, 500 + 4 * elapsed, lane.switchGrace || 0);
      const pending = lane.pongTimer;
      clearTimeout(lane.switchCheck);
      lane.switchCheck = setTimeout(() => {
        lane.switchCheck = 0;
        const backed = (entry.ws.readyState === WebSocket.OPEN && standbyPool.indexOf(entry) >= 0) ||
          Boolean(entry.switchCutover) ||
          standbyPool.some(s => s.opened && s.ws.readyState === WebSocket.OPEN);
        if (lane.pongTimer === pending && !socketBuffer(lane.socket) && backed) {
          entry.switchCutover = true;
          laneFailed(lane, false, true);
        }
      }, Math.max(400, switchAt + grace - now));
    }
  }

  function onNetworkChange() {
    const type = network.type;
    // Ignore throughput estimates and ambiguous links. Some WebViews switch
    // interfaces without ever going offline.
    if (type !== 'wifi' && type !== 'cellular' && type !== 'ethernet') return;
    const previous = networkType;
    networkType = type;
    if (previous && previous !== type) onOnline();
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      lastActiveWall = Date.now();
      for (const lane of lanes.values()) {
        clearHeartbeat(lane);
        scheduleHeartbeat(lane);
      }
      return;
    }
    if (ready && ticketRemaining() < 45000 && !renewal && !closed) void currentTicket();
    const nowWall = Date.now();
    const hiddenMs = nowWall - lastActiveWall;
    lastActiveWall = nowWall;
    for (const lane of lanes.values()) {
      const silentMs = lane.lastRxWall ? nowWall - lane.lastRxWall : hiddenMs;
      if (silentMs >= VISIBILITY_PROBE_MS) sendPing(lane, true, false);
      else scheduleHeartbeat(lane);
    }
  }

  function discardSocket(ws) {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null;
    if (ws.readyState < 2) {
      try { ws.close(); } catch (_e) {}
    }
  }

  function discardStandby(entry) {
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = 0;
    const index = standbyPool.indexOf(entry);
    if (index >= 0) standbyPool.splice(index, 1);
    discardSocket(entry.ws);
  }

  function standbyTicket() {
    if (ready && ticketRemaining() > 15000) return ticket;
    if (!started && fast && tokenPattern.test(fast.ticket != null ? fast.ticket : '') &&
        Math.floor(fast.ttl - performance.now() / 1000) > 15) {
      return fast.ticket;
    }
    return '';
  }

  function warmStandby() {
    if (!prewarm || closed || delivered || standbyCreated >= STANDBY_MAX_CREATED) return;
    const auth = standbyTicket();
    if (!auth) return;
    while (standbyPool.length < STANDBY_POOL_TARGET && standbyCreated < STANDBY_MAX_CREATED) {
      if (!addStandby(auth, 0)) return;
      standbyCreated++;
    }
  }

  function warmActiveStandby() {
    if (!prewarm || closed || !ready || !delivered || standbyPool.length || lanes.size < 2) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (activeStandbyCount >= ACTIVE_WARM_LIMIT) return;
    const now = performance.now();
    if (now - switchAt < STANDBY_IDLE_MS || now - lastActiveWarm < ACTIVE_WARM_COOLDOWN_MS) return;
    const auth = standbyTicket();
    if (!auth) return;
    lastActiveWarm = now;
    if (addStandby(auth, 2)) activeStandbyCount++;
  }

  function addStandby(auth, mode) {
    const protocol = protoPrefix + auth + '.0';
    let ws;
    try { ws = new WebSocket(wsUrl(), protocol); }
    catch (_e) { if (mode === 0) prewarm = false; return false; }
    ws.binaryType = 'arraybuffer';
    const entry = { ws, protocol, opened: false, switchCutover: false, startedAt: performance.now(), startedWall: Date.now(), idleTimer: 0 };
    entry.idleTimer = setTimeout(() => discardStandby(entry), STANDBY_IDLE_MS);
    ws.onopen = () => {
      if (closed || standbyPool.indexOf(entry) < 0) { discardSocket(ws); return; }
      if (ws.protocol !== protocol) { prewarm = false; discardStandby(entry); return; }
      entry.opened = true;
      if (mode === 1) confirmReplacement(entry);
      // SID 0 is not bound until the first OPEN. A ready spare may win
      // even after a different, still CONNECTING spare was allocated.
      for (const lane of lanes.values()) {
        if (lane.unbound && !lane.opened && lane.firstBusinessEnd && lane.socket.readyState === 0) {
          takeStandby(entry);
          clearUpgrade(lane);
          discardSocket(lane.socket);
          attachUpgrade(lane, ws, protocol, entry.startedAt, true);
          break;
        }
      }
    };
    ws.onclose = event => {
      if (standbyPool.indexOf(entry) < 0) return;
      discardStandby(entry);
      if (event && event.code === 4001) { parentFailed(); return; }
      if (!entry.opened && mode === 0) prewarm = false;
    };
    standbyPool.push(entry);
    return true;
  }

  function takeStandby(entry) {
    standbyPool.splice(standbyPool.indexOf(entry), 1);
    clearTimeout(entry.idleTimer);
    entry.idleTimer = 0;
    return entry;
  }

  function claimStandby() {
    const nowMono = performance.now();
    const nowWall = Date.now();
    for (let i = standbyPool.length - 1; i >= 0; i--) {
      const entry = standbyPool[i];
      if (entry.ws.readyState >= 2 || nowMono - entry.startedAt >= STANDBY_IDLE_MS ||
          nowWall - entry.startedWall >= STANDBY_IDLE_MS) {
        discardStandby(entry);
      }
    }
    let picked = -1;
    for (let i = 0; i < standbyPool.length; i++) {
      if (standbyPool[i].opened && standbyPool[i].ws.readyState === WebSocket.OPEN) {
        picked = i;
        break;
      }
    }
    if (picked < 0) {
      for (let i = 0; i < standbyPool.length; i++) {
        if (standbyPool[i].ws.readyState === 0) {
          picked = i;
          break;
        }
      }
    }
    if (picked < 0) return null;
    return takeStandby(standbyPool[picked]);
  }

  function clearHint(lane) {
    clearTimeout(lane.hintTimer);
    if (lane.hintRequest) {
      lane.hintRequest.abort();
      lane.hintRequest = null;
    }
  }

  function clearUpgrade(lane) {
    clearHint(lane);
    clearTimeout(lane.handshake);
    clearTimeout(lane.earlyTimer);
    lane.earlyTimer = 0;
  }

  function finish(lane, notify) {
    if (lane.done) return;
    lane.done = true;
    lanes.delete(lane.id);
    clearTimeout(lane.timer);
    clearUpgrade(lane);
    clearTimeout(lane.firstTimer);
    clearTimeout(lane.retryTimer);
    lane.retryTimer = 0;
    clearHeartbeat(lane);
    pendingBytes -= lane.bytes;
    pendingItems -= lane.queue.length - lane.head;
    lane.queue.length = lane.bytes = lane.head = 0;
    discardSocket(lane.socket);
    lane.socket = null;
    if (notify && !closed) {
      const frame = new ArrayBuffer(8);
      new DataView(frame).setUint32(0, 3 * 0x1000000 + lane.id);
      try { port.postMessage(frame, [frame]); } catch (_e) { fail(); }
    }
    if (recoveryUsed && !delivered && !lanes.size && !closed) fail();
  }

  function laneFailed(lane, sentClose = false, replacementReady = false) {
    if (closed || lane.done) return;
    const lastStartupLane = !delivered && lanes.size === 1 && (startupDeadline || lane.initialBytes > 64);
    // A timed-out handshake may already have consumed the id on the
    // Worker. Ask for a new id on rejection, never resubmit client DATA.
    const expiredUpgrade = !lane.opened && lane.timedOutUpgrade;
    const remaining = expiredUpgrade
      ? (startupDeadline && startupDeadline - performance.now() > 2500 ? startupDeadline - performance.now() - 500 : 0)
      : (lane.requestAt === undefined ? 0 : lane.requestAt + 5000 - performance.now());
    const recover = lastStartupLane && (sentClose || expiredUpgrade || replacementReady) && !recoveryUsed && remaining > 0;
    finish(lane, !sentClose && (!lastStartupLane || recover));
    if (!lastStartupLane || closed) return;
    // Give the client one chance inside the remaining startup / first-response window.
    if (recover) {
      recoveryUsed = true;
      recoveryTimer = setTimeout(() => { if (!delivered) fail(); }, Math.min(2000, remaining));
    } else fail();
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
    clearTimeout(recoveryTimer);
    clearTimeout(switchTimer);
    clearTimeout(trafficTimer);
    if (typeof removeEventListener === 'function') removeEventListener('online', onOnline);
    if (network) {
      try { network.removeEventListener('change', onNetworkChange); } catch (_e) {}
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    } else if (typeof removeEventListener === 'function') {
      removeEventListener('visibilitychange', onVisibilityChange);
    }
    while (standbyPool.length) discardStandby(standbyPool[0]);
    for (const lane of lanes.values()) finish(lane, false);
    used.clear();
    try { if (port) port.close(); } catch (_e) {}
    if (ticket && ticketRemaining() > 0) {
      try {
        fetch(origin + sessionPath, {
          method: 'DELETE', keepalive: true, mode: 'same-origin', credentials: 'omit',
          redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + ticket },
        }).catch(() => {});
      } catch (_e) {}
    }
    fast = null;
    ticket = grant = bootstrap = '';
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
          if (status >= 400 && status < 500 && status !== 408 && status !== 429) return rejected;
          const after = response.headers.get('Retry-After');
          if (after !== null) {
            const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
            if (delay > 0) {
              retryAfter = delay;
              // Preserve the server's wait across separate renewal batches.
              if (path === renewPath) renewalNotBefore = performance.now() + delay;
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
      let result = await request(renewPath, grant, undefined, 204);
      if (!closed && result === rejected && fallbackLegacyEp()) {
        result = await request(renewPath, grant, undefined, 204);
      }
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
    if (closed || lane.done || !lane.opened || !ws || ws.readyState !== WebSocket.OPEN) return;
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
      let batchHasData = new DataView(first).getUint8(0) === 2;
      while (last < lane.queue.length && length + lane.queue[last].byteLength <= 32768 &&
             buffered + length + lane.queue[last].byteLength <= socketBufferLimit) {
        if (!batchHasData && new DataView(lane.queue[last]).getUint8(0) === 2) batchHasData = true;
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
      if (batchHasData && lane.received) armTxWatchdog(lane);
      if (lane.firstBusinessEnd && last >= lane.firstBusinessEnd) {
        lane.firstBusinessEnd = 0;
        setFirstDeadline(lane, firstDataMs);
        lane.requestAt = lane.firstDeadline - firstDataMs;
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

  // A quick navigation alone cannot distinguish a queued upgrade from a
  // delayed 101. Ask once, only while a second unbound socket is waiting.
  // Never delay the ordinary retry for a missing or inconclusive answer.
  function checkPendingUpgrade(lane, ws, rttMs, retry) {
    if (hintUsed || !(rttMs > 0 && rttMs <= 450) || !standbyPool.length) return;
    const triggerMs = Math.max(360, Math.round(rttMs * 2 + 120));
    const checkTimeoutMs = Math.min(450, Math.max(180, Math.round(rttMs * 2 + 40)));
    const pending = () => !closed && startupDeadline && !earlyRetryUsed && !lane.done &&
      lane.unbound && lane.socket === ws && ws.readyState === 0 && lane.firstBusinessEnd &&
      (typeof document === 'undefined' || !document.hidden) && standbyPool.some(item => item.ws.readyState === 0);
    lane.hintTimer = setTimeout(async () => {
      if (hintUsed || !pending() || !ticket || ticketRemaining() < 10000) return;
      hintUsed = true;
      const controller = lane.hintRequest = new AbortController();
      const start = performance.now();
      const timeout = lane.hintTimer = setTimeout(() => controller.abort(), checkTimeoutMs);
      try {
        const response = await fetch(origin + sessionPath, {
          method: 'HEAD', mode: 'same-origin', credentials: 'omit', redirect: 'error',
          cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal,
          headers: { Authorization: 'Bearer ' + ticket },
        });
        const elapsed = performance.now() - start;
        const idle = response.headers.get('X-Sync-Idle') === '1' || response.headers.get('X-Carrier-Idle') === '1';
        if (controller.signal.aborted || elapsed >= checkTimeoutMs || response.status !== 204 ||
            !idle || !pending()) return;
        const at = lane.upgradeAt + Math.max(560, 300 + 3 * rttMs, 300 + 2 * elapsed);
        lane.hintTimer = setTimeout(() => {
          if (pending()) retry(true);
        }, Math.max(0, at - performance.now()));
      } catch (_e) {
        // Offline, old server or slow request. Keep the original timer.
      } finally {
        clearTimeout(timeout);
        if (lane.hintRequest === controller) lane.hintRequest = null;
      }
    }, Math.max(0, lane.upgradeAt + triggerMs - performance.now()));
  }

  // Chromium can serialize upgrades to one endpoint. A SID 0 socket still
  // in CONNECTING has sent neither OPEN nor DATA, so it is safe to release
  // it to unblock the next standby. Explicit ids keep their full deadline.
  function scheduleEarlyRetry(lane, switched) {
    const ws = lane.socket;
    // If a switch interrupts the second unbound socket, spend only the
    // last regular retry. Never abandon an explicit retry early.
    const switchedAgain = switched && lane.unbound && lane.retries === 1;
    if (!startupDeadline || ((earlyRetryUsed || lane.retries) && !switchedAgain) || lane.opened || !lane.firstBusinessEnd ||
        !ws || ws.readyState !== 0) return;
    let at, rttMs = 0;
    if (switched) {
      clearHint(lane);
      at = performance.now() + (lane.unbound ? 350 : 1000);
    } else {
      if (!lane.unbound || lane.earlyTimer) return;
      try {
        const entry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        if (entry && entry.responseStart > 0) {
          rttMs = entry.requestStart > 0 && entry.responseStart > entry.requestStart ?
            entry.responseStart - entry.requestStart : entry.responseStart;
        }
      } catch (_e) {}
      at = lane.upgradeAt + Math.max(1200, 500 + 4 * rttMs);
    }
    if ((lane.earlyTimer && at >= lane.retryAt) || at >= lane.upgradeAt + startupUpgradeMs(0)) return;
    clearTimeout(lane.earlyTimer);
    lane.retryAt = at;
    const retry = requireSpare => {
      if ((earlyRetryUsed && !switchedAgain) || !startupDeadline || lane.done || ws !== lane.socket || ws.readyState !== 0 ||
          startupDeadline - performance.now() <= 2500) return;
      const spare = !switched && lane.unbound && claimStandby();
      if (requireSpare && !spare) return;
      earlyRetryUsed = true;
      if (spare) {
        lane.retries = 1;
        clearUpgrade(lane);
        discardSocket(ws);
        attachUpgrade(lane, spare.ws, spare.protocol, performance.now(), true);
      } else {
        // Siblings may have claimed all spares, or a switch invalidated
        // them. Release the head of the queue before an explicit retry.
        lane.timedOutUpgrade = true;
        retryStartupLane(lane, 0);
      }
    };
    lane.earlyTimer = setTimeout(() => {
      lane.earlyTimer = 0;
      retry(false);
    }, Math.max(0, at - performance.now()));
    if (!switched) checkPendingUpgrade(lane, ws, rttMs, retry);
  }

  function retryStartupLane(lane, delayMs) {
    const retries = lane.retries || 0;
    if (lane.opened || retries >= 2 || !startupDeadline || startupDeadline - performance.now() <= 2500) return false;
    lane.retries = retries + 1;
    lane.opening = lane.unbound = false;
    clearUpgrade(lane);
    discardSocket(lane.socket);
    lane.socket = null;
    if (delayMs > 0) {
      lane.retryTimer = setTimeout(() => {
        lane.retryTimer = 0;
        void openLane(lane);
      }, delayMs);
    } else void openLane(lane);
    return true;
  }

  async function openLane(lane) {
    if (lane.opening || lane.retryTimer || lane.done || closed) return;
    lane.opening = true;
    try {
      const standby = !lane.retries && claimStandby();
      if (standby) {
        if (standby.opened || performance.now() - standby.startedAt < startupUpgradeMs(0)) {
          attachUpgrade(lane, standby.ws, standby.protocol, standby.startedAt, true);
          warmStandby();
          warmActiveStandby();
          return;
        }
        discardSocket(standby.ws);
      }
      const remainingTicket = ticketRemaining();
      if (remainingTicket > 10000 && remainingTicket < 45000 && !renewal) void currentTicket();
      const auth = remainingTicket > 10000 ? ticket : await currentTicket();
      if (closed || lane.done) return;
      if (!auth) { laneFailed(lane); return; }
      const protocol = protoPrefix + auth + '.' + lane.id;
      attachUpgrade(lane, new WebSocket(wsUrl(), protocol), protocol, performance.now(), false);
      warmActiveStandby();
    } catch (_e) { laneFailed(lane); }
  }

  function attachUpgrade(lane, ws, protocol, startedAt, unbound) {
    lane.socket = ws;
    lane.unbound = unbound;
    lane.upgradeAt = startedAt;
    clearTimeout(lane.firstTimer);
    lane.firstDeadline = 0;
    ws.binaryType = 'arraybuffer';
    const limit = delivered ? 8000 : startupUpgradeMs(lane.retries || 0);
    const alreadyOpen = unbound && ws.readyState === WebSocket.OPEN;
    const deadline = Math.min(startupDeadline || Infinity, alreadyOpen ? Infinity : startedAt + limit);
    ws.onclose = event => {
      if (closed || lane.done || lane.socket !== ws) return;
      if (event && event.code === 4001) { parentFailed(); return; }
      if (event && event.code === 1008) { fail(); return; }
      if (customEp && !delivered && !lane.opened && lane.retries >= 1) fallbackLegacyEp();
      if (unbound && !lane.opened) {
        // Older servers can reject SID 0. Fall back without replaying OPEN.
        prewarm = false;
        while (standbyPool.length) discardStandby(standbyPool[0]);
      }
      if (!retryStartupLane(lane, unbound ? 0 : lane.retries ? 300 : 80)) laneFailed(lane);
    };
    const accept = () => {
      if (closed || lane.done || lane.opened || lane.socket !== ws) return;
      if (ws.protocol !== protocol) { fail(); return; }
      if (performance.now() >= deadline) { laneFailed(lane); return; }
      lane.opened = true;
      lane.unbound = false;
      clearUpgrade(lane);
      ws.onopen = null;
      if (startupDeadline) {
        clearTimeout(startupTimer);
        startupDeadline = 0;
      }
      watchOpenLane(lane, ws);
      if (lane.firstBusinessEnd) setFirstDeadline(lane, firstUploadMs);
      try { flush(lane); } catch (_e) { laneFailed(lane); }
    };
    if (alreadyOpen) { accept(); return; }
    ws.onopen = accept;
    lane.handshake = setTimeout(() => {
      if (!lane.done && lane.socket === ws && !lane.opened) {
        lane.timedOutUpgrade = true;
        if (!retryStartupLane(lane, 0)) laneFailed(lane);
      }
    }, deadline - performance.now());
    if (unbound) scheduleEarlyRetry(lane, false);
  }

  function watchOpenLane(lane, ws) {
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
          if (type === 6 && length <= 128) {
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
        if (lane.txAckTimer) {
          clearTimeout(lane.txAckTimer);
          lane.txAckTimer = 0;
        }
        if (lane.probeRetry || lane.switchCheck) {
          clearTimeout(lane.probeRetry);
          clearTimeout(lane.switchCheck);
          lane.probeRetry = lane.switchCheck = 0;
        }
        lane.pongMisses = 0;
        lane.pongAllowRetry = false;
        lane.lastRxWall = Date.now();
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
        if (hasData && ready && !closed && !renewal &&
            !(typeof document !== 'undefined' && document.hidden) &&
            ticketRemaining() < 45000) {
          void currentTicket();
        }
        if (hasData && !lane.received) {
          delivered = lane.received = true;
          const elapsed = performance.now() - lane.requestAt;
          lane.slowReply = !(elapsed >= 0 && elapsed <= 750);
          if (!lane.slowReply) lane.switchGrace = 500 + 4 * elapsed;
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
        if (lane.initialBytes > 64) {
          lane.firstBusinessEnd = lane.queue.length;
          // Only now can the upgrade, queue or reply deadline take over.
          if (recoveryTimer) {
            clearTimeout(recoveryTimer);
            recoveryTimer = 0;
          }
        }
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
    else if (lane.unbound && !lane.opened) scheduleEarlyRetry(lane, false);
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
        let result = await request(sessionPath, bootstrap, first, 200);
        if (!closed && result === rejected && fallbackLegacyEp()) {
          result = await request(sessionPath, bootstrap, first, 200);
        }
        if (!result || result === rejected || closed) { fail(); return; }
        welcome = result.welcome;
        const { headers } = result.response;
        if (headers.get('X-Carrier-Mode') !== 'websocket-lanes' || !welcome) throw Error();
        const frame = new DataView(welcome);
        if (frame.getUint32(0) !== 0x11000000 || frame.getUint32(4)) throw Error();
        grant = headers.get('X-Session-Renewal');
        if (!tokenPattern.test(grant != null ? grant : '')) throw Error();
        keepalive = headers.get('X-Carrier-Keepalive') === '1';
        prewarm = headers.get('X-Carrier-Prewarm') === '1';
        updateTicket(headers.get('X-Session-Token'), Number(headers.get('X-Session-TTL')));
      }
      fast = null;
      bootstrap = '';
      ready = true;
      port.postMessage(welcome, [welcome]);
      report('connected');
      for (const lane of lanes.values()) void openLane(lane);
      if (prewarm) warmStandby();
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
      warmStandby();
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
  try {
    const connection = typeof navigator !== 'undefined' && navigator.connection;
    if (connection && typeof connection.addEventListener === 'function' && typeof connection.removeEventListener === 'function') {
      connection.addEventListener('change', onNetworkChange);
      network = connection;
      onNetworkChange();
    }
  } catch (_e) { /* Network Information is optional. */ }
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
  } else if (prewarm && typeof window !== 'undefined' && window.parent && window.parent !== window) {
    warmStandby();
  }
}

const portalStyles = `
:root{color-scheme:light;--ink:#091f46;--blue:#055edb;--muted:#475e79;font:16px/1.5 "Segoe UI","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;color:var(--ink);background:#f4faff}
*{box-sizing:border-box}
[hidden]{display:none!important}
body,p,h1{margin:0}
button,#exit{font:inherit;color:inherit;cursor:pointer;border:none;background:none;display:inline-flex;align-items:center;justify-content:center;gap:.55em;min-height:44px;padding:0;text-decoration:none}
button:disabled{opacity:.45;cursor:default;transform:none}
button:focus-visible,#exit:focus-visible,code:focus-visible{outline:3px solid #0065c8;outline-offset:4px}
button:hover:not(:disabled),#exit:hover{color:var(--blue)}
button:active:not(:disabled),#exit:active{transform:translateY(1px)}
.icon{width:1.25em;height:1.25em;stroke:currentColor;stroke-width:1.75;fill:none;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}
header{display:flex;align-items:center;justify-content:space-between;padding:clamp(22px,4.6vh,60px) 5.5vw 0;z-index:1}
.brand{display:flex;align-items:center;gap:8px;font:italic 900 30px/1 "Segoe UI",Arial,sans-serif;letter-spacing:-1.4px}
.brand svg{width:47px}
#exit{font-size:15px;font-weight:500;gap:10px}
.panel{grid-area:1/2;width:min(69%,460px);margin-left:10%;position:relative}
h1{font-size:clamp(36px,3.35vw,56px);letter-spacing:-.018em;font-weight:700;line-height:1.28}
h1::after{content:"";display:inline-block;vertical-align:.035em;background:linear-gradient(120deg,#ffb03d,#ff5d13);width:.18em;height:.18em;border-radius:50%;margin-left:.14em}
.host{margin:14px 0 37px;font:500 clamp(17px,1.37vw,23px)/1.45 "Segoe UI",sans-serif;letter-spacing:.015em;display:flex;align-items:center;gap:10px;overflow-wrap:anywhere;color:var(--muted)}
.host svg{width:1.04em}
.field{display:flex;align-items:center;gap:10px;border:1px solid #c8daef;background:linear-gradient(110deg,#eef6ff99,#f5faff66);padding:7px 18px;border-radius:16px;min-height:64px;box-shadow:0 2px 5px #2b77c908 inset,0 1px white}
.field>.icon{color:#55718d}
code{flex:1;min-width:0;letter-spacing:.115em;font:600 17px/1.45 "Segoe UI",sans-serif;color:#486685;user-select:none;-webkit-user-select:none}
#reveal{font-size:15px;color:#095abf;font-weight:600;flex:none}
#reveal:hover:not(:disabled){color:#003b9b}
.field.open{flex-wrap:wrap}
.open>.icon{order:-1}
.open code{order:2;flex-basis:100%;font:14px/1.6 Consolas,monospace;letter-spacing:0;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;color:var(--ink);padding-bottom:6px}
.open #reveal{margin-left:auto}
.open .slash{display:block}
.slash,.done,.copied .pages{display:none}
.copied .done{display:inline}
.primary{display:flex;width:100%;margin:16px 0 22px;border-radius:16px;min-height:64px;background:linear-gradient(109deg,#006df0,#024ee9 84%);color:white;font-size:19px;font-weight:600;letter-spacing:.025em;box-shadow:0 1px 2px #93d6ff inset,0 -2px 3px #0031b755 inset,0 9px 22px -8px #086cff70;border:1px solid #015ee2;transition:box-shadow .18s,transform .18s;position:relative}
.primary:hover:not(:disabled){color:white;box-shadow:0 2px 3px #98daff inset,0 -2px 3px #0031b755 inset,0 10px 25px -7px #086cff99}
.primary:active:not(:disabled){transform:scale(.99)}
.helper{font-size:15px;color:var(--muted);display:flex;gap:.55em;align-items:flex-start;line-height:1.65;text-wrap:balance}
.helper svg{margin-top:.19em;color:#507096}
#notice{font-size:14px;font-weight:600;color:#004bab}
#notice:not(:empty){margin-top:12px}
#notice:empty{position:absolute}
.relogin{display:inline-flex;align-items:center;margin-top:10px;color:var(--blue);font-size:14px;font-weight:600;text-decoration:none}
.relogin:hover{text-decoration:underline}
.tracer{opacity:0;stroke-dasharray:80 920;stroke-dashoffset:80}
.flying .tracer{animation:trace .73s ease-out}
.flying .aircraft{animation:lift .75s cubic-bezier(.3,.01,.22,1)}
@keyframes trace{10%,80%{opacity:1}to{stroke-dashoffset:-1000;opacity:0}}
@keyframes lift{36%{transform:translate(14px,-10px)}}
body{min-height:100vh;min-height:100svh;display:grid;grid-template-rows:auto 1fr;isolation:isolate;position:relative;
 background:radial-gradient(ellipse 58% 64% at 79% 47%,white 12%,#ffffffc4 46%,transparent 84%),
 radial-gradient(ellipse 58% 45% at 12% 35%,#b5daff,transparent 87%),
 linear-gradient(169deg,#f2fbff 2%,#d6ebff 40%,#fbfdff 68%,#daeaff)}
main{display:grid;align-items:center;justify-content:center;overflow:clip;grid-template-columns:min(56%,963px) min(44%,757px);padding:30px 0 clamp(102px,23svh,345px)}
.scene{grid-area:1/1;display:contents;pointer-events:none}
.jet{grid-area:1/1;width:min(100%,91svh);height:0;justify-self:center;position:relative}
.art{width:100%;transform:translateY(-50%);overflow:visible}
.alps{position:absolute;bottom:0;left:0;width:100%;height:min(39svh,35vw);z-index:-1;pointer-events:none;overflow:visible}
@media(min-width:761px) and (min-aspect-ratio:19/10){
 .jet{width:min(95%,95svh);left:6%}
}
@media(min-width:761px) and (max-height:640px){
 header{padding-top:12px}
 main{padding:14px 0 65px}
 .alps{height:21svh}
 h1{font-size:34px}.host{margin:8px 0 16px}
 .field,.primary{min-height:54px}.primary{margin:10px 0 12px}
}
@media(max-width:1100px){main{grid-template-columns:51% 49%}.panel{width:82%;margin-left:6%}.field{padding-inline:13px}.helper{font-size:14px}}
@media(max-width:760px) and (min-height:501px),(max-aspect-ratio:9/10),(max-width:539px){
body{background:radial-gradient(ellipse 90% 32% at 34% 22%,#c0e1ff,transparent),linear-gradient(145deg,#eff9ff,#dfedff 26%,#fff 57%,#f5faff)}
header{padding:15px max(6vw,20px) 0}
.brand{font-size:23px;gap:7px}.brand svg{width:36px}#exit{font-size:14px}
main{display:flex;flex-direction:column;justify-content:center;padding:0 0 6svh}
.panel{width:min(87%,440px);margin:0}
.scene{display:block;position:relative;width:100%;height:clamp(176px,38svh,440px);margin-bottom:1rem;isolation:isolate;mask-image:linear-gradient(black 75%,transparent 100%)}
.alps{height:56%;bottom:-2%;width:100%}
.jet{width:min(104vw,42svh,575px);position:absolute;top:40%;left:50%;transform:translateX(-50%)}
h1{font-size:34px}
.host{margin:8px 0 23px;font-size:17px}
.primary,.field{min-height:58px;border-radius:14px}
.primary{margin:14px 0 18px;font-size:18px}
code{letter-spacing:.085em}
.helper{font-size:14px}
}
@media(max-width:375px){.field{gap:7px;padding-inline:12px}code{font-size:15px;letter-spacing:.045em}#reveal{font-size:14px}}
@media(max-height:690px) and (max-width:760px) and (min-height:501px),(max-height:500px) and (max-width:539px){
header{padding-top:8px}.scene{height:29svh;margin-bottom:5px}.jet{width:38svh;top:43%}main{padding-bottom:19px}h1{font-size:29px}.primary,.field{min-height:52px}.host{margin:5px 0 16px}.primary{margin:10px 0 14px}
}
@media(max-height:500px) and (min-width:540px) and (max-width:760px){
 header{padding:3px 5vw 0}.brand{font-size:21px;gap:7px}.brand svg{width:31px}#exit{font-size:14px}
 main{grid-template-columns:46% 54%;padding:0 0 30px}
 .alps{height:18svh}
 .panel{width:92%;margin-left:0}
 h1{font-size:25px}.host{margin:3px 0 10px;font-size:16px}
 .field{padding:2px 10px;min-height:46px;gap:7px}
 code{font-size:14px;letter-spacing:.05em}
 #reveal{font-size:14px;gap:5px}
 .primary{min-height:46px;font-size:16px;margin:9px 0}
 .helper{line-height:1.45}
}
.helper span{word-break:keep-all;overflow-wrap:anywhere}
@media(max-width:350px),(min-width:540px) and (max-width:640px) and (max-height:500px){
 .helper span{max-width:14em;text-wrap:wrap}
}
@media(min-width:761px) and (min-aspect-ratio:9/10){
 .panel::before{content:"";position:absolute;inset:-10% -15%;pointer-events:none;z-index:-1;opacity:0;background:radial-gradient(ellipse closest-side at 50% 80%,white 63%,transparent 100%) 0 100% / 100% 100%;transition:opacity .2s}
 .panel:has(.open)::before{opacity:.92}
}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media(forced-colors:active){button,#exit,.field{border:1px solid ButtonText}}
`;

const brandMarkSvg = `<svg viewBox="0 0 72 60" aria-hidden="true"><defs><linearGradient id="markUpper" x1=".3" y1=".1" x2=".54" y2=".98"><stop stop-color="#76e4ff"/><stop offset=".75" stop-color="#179efa"/><stop offset="1" stop-color="#0065df"/></linearGradient><linearGradient id="markLower" x1=".33" y1=".22" x2=".77" y2=".88"><stop stop-color="#31bfff"/><stop offset=".54" stop-color="#007aff"/><stop offset="1" stop-color="#0842bf"/></linearGradient></defs><path fill="url(#markUpper)" d="M4 23 66 3Q71 1.5 69 7L26 34 4 27Q-1 25 4 23"/><path fill="#0557c3" d="M26 34 4 27 24 30 66 4Z"/><path fill="#08328f" d="M20 50 28 31 42 40Z"/><path fill="#ff8120" d="M25 32 67 3 31 39 20 50Z"/><path fill="#fff" d="M27 36 67 3 34 41Z"/><path fill="url(#markLower)" d="M29 38 66 3Q71 1.5 69 7L49 54Q47.5 58 44 54Z"/><path fill="#0052ce" opacity=".48" d="M66 9 49 54Q47.5 58 44 54L40 50Z"/></svg>`;

const portalArtSvg = `<div class="scene" aria-hidden="true">
<svg class="alps" viewBox="0 0 1600 400" preserveAspectRatio="none" aria-hidden="true">
<defs>
<linearGradient id="snow" x2="0" y2="1"><stop stop-color="#7daee2"/><stop offset=".6" stop-color="#c6e3ff"/><stop offset="1" stop-color="white"/></linearGradient>
<linearGradient id="fog" x2="0" y2="1"><stop stop-color="#f5fbff" stop-opacity="0"/><stop offset=".9" stop-color="#f8fcff"/></linearGradient>
<radialGradient id="sunlight"><stop stop-color="#fff4da"/><stop offset=".46" stop-color="#ffe2bc" stop-opacity=".48"/><stop offset="1" stop-color="#fff5eb" stop-opacity="0"/></radialGradient>
<radialGradient id="mist"><stop stop-color="#fffaf1"/><stop offset="1" stop-color="#f7fbff" stop-opacity="0"/></radialGradient>
<linearGradient id="foothill" x2="1" y2=".18"><stop stop-color="#5282bc"/><stop offset=".68" stop-color="#b1ceec"/><stop offset="1" stop-color="#f4f9ff"/></linearGradient>
</defs>
<ellipse cx="721" cy="292" rx="660" ry="281" fill="url(#sunlight)"/>
<g id="summits"></g>
</svg>
<div class="jet"><svg class="art" viewBox="0 0 800 700">
<defs>
<linearGradient id="far" x1=".26" y1="0" x2=".72" y2=".86"><stop stop-color="#80c3ff"/><stop offset=".28" stop-color="#fff"/><stop offset=".41" stop-color="#f8fdff"/><stop offset=".6" stop-color="#cae8ff"/><stop offset=".8" stop-color="#90c9ff"/><stop offset="1" stop-color="#f1fdff"/></linearGradient>
<linearGradient id="side" x1="0" y1=".45" x2="1" y2=".3"><stop stop-color="#9fdfff"/><stop offset=".08" stop-color="#318fff"/><stop offset=".36" stop-color="#002eae"/><stop offset=".5" stop-color="#0072ff"/><stop offset=".85" stop-color="#8ddbff"/><stop offset="1" stop-color="#84bfff"/></linearGradient>
<linearGradient id="near" x1=".27" y1=".27" x2=".82" y2=".81"><stop stop-color="#ecffff"/><stop offset=".18" stop-color="#7fe1ff"/><stop offset=".34" stop-color="#2dabff"/><stop offset=".65" stop-color="#0077ff"/><stop offset=".82" stop-color="#0251e3"/><stop offset=".97" stop-color="#072cb9"/></linearGradient>
<linearGradient id="nose" x1="0" x2=".85" y2="1"><stop stop-color="white"/><stop offset=".37" stop-color="#86f5ff"/><stop offset=".72" stop-color="#87beff" stop-opacity=".06"/><stop offset="1" stop-color="#1085ff" stop-opacity=".42"/></linearGradient>
<linearGradient id="gleam" x1=".31" y1=".36" x2=".77" y2=".84"><stop stop-color="#fff" stop-opacity="0"/><stop offset=".59" stop-color="#c8ffff" stop-opacity=".09"/><stop offset=".605" stop-color="#90f4ff" stop-opacity=".52"/><stop offset=".665" stop-color="#b2ecff" stop-opacity=".12"/><stop offset=".92" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="keel" x1=".27" y1=".86" x2=".81" y2=".14"><stop stop-color="#ff6200"/><stop offset=".12" stop-color="#ff9722"/><stop offset=".22" stop-color="#ffdb80"/><stop offset=".42" stop-color="#ff7e03"/><stop offset=".66" stop-color="#ff4606"/><stop offset=".92" stop-color="#ffc353"/><stop offset="1" stop-color="white"/></linearGradient>
<linearGradient id="wake" gradientUnits="userSpaceOnUse" x1="99" x2="320"><stop stop-color="#a3dbff" stop-opacity="0"/><stop offset=".47" stop-color="#56b5ff" stop-opacity=".39"/><stop offset=".87" stop-color="#168dff" stop-opacity=".73"/><stop offset="1" stop-color="#55c6ff" stop-opacity=".22"/></linearGradient>
<linearGradient id="ember" gradientUnits="userSpaceOnUse" x1="44" x2="310"><stop stop-color="#ffe6c1" stop-opacity="0"/><stop offset=".48" stop-color="#ffb758" stop-opacity=".65"/><stop offset="1" stop-color="#ff821a"/></linearGradient>
<filter id="blur"><feGaussianBlur stdDeviation="5"/></filter>
<path id="star" d="M0-23Q1-2 23 0 1 1 0 23-1 1-23 0-1-1 0-23" fill="#fff"/>
</defs>
<g class="aircraft">
<path d="M44 539Q176 499 324 407Q186 513 44 539" fill="url(#ember)"/>
<path d="M114 551Q221 505 327 429Q224 511 114 551" fill="white" opacity=".78"/>
<path d="M99 590Q211 534 319 446Q225 539 99 590" fill="url(#wake)"/>
<path d="M85 294 726 107 320 395 89 307Q81 303 85 294" fill="url(#side)"/>
<path d="M86 295Q86 292 99 288L716 105Q732 100 722 114L321 383Z" fill="url(#far)" stroke="#f8ffff" stroke-width="2.3" stroke-linejoin="round"/>
<path d="M88 296 725 104 313 347Z" fill="white" opacity=".57"/>
<path d="M96 294 315 379 253 335Z" fill="#e4f9ff"/>
<path d="M198 338 319 385 709 114 321 380Z" fill="#6fc1ff"/>
<path d="M118 303 557 159 182 323" stroke="white" fill="none" opacity=".8"/>
<path d="M318 381 723 105 289 518Q278 527 280 514Z" fill="#0338a8"/>
<path d="M320 387 719 109 308 497 281 518Z" fill="url(#keel)"/>
<path d="M354 418 285 518 464 426 719 109Z" fill="#001e7a"/>
<path d="M319 385 720 108 353 421 283 517Z" fill="url(#keel)"/>
<path d="M282 517 350 418 702 121 323 390Z" fill="#ffa043" opacity=".58"/>
<path d="M281 517 318 386 636 163 325 389Z" fill="#ffdb91"/>
<path d="M285 516 353 417 387 455Z" fill="url(#side)"/>
<path d="M284 519 351 420 695 128 359 428Z" fill="#ff7821"/>
<path d="M318 384 714 112" stroke="#fff4d1" stroke-width="2"/>
<path d="M348 426 727 107 533 589Q528 600 516 590L347 436Z" fill="url(#side)"/>
<path d="M348 424 719 108 Q732 97 727 109L528 579Q525 587 517 580Z" fill="url(#near)" stroke="#95dcff" stroke-width="1.8" stroke-linejoin="round"/>
<path d="M351 423 726 105 521 582Z" fill="url(#gleam)"/>
<path d="M350 424 725 104 442 511Z" fill="url(#nose)"/>
<path d="M725 105 473 536 524 582Z" fill="#0741ca" opacity=".14"/>
<path d="M347 424 725 105 361 425 522 582Z" fill="#c7f8ff"/>
<path d="M358 416 725 105 586 224Z" fill="white"/>
<path d="M416 486 518 581Q525 587 528 579L716 134" fill="none" stroke="#65aaff" stroke-width="1.6"/>
<path d="M503 545 516 557 605 365" fill="none" stroke="#a3dcff" opacity=".7"/>
<g fill="#ecfeff" transform="translate(465 507) rotate(43)"><path d="M0 0h22l-4 8h-22ZM25 0h9l-4 8h-9ZM37 0h5l-4 8h-5Z"/></g>
<path d="M516 562 710 143" fill="none" stroke="#fff" opacity=".28"/>
<g opacity=".96"><use href="#star" transform="translate(318 384) rotate(-15) scale(1.3)"/><use href="#star" transform="translate(625 350) rotate(22) scale(.55 1.25)"/><use href="#star" transform="translate(412 193) rotate(-14) scale(1.9 .65)"/></g>
<path d="M282 517 349 421 722 107" pathLength="1000" class="tracer" fill="none" stroke="#fff8ac" stroke-width="12" filter="url(#blur)"/>
</g>
</svg></div></div>`;

function portalLinkActions() {
  const summits = document.getElementById('summits');
  if (summits) {
    let seed = 72941;
    const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const xy = p => Math.round(p[0]) + ' ' + Math.round(p[1]);
    const points = p => 'M' + p.map(xy).join('L') + 'Z';
    let svg = '';
    const edge = (a, b, jitter, depth) => {
      if (depth === 0) return [a];
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + (rand() - 0.5) * jitter];
      return edge(a, mid, jitter * 0.56, depth - 1).concat(edge(mid, b, jitter * 0.56, depth - 1));
    };
    const ridge = (line, base, colors, rough, size) => {
      let path = [];
      const faces = colors.map(() => []);
      for (let i = 1; i < line.length; i++) path = path.concat(edge(line[i - 1], line[i], rough, 4));
      path.push(line[line.length - 1]);
      svg += '<path fill="' + base + '" d="' + points(path.concat([[line[line.length - 1][0], 420], [line[0][0], 420]])) + '"/>';
      for (let i = 0; i < path.length - 2; i += 2) {
        const x = path[i][0], y = path[i][1], u = path[i + 2][0], v = path[i + 2][1];
        const rise = v > y, h = size * (0.27 + rand() * 0.81), w = h * (0.28 + rand() * 0.83);
        const c = rise ? 0 : 2;
        const seam = [x + w * 0.46 + rand() * 14, y + h * 0.51];
        faces[c + Number(rand() > 0.55)].push(points([path[i], path[i + 1], path[i + 2], [u + w * 0.4, v + h * 0.37], [x + w, y + h], seam, [x + w * 0.14, y + h * 0.23]]));
        if (rand() < 0.78) faces[rise ? 1 : 3].push(points([path[i], path[i + 1], seam, [x + w * 0.29, y + h * 0.34]]));
      }
      for (let i = 0; i < faces.length; i++) svg += '<path fill="' + colors[i] + '" opacity=".84" d="' + faces[i].join('') + '"/>';
    };
    const sides = fn => {
      fn(0);
      svg += '<g transform="translate(1600 0) scale(-1 1)">';
      fn(1);
      svg += '</g>';
    };
    const haze = y => {
      svg += '<rect y="' + y + '" width="1600" height="' + (420 - y) + '" fill="url(#fog)"/>';
    };
    const pines = (line, height) => {
      let d = points(line.concat([[line[line.length - 1][0], 420], [-20, 420]]));
      for (let i = 1; i < line.length; i++) {
        const x = line[i - 1][0], y = line[i - 1][1], u = line[i][0], v = line[i][1];
        for (let a = x; a < u; a += 2.5 + rand() * 3.5) {
          const b = y + (v - y) * (a - x) / (u - x), h = height * (0.23 + rand() ** 2) * (1 - a / 850);
          const w = Math.max(h * 0.115, 1.8);
          d += points([[a - w, b + 4], [a - w * 0.5, b - h * 0.32], [a - w * 0.72, b - h * 0.29], [a - w * 0.3, b - h * 0.52], [a - w * 0.51, b - h * 0.49], [a, b - h], [a + w * 0.52, b - h * 0.48], [a + w * 0.29, b - h * 0.55], [a + w * 0.76, b - h * 0.27], [a + w * 0.54, b - h * 0.32], [a + w, b + 4]]);
        }
      }
      svg += '<path fill="url(#foothill)" d="' + d + '"/>';
    };
    ridge([[-40,207],[210,204],[321,197],[366,163],[398,188],[486,152],[584,223],[645,191],[663,204],[720,169],[749,203],[796,226],[861,177],[888,188],[913,176],[977,215],[1028,164],[1114,212],[1258,165],[1640,242]], '#dee6f0', ['#ffdfba','#fff9ef','#bccfe7','#d8e5f4'], 26, 95);
    haze(196);
    sides(right => {
      ridge(right
        ? [[-42,137],[27,98],[66,123],[131,60],[176,109],[199,105],[265,188],[315,164],[339,183],[367,180],[409,226],[459,209],[528,264],[589,230],[705,309],[895,376]]
        : [[-40,70],[25,121],[77,78],[103,92],[159,32],[216,105],[241,101],[307,191],[344,164],[402,208],[441,183],[509,259],[542,236],[658,313],[782,354],[930,417]],
      'url(#snow)', ['#ffd8ab','#fffdf7','#568cc8','#a8ccef'], 29, 155);
    });
    haze(150);
    sides(right => {
      ridge(right
        ? [[-30,143],[55,189],[79,175],[142,249],[184,235],[213,273],[254,242],[328,286],[353,280],[481,346],[561,335],[789,410]]
        : [[-10,153],[54,208],[100,188],[177,267],[215,242],[294,284],[349,265],[444,327],[505,313],[612,375],[787,410]],
      '#8cb6df', ['#c5dffa','#f2f9ff','#487fc0','#729fce'], 20, 122);
    });
    haze(262);
    svg += '<ellipse cx="791" cy="344" rx="485" ry="185" fill="url(#mist)"/>';
    sides(right => {
      pines([[-18, right ? 257 : 281], [89, 317], [175, 333], [250, 321], [354, 356], [475, 373], [561, 370], [770, 415]], 24);
    });
    haze(353);
    sides(right => {
      pines([[-20, right ? 323 : 353], [124, 371], [182, 369], [240, 381], [331, 390], [493, 414]], 54);
    });
    summits.innerHTML = svg;
  }

  const link = document.getElementById('link');
  const notice = document.getElementById('notice');
  const copy = document.getElementById('copy');
  const reveal = document.getElementById('reveal');
  const relogin = document.getElementById('relogin');
  const payload = document.getElementById('link-data');
  const mask = link.textContent;
  const copyLabel = copy.lastElementChild.textContent;
  let credential = payload.content.textContent;
  payload.remove();
  // Count transport time against the session and cover sleep on either clock.
  const limit = Number(link.dataset.ttl) * 1000;
  const wallLimit = Date.now() + Math.max(0, limit - performance.now());
  let copyTimer;
  let epoch = 0;

  function setLabel(el, text) {
    if (el && el.lastElementChild) el.lastElementChild.textContent = text;
  }

  function restore() {
    clearTimeout(copyTimer);
    copy.classList.remove('copied');
    setLabel(copy, copyLabel);
    if (document.body && document.body.classList) document.body.classList.remove('flying');
  }

  function expand(open) {
    const parent = link.parentElement;
    if (parent && parent.classList) parent.classList.toggle('open', open);
    reveal.setAttribute('aria-expanded', open ? 'true' : 'false');
    setLabel(reveal, open ? '收起链接' : '查看链接');
    if (open) {
      link.textContent = credential;
      link.removeAttribute('aria-label');
      link.tabIndex = 0;
    } else {
      if (document.activeElement === link && !reveal.disabled) reveal.focus();
      link.textContent = mask;
      link.setAttribute('aria-label', '代理链接已隐藏');
      link.removeAttribute('tabindex');
    }
  }

  function hide() {
    epoch++;
    expand(false);
    if (credential) notice.textContent = '';
    restore();
  }

  function discard() {
    hide();
    credential = '';
    copy.disabled = reveal.disabled = true;
    notice.textContent = '';
  }

  function expire() {
    discard();
    notice.textContent = '登录已过期。';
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
    epoch++;
    notice.textContent = '';
    expand(reveal.getAttribute('aria-expanded') !== 'true');
  });

  copy.addEventListener('click', async () => {
    if (!canUse()) return;
    const action = ++epoch;
    restore();
    notice.textContent = '';
    try {
      await navigator.clipboard.writeText(credential);
      if (!canUse() || epoch !== action) return;
      expand(false);
      copy.classList.add('copied');
      setLabel(copy, '已复制');
      if (document.body && document.body.classList) document.body.classList.add('flying');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(restore, 2200);
    } catch (_e) {
      if (!canUse() || epoch !== action) return;
      expand(true);
      link.focus();
      const selection = window.getSelection ? window.getSelection() : null;
      if (!selection) {
        notice.textContent = '请选中上方链接后手动复制。';
        return;
      }
      if (typeof selection.selectAllChildren === 'function') {
        selection.selectAllChildren(link);
      } else {
        const range = document.createRange();
        range.selectNodeContents(link);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      notice.textContent = selection.toString() === credential ? '链接已选中，请手动复制。' : '请选中上方链接后手动复制。';
    }
  });

  if (document.hidden) hide();
  else if (canUse()) copy.disabled = reveal.disabled = false;
  setTimeout(expire, Math.max(0, limit - performance.now()));
  const onKey = event => { if (event.key === 'Escape') hide(); };
  if (typeof document.addEventListener === 'function') document.addEventListener('keydown', onKey);
  else addEventListener('keydown', onKey);
  addEventListener('pagehide', discard);
  addEventListener('beforeprint', hide);
  addEventListener('pageshow', event => {
    if (event.persisted && !credential) expire();
  });
  const onVis = () => {
    if (document.hidden) {
      hide();
      return;
    }
    if (!credential) expire();
    else if (canUse()) copy.disabled = reveal.disabled = false;
  };
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVis);
  else addEventListener('visibilitychange', onVis);
}

const portalLinkSource = portalLinkActions.toString();

function loginFormActions(inputId, toggleId) {
  const input = document.getElementById(inputId);
  const toggle = document.getElementById(toggleId);
  if (!input || !toggle) return;
  toggle.hidden = false;
  function display(show) {
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-pressed', show ? 'true' : 'false');
  }
  toggle.addEventListener('click', () => {
    display(input.type === 'password');
    input.focus();
  });
  function mask() {
    if (input.type !== 'password') display(false);
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) mask(); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') mask(); });
  }
  if (typeof addEventListener === 'function') {
    addEventListener('beforeprint', mask);
    addEventListener('pagehide', () => { mask(); input.value = ''; });
  }
}

const portalLoginSource = loginFormActions.toString();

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
<header>
  <div class="brand">${brandMarkSvg}TGFlare</div>
  <a id="exit" href="/">退出登录<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m6-13 5 5-5 5m4-5H9"/></svg></a>
</header>
<main>
${portalArtSvg}
<section class="panel" aria-labelledby="heading">
  <h1 id="heading">代理链接</h1>
  <p class="host"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.6"/><ellipse cx="12" cy="12" rx="4.5" ry="9.6"/><path d="M2.5 12h19"/></svg>${host}</p>
  <div id="vault">
    <div class="field">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2"/></svg>
      <code id="link" aria-label="代理链接已隐藏" data-ttl="${remainingSeconds}">•••• •••• ••••</code>
      <button id="reveal" type="button" aria-controls="link" aria-expanded="false" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="m4 4 16 16"/></svg><span>查看链接</span></button>
    </div>
    <p id="notice" role="status"></p>
    <a id="relogin" class="relogin" href="/" hidden>重新登录</a>
    <button aria-live="polite" id="copy" type="button" class="primary" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><g class="pages"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M5 16a2.4 2.4 0 0 1-2-2.4V5.4A2.4 2.4 0 0 1 5.4 3h8.2A2.4 2.4 0 0 1 16 5"/></g><path class="done" d="m4 12 5 5L20 6"/></svg><span>一键复制</span></button>
    <p class="helper"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5Q5 3 7 3H17Q19 3 19 5V21L12 16 5 21Z"/></svg><span>粘贴到&nbsp;Telegram&nbsp;收藏夹，<wbr>点击链接启用。</span></p>
    <noscript><p class="helper">请启用 JavaScript 以查看或复制代理链接。</p></noscript>
  </div>
  <template id="link-data">${link}</template>
</section>
</main>
<script nonce="${nonce}">(${portalLinkSource})();</script>
</body>
</html>`;
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=(self)', { form: true });
}

const disguiseFields = ['ref', 'q', 'idx', 'item', 'doc', 'lookup'];

const disguiseArchetypes = [
  {
    eyebrow: 'Index',
    title: 'Field Notes',
    summary: 'Short technical memos, format notes, and reading summaries kept in plain text.',
    entries: [['Oct 2026', 'Layout grid checks and spacing defaults'], ['Sep 2026', 'Typography fallback notes for CJK text'], ['Aug 2026', 'Archive naming rules and checksums']],
    label: 'Reference ID',
    placeholder: 'Enter reference ID',
    button: 'Lookup',
    footer: 'Static notes index.',
    invalid: 'No matching entry was found for that reference.',
    rate: 'Too many lookups. Please pause briefly and try again.',
    busy: 'Index is temporarily unavailable.',
  },
  {
    eyebrow: 'Directory',
    title: 'Reference Archive',
    summary: 'Read-only static bundle of release checklists and engineering memos.',
    entries: [['v2.4', 'Checklist for quarterly static exports'], ['v2.3', 'Image compression settings and ratios'], ['v2.1', 'Changelog formatting guidelines']],
    label: 'Section code',
    placeholder: 'Enter section code',
    button: 'Open',
    footer: 'Read-only snapshot.',
    invalid: 'Section code not listed in this snapshot.',
    rate: 'Please wait a moment before trying again.',
    busy: 'Archive is temporarily unavailable.',
  },
  {
    eyebrow: 'Journal',
    title: 'Build Ledger',
    summary: 'Recorded milestone dates, verification counts, and artifact notes.',
    entries: [['#142', 'Verified static export reproducibility'], ['#139', 'Trimmed CSS tokens and font stacks'], ['#131', 'Updated manifest verification notes']],
    label: 'Record locator',
    placeholder: 'Enter locator',
    button: 'Find',
    footer: 'Plain-text ledger.',
    invalid: 'No record matched that locator.',
    rate: 'Lookup limit reached. Retry shortly.',
    busy: 'Ledger is temporarily unavailable.',
  },
  {
    eyebrow: 'Notebook',
    title: 'Working Log',
    summary: 'Collected sketches, reading links, and short summaries arranged by cycle.',
    entries: [['Q4', 'Color contrast checks across light and dark modes'], ['Q3', 'Simplified navigation structure for mobile'], ['Q2', 'Notes on print stylesheets']],
    label: 'Entry lookup',
    placeholder: 'Enter entry ID',
    button: 'View',
    footer: 'Updated periodically.',
    invalid: 'That entry was not found in the current list.',
    rate: 'Too many requests. Please wait a minute.',
    busy: 'Notebook is temporarily unavailable.',
  },
  {
    eyebrow: 'Handbook',
    title: 'Style Guide',
    summary: 'Internal copy standards, spacing tokens, and component review criteria.',
    entries: [['01', 'Tone and punctuation conventions'], ['02', 'Minimum hit targets and focus styles'], ['03', 'Table density and wrapping rules']],
    label: 'Document ID',
    placeholder: 'Enter document ID',
    button: 'Search',
    footer: 'Working handbook.',
    invalid: 'No document matched that identifier.',
    rate: 'Please slow down and retry shortly.',
    busy: 'Handbook is temporarily unavailable.',
  },
  {
    eyebrow: 'Catalog',
    title: 'Reading Room',
    summary: 'Curated technical articles and benchmark write-ups organized for offline reading.',
    entries: [['S08', 'Static site caching headers overview'], ['S05', 'Responsive typography scales'], ['S02', 'Browser rendering pipeline notes']],
    label: 'Catalog code',
    placeholder: 'Enter catalog code',
    button: 'Fetch',
    footer: 'Local reading list.',
    invalid: 'No catalog item matches that code.',
    rate: 'Too many queries. Please try again later.',
    busy: 'Catalog is temporarily unavailable.',
  },
];

const disguisePalettes = [
  { scheme: 'light', bg: '#f6f7f9', card: '#ffffff', edge: '#e2e6ed', ink: '#18202c', muted: '#5a6577', well: '#f8f9fb', wellEdge: '#cfd6e2', btn: '#1d4ed8', btnHover: '#1e40af', btnInk: '#ffffff', accent: '#1d4ed8', errBg: '#f3f4f6', errEdge: '#d1d5db', errInk: '#374151', font: '-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif' },
  { scheme: 'light', bg: '#f5f1e8', card: '#fdfbf7', edge: '#e4dccd', ink: '#262118', muted: '#6b6252', well: '#f8f4ec', wellEdge: '#d6ccb8', btn: '#2d261c', btnHover: '#17130e', btnInk: '#fdfbf7', accent: '#8c5a2b', errBg: '#f3ede1', errEdge: '#d8ceb9', errInk: '#4d4131', font: 'Georgia,"Times New Roman",serif' },
  { scheme: 'light', bg: '#edf1f5', card: '#f9fbfd', edge: '#d5dde7', ink: '#16202e', muted: '#536275', well: '#ffffff', wellEdge: '#c6d1df', btn: '#0f766e', btnHover: '#115e59', btnInk: '#ffffff', accent: '#0f766e', errBg: '#eef2f6', errEdge: '#cbd5e1', errInk: '#334155', font: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif' },
  { scheme: 'dark', bg: '#111316', card: '#191c21', edge: '#2a2f38', ink: '#eef1f5', muted: '#959fad', well: '#101216', wellEdge: '#323844', btn: '#e6eaf0', btnHover: '#ffffff', btnInk: '#111316', accent: '#9bb4d8', errBg: '#1f242c', errEdge: '#384152', errInk: '#cbd5e1', font: '-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif' },
  { scheme: 'dark', bg: '#0f1615', card: '#16201e', edge: '#253532', ink: '#eaf1ef', muted: '#8fa5a0', well: '#0d1312', wellEdge: '#2e423e', btn: '#2c8a7b', btnHover: '#359e8d', btnInk: '#f4fbf9', accent: '#5db9a8', errBg: '#1b2826', errEdge: '#334a46', errInk: '#cbd5e1', font: 'system-ui,-apple-system,"Segoe UI",sans-serif' },
  { scheme: 'light', bg: '#f4f2ef', card: '#fcfbfa', edge: '#e1dbd2', ink: '#25221d', muted: '#676158', well: '#f8f6f3', wellEdge: '#d2cbc0', btn: '#7c2d12', btnHover: '#63220c', btnInk: '#fffaf5', accent: '#9a3412', errBg: '#f3eee8', errEdge: '#d9cfc2', errInk: '#4a3d33', font: 'system-ui,-apple-system,"Segoe UI",sans-serif' },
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

function faviconSvg(host = '') {
  const h = hostHash(host);
  const pal = disguisePalettes[(h >>> 4) % disguisePalettes.length];
  const ch = (host.replace(/[^a-zA-Z0-9]/g, '')[0] || 'N').toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${pal.accent}"/><text x="16" y="21" text-anchor="middle" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#fff">${ch}</text></svg>`;
}

function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const disguiseInputIds = ['ref', 'idx', 'item', 'doc', 'code', 'key', 'entry', 'find'];
const disguiseToggleIds = ['vis', 'show', 'eye', 'tgl', 'rev', 'sw', 'peek', 'mask'];
const disguiseErrIds = ['msg', 'note', 'info', 'hint', 'stat', 'res'];

function disguiseResponse(method, host = '', { errorKind = '', status = 200 } = {}) {
  const h = hostHash(host);
  const ph = hostHash(host + ':css');
  const p = String.fromCharCode(97 + (ph % 26)) + ((ph >>> 5) % 9 + 1) + '-';
  const arch = disguiseArchetypes[h % disguiseArchetypes.length];
  const pal = disguisePalettes[(h >>> 4) % disguisePalettes.length];
  const layout = (h >>> 11) % 4;
  const field = disguiseFieldName(host);
  const inputId = disguiseInputIds[(h >>> 13) % disguiseInputIds.length];
  const toggleId = disguiseToggleIds[(h >>> 16) % disguiseToggleIds.length];
  const errId = disguiseErrIds[(h >>> 19) % disguiseErrIds.length];
  const labelHost = escapeAttr(host ? host.split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || arch.eyebrow : arch.eyebrow);
  const error = errorKind === 'invalid' ? arch.invalid : errorKind === 'rate' ? arch.rate : errorKind === 'busy' ? arch.busy : '';
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'";

  const layoutCss = layout === 0
    ? `body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:480px;padding:30px;border-radius:12px;border:1px solid var(--${p}e);background:var(--${p}c);box-shadow:0 8px 24px rgba(0,0,0,.05)}`
    : layout === 1
      ? `body{padding:clamp(32px,8vh,76px) 24px}main{max-width:540px;margin:0 auto;padding:26px 0;border-top:2px solid var(--${p}a)}`
      : layout === 2
        ? `body{padding:0}header.${p}bar{border-bottom:1px solid var(--${p}e);background:var(--${p}c);padding:13px 24px;font-size:13px;color:var(--${p}m)}header.${p}bar strong{color:var(--${p}i);font-weight:600;margin-right:10px}.${p}wrap{max-width:500px;margin:clamp(36px,9vh,84px) auto;padding:0 24px}main{padding:26px;border:1px solid var(--${p}e);border-radius:10px;background:var(--${p}c)}`
        : `body{display:flex;align-items:center;justify-content:center;padding:24px}main{width:100%;max-width:500px;padding:12px 0 12px 24px;border-left:3px solid var(--${p}a)}`;

  const listHtml = arch.entries.map(([tag, text]) => `<li><span>${tag}</span>${text}</li>`).join('');
  const css = `:root{color-scheme:${pal.scheme};--${p}bg:${pal.bg};--${p}c:${pal.card};--${p}e:${pal.edge};--${p}i:${pal.ink};--${p}m:${pal.muted};--${p}w:${pal.well};--${p}we:${pal.wellEdge};--${p}b:${pal.btn};--${p}bh:${pal.btnHover};--${p}bi:${pal.btnInk};--${p}a:${pal.accent};--${p}eb:${pal.errBg};--${p}ee:${pal.errEdge};--${p}ei:${pal.errInk};font:15px/1.55 ${pal.font};background:var(--${p}bg);color:var(--${p}i)}*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}body{min-height:100vh;min-height:100svh;margin:0}h1,p,ul,form{margin:0}${layoutCss}.${p}tag{display:inline-block;margin-bottom:8px;font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--${p}a)}h1{font-size:23px;font-weight:650;line-height:1.25;letter-spacing:-.02em}.${p}desc{margin-top:8px;color:var(--${p}m);font-size:14.5px;line-height:1.55}ul.${p}list{list-style:none;padding:0;margin:18px 0 0;border-top:1px solid var(--${p}e)}ul.${p}list li{display:flex;gap:12px;padding:9px 0;border-bottom:1px solid var(--${p}e);font-size:13.5px;color:var(--${p}m)}ul.${p}list span{flex:none;min-width:66px;font-weight:600;color:var(--${p}i)}form{margin-top:18px;display:grid;gap:10px}label{font-size:13px;font-weight:550;color:var(--${p}i)}.${p}fld{display:flex;align-items:center;gap:8px;min-height:44px;padding:3px 6px 3px 12px;border:1px solid var(--${p}we);border-radius:8px;background:var(--${p}w)}.${p}fld:focus-within{border-color:var(--${p}a)}input{flex:1 1 auto;min-width:0;min-height:34px;border:0;background:transparent;color:var(--${p}i);font:inherit;outline:none}.${p}tog{flex:none;border:0;background:transparent;color:var(--${p}m);font:500 12.5px/1 inherit;padding:7px 9px;border-radius:6px;cursor:pointer}.${p}tog:hover{color:var(--${p}i)}.${p}err{padding:9px 12px;border:1px solid var(--${p}ee);border-radius:8px;background:var(--${p}eb);color:var(--${p}ei);font-size:13px}.${p}go{min-height:44px;padding:0 18px;border:0;border-radius:8px;background:var(--${p}b);color:var(--${p}bi);font:600 14px/1 inherit;cursor:pointer}.${p}go:hover{background:var(--${p}bh)}footer{margin-top:18px;padding-top:12px;border-top:1px solid var(--${p}e);font-size:12.5px;color:var(--${p}m);display:flex;justify-content:space-between;gap:12px}@media(max-width:480px){main{padding:20px 16px}.${p}wrap{margin:28px auto;padding:0 16px}}`;

  const inner = `<main>
  ${layout === 2 ? '' : `<p class="${p}tag">${arch.eyebrow}</p>`}
  <h1>${arch.title}</h1>
  <p class="${p}desc">${arch.summary}</p>
  <ul class="${p}list">${listHtml}</ul>
  <form action="/" method="post">
    <label for="${inputId}">${arch.label}</label>
    <div class="${p}fld">
      <input id="${inputId}" name="${field}" type="password" required placeholder="${arch.placeholder}"${error ? ` aria-describedby="${errId}"` : ''}${errorKind === 'invalid' ? ' autofocus' : ''}>
      <button class="${p}tog" type="button" id="${toggleId}" aria-controls="${inputId}" aria-pressed="false" hidden>Show</button>
    </div>
    ${error ? `<p class="${p}err" id="${errId}" role="status">${error}</p>` : ''}
    <button class="${p}go" type="submit">${arch.button}</button>
  </form>
  <footer><span>${arch.footer}</span><span>${labelHost}</span></footer>
</main>`;

  const wrapped = layout === 2
    ? `<header class="${p}bar"><strong>${labelHost}</strong>${arch.eyebrow}</header><div class="${p}wrap">${inner}</div>`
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
<script nonce="${nonce}">(${portalLoginSource})(${JSON.stringify(inputId)},${JSON.stringify(toggleId)});</script>
</body>
</html>`;

  return disguiseHtmlResponse(body, csp, status);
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
