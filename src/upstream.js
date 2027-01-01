import { connect } from 'cloudflare:sockets';
import { binary, EMPTY, LaneFault, random, view } from './relay-primitives.js';
import { makeHead, obfuscationCipher } from './transport-crypto.js';
import { RouteHistory, RoutePreference } from './route-history.js';

export const FIRST_RESPONSE_MS = 5000;
export const FIRST_RESPONSE_MAX_MS = 8000;

export const dcIndex = ({ dc, media }) => (dc - 1) * 2 + Number(media);
export const peerFeedback = new WeakMap();

export function responseLimit(history, now) {
  const delay = history.confident(now) && history.successEWMA >= 0.75 ? history.delayEWMA : 0;
  return Math.min(FIRST_RESPONSE_MAX_MS, Math.max(FIRST_RESPONSE_MS, Math.ceil(delay * 3 + 750)));
}

export const kwsHosts = ({ dc, media }) => [
  'kws' + dc + (media ? '-1' : '') + '.web.telegram.org',
  'kws' + dc + (media ? '' : '-1') + '.web.telegram.org',
];

export const zwsHosts = ({ dc, media }) => [
  'zws' + dc + (media ? '-1' : '') + '.web.telegram.org',
  'zws' + dc + (media ? '' : '-1') + '.web.telegram.org',
];

export function safeClose(socket, code = 1000) {
  try { socket?.close(code); } catch {}
}

export function releaseSocket(socket) {
  try { socket.accept(); } catch {}
  safeClose(socket);
}

export function releaseUpgrade(response) {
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
export class UpstreamRouter {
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

export async function dialKWS(info, signal, allowHedge, verified) {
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
export const telegramTCP = Object.freeze([
  '149.154.175.50', '149.154.167.51', '149.154.175.100', '149.154.167.91', '149.154.171.5',
]);
// Official secondary production IPv4/IPv6 addresses from TDLib's ConnectionCreator.cpp.
export const telegramTCPAlternates = Object.freeze([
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

export class TCPPeer {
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

export function createTCPEngine(open, timeout = TCP_DIAL_MS) {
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

export function createUpstreamDial(tcpDial, kwsDial = dialKWS, options = {}) {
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
export function selectUpstream(methods, signal, delay) {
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

export const dialUpstream = createUpstreamDial(createTCPEngine(connect), dialKWS, {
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

export async function connectKWS(info, signal, fetcher = fetch, timeout = 3000, backupDelay = 900, router, allowHedge, totalMs = Infinity, customHosts, verified) {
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
