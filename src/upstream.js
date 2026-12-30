import { connect } from 'cloudflare:sockets';
import { LaneFault } from './relay-primitives.js';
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

export async function dialKWS(info, signal, allowHedge) {
  try {
    return await connectKWS(info, signal, fetch, 2200, 300, kwsRouter, allowHedge, 3400);
  } catch (error) {
    if (signal.aborted || error?.kind === 'obfuscation') throw error;
    return connectKWS(info, signal, fetch, 1600, 250, undefined, undefined, 2000, zwsHosts(info));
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

export const dialUpstream = createUpstreamDial(createTCPEngine(connect), dialKWS, { tcpRoutes, coldHedgeMs: 150 });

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

export async function connectKWS(info, signal, fetcher = fetch, timeout = 3000, backupDelay = 900, router, allowHedge, totalMs = Infinity, customHosts) {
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
