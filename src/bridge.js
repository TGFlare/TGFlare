export function runBridge(origin, fast, bootstrap) {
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
