import './node-sockets.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Verify the production compact bundle exposes only the Worker runtime exports.
const compact = await import('../TGFlare（混淆版）.js');
assert.deepEqual(Object.keys(compact).sort(), ['ProxySeedStore', 'default']);
assert.equal(typeof compact.default.fetch, 'function');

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

async function verifyFallback(label, moduleUrl) {
  const { connectKWS } = await import(moduleUrl);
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
  console.log(label, passed, 'fallbacks passed. Both endpoints unavailable: rejected as expected.');
}

await verifyFallback('TGFlare（源码版）.js', new URL('../TGFlare（源码版）.js', import.meta.url).href);

const scratch = mkdtempSync(join(tmpdir(), 'tgflare-fallback-'));
try {
  const testable = join(scratch, 'compact-testable.mjs');
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./build-release.mjs', import.meta.url)),
    '--with-exports',
    '--out=' + testable,
  ], { stdio: 'inherit' });
  await verifyFallback('TGFlare（混淆版，带测试导出）.js', pathToFileURL(testable).href);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
