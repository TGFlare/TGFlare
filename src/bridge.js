export function runBridge(origin, fast, bootstrap) {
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
