import './node-sockets.mjs';
import assert from 'node:assert/strict';

// Exercise connection setup only. All fetches, errors and sockets are synthetic.
function upgrade(closed = false) {
  return {
    status: 101,
    headers: new Headers({ 'Sec-WebSocket-Protocol': 'binary' }),
    webSocket: {
      readyState: closed ? 3 : 0,
      accept() { this.readyState = 1; },
      close() { this.readyState = 3; },
    },
  };
}
for (const name of ['TGFlare（源码版）.js', 'TGFlare（混淆版）.js']) {
  const { connectKWS } = await import('../' + name);
  let passed = 0;
  for (const fail of [
    () => new Response(null, { status: 502 }),
    () => { throw new Error('simulated network error'); },
    () => upgrade(true),
  ]) {
    for (let n = 0; n < 100; n++) {
      const attempts = [], backup = upgrade();
      const socket = await connectKWS({ dc: n % 5 + 1, media: Boolean(n % 2) },
        new AbortController().signal, async url => {
          attempts.push(new URL(url).hostname);
          return attempts.length === 1 ? fail() : backup;
        });
      assert.equal(socket, backup.webSocket);
      assert.equal(attempts.length, 2);
      assert.notEqual(attempts[0], attempts[1]);
      socket.close();
      passed++;
    }
  }
  await assert.rejects(connectKWS({ dc: 2, media: false }, new AbortController().signal,
    async () => new Response(null, { status: 502 })), /kws-connect/);
  console.log(name, passed, 'fallbacks passed. Both endpoints unavailable: rejected as expected.');
}
