import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { minify } from 'terser';
import { loginFormActions, portalLinkActions } from '../src/admin-ui.js';
import { runBridge } from '../src/bridge.js';
import './node-sockets.mjs';

const root = new URL('../', import.meta.url);
const generated = new URL('TGFlare（源码版）.js', root);
const output = 'TGFlare（混淆版）.js';
const oneLine = /[\r\n\u2028\u2029]/;
const license = 'SPDX-License-Identifier: GPL-3.0-only';
const syntax = { ecmaVersion: 'latest', sourceType: 'module' };
const format = { comments: false, beautify: false, inline_script: true, quote_style: 1 };
const browserCompress = { defaults: false, dead_code: true, unused: true, passes: 1 };

function flattenTemplates(code, sourceType) {
  const edits = [];
  const visit = (node, parent) => {
    if (node.type === 'TemplateLiteral' && parent?.type !== 'TaggedTemplateExpression') {
      for (const { start, end, value } of node.quasis) {
        if (!oneLine.test(code.slice(start, end))) continue;
        assert.equal(typeof value.cooked, 'string');
        const escaped = JSON.stringify(value.cooked).slice(1, -1)
          .replace(/`|\$\{/g, '\\$&').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
        edits.push({ start, end, escaped });
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item, node);
      } else if (child?.type) visit(child, node);
    }
  };
  visit(parse(code, { ...syntax, sourceType }));
  for (const { start, end, escaped } of edits.sort((a, b) => b.start - a.start)) {
    code = code.slice(0, start) + escaped + code.slice(end);
  }
  assert.ok(code.length && !oneLine.test(code), 'Output contains a physical line break');
  return code;
}

async function browserSource(fn) {
  const original = 'const entry=(' + fn.toString() + ');';
  parse(original, { ecmaVersion: 2018, sourceType: 'script' });
  const { code } = await minify(original, {
    ecma: 2018, compress: browserCompress, mangle: true, format: { ...format, ecma: 2018 },
  });
  const script = flattenTemplates(code, 'script');
  const body = parse(script, { ecmaVersion: 2018, sourceType: 'script' }).body;
  assert.equal(body.length, 1);
  const [entry] = body[0].declarations;
  assert.equal(entry.id.name, 'entry');
  assert.equal(entry.init.type, 'FunctionExpression');
  const source = script.slice(entry.init.start, entry.init.end);
  assert.doesNotMatch(source, /<\/script/i);
  return source;
}

function verifyModule(source) {
  const module = parse(source, { ...syntax, onComment: () => assert.fail('Unexpected release comment') });
  assert.equal(module.body[0].directive, license);
  const imports = module.body.filter(node => node.type === 'ImportDeclaration');
  assert.deepEqual(imports.map(node => [node.source.value, node.specifiers.map(spec => spec.imported?.name)]),
    [['cloudflare:sockets', ['connect']]]);
  const bindings = module.body.flatMap(node => node.type === 'VariableDeclaration' ? node.declarations : []);
  assert.equal(bindings.find(node => node.id.name === 'dashboardSeed')?.init.value, '');
  assert.doesNotMatch(source, /\b(?:eval|Function)\s*\(|\bimport\s*\(/);
  execFileSync(process.execPath, ['--check', '--input-type=module'], { input: source });
}

execFileSync(process.execPath, [fileURLToPath(new URL('scripts/build-source.mjs', root)), '--check']);
let source = readFileSync(generated, 'utf8').replaceAll('\r\n', '\n');
assert.match(source, /^const dashboardSeed = '';$/m);
assert.match(source, /^  const value = env\.p;$/m);
for (const [binding, fn] of [['bridgeSource', runBridge], ['portalLinkSource', portalLinkActions], ['portalLoginSource', loginFormActions]]) {
  const declaration = `const ${binding} = ${fn.name}.toString();`;
  assert.equal(source.split(declaration).length, 2);
  const script = await browserSource(fn);
  source = source.replace(declaration, () => `const ${binding} = ${JSON.stringify(script)};`);
}
const helpers = new Set([runBridge.name, portalLinkActions.name, loginFormActions.name]);
const declarations = parse(source, syntax).body.filter(node =>
  node.type === 'FunctionDeclaration' && helpers.has(node.id.name));
assert.equal(declarations.length, helpers.size);
for (const { start, end } of declarations.toReversed()) source = source.slice(0, start) + source.slice(end);

const reserved = ['dashboardSeed', 'ProxySeedStore'];
const hot = new Set(['Lane', 'Queue', 'TCPPeer', 'PacketAssembly', 'createCTR', 'advanceCounter',
  'encodeFrame', 'encodeDataBatch', 'writeFrame', 'visitFrames', 'packetSize', 'binary', 'view']);
const hotDeclarations = code => parse(code, syntax).body
  .flatMap(node => node.declarations ?? [node]).filter(node => hot.has(node.id?.name));
const collect = node => {
  if (node.type === 'Identifier') reserved.push(node.name);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (item?.type) collect(item);
    } else if (value?.type) collect(value);
  }
};
for (const node of hotDeclarations(source)) collect(node);

const { code } = await minify(source, {
  module: true,
  compress: { defaults: false, dead_code: true, unused: true },
  keep_fnames: true, keep_classnames: true,
  mangle: { reserved: [...reserved, ...hot], module: true, toplevel: true },
  format, sourceMap: false,
});
let workerCode = flattenTemplates(code.trim(), 'module');
const plain = await minify(source, { module: true, compress: false, mangle: false, format });
const plainCode = flattenTemplates(plain.code.trim(), 'module');
const reference = hotDeclarations(plainCode);
const renamed = hotDeclarations(workerCode);
assert.equal(reference.length, hot.size, 'Transport declaration missing from the compiler check');
assert.deepEqual(renamed.map(node => node.id.name), reference.map(node => node.id.name));
for (let i = renamed.length - 1; i >= 0; i--) {
  const { start, end } = renamed[i];
  const original = reference[i];
  workerCode = workerCode.slice(0, start) + plainCode.slice(original.start, original.end) + workerCode.slice(end);
}
const minified = JSON.stringify(license) + ';' + workerCode;
verifyModule(minified);
const original = await import(generated);
const release = await import('data:text/javascript;base64,' + Buffer.from(minified).toString('base64'));
assert.deepEqual(Object.keys(release), Object.keys(original));
assert.equal(typeof release.default.fetch, 'function');
assert.equal(release.ProxySeedStore.name, 'ProxySeedStore');
const welcomePage = async worker => {
  const response = await worker.fetch(new Request('https://release-test.example/'), {});
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('Content-Type')?.includes('text/html'));
  const body = await response.text();
  assert.doesNotMatch(body, /nginx|Telegram|TGFlare|tg:\/\/|\/admin/i);
  return [body, response.headers.get('Cache-Control'), response.headers.get('X-Content-Type-Options')];
};
assert.deepEqual(await welcomePage(release.default), await welcomePage(original.default));

const file = Buffer.from(minified);
const artifact = new URL(output, root);
const check = process.argv.find(arg => arg.startsWith('--check='));
if (check || process.argv.includes('--check')) {
  const expected = check ? check.slice('--check='.length) : artifact;
  assert.deepEqual(file, readFileSync(expected), 'Worker differs from the requested build reference');
} else {
  mkdirSync(new URL('.', artifact), { recursive: true });
  writeFileSync(artifact, file);
}
assert.deepEqual(readFileSync(artifact), file);
console.log(`${createHash('sha256').update(file).digest('hex')}  ${output} (${file.length} bytes)`);
