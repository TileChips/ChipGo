const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {zstdCompressSync} = require('node:zlib');
const {hostPreload, unpack} = require('../src/runtime/host-preload.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ChipGO Host 测试-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (name, text = 'fixture') => {
    const file = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
    return file;
  };
  return {root, write};
}

test('preload preserves source bytes, native resolution and the original module URL', async t => {
  const {stagePreload} = await import('../scripts/stage-dsh-runtime.mjs');
  const {root, write} = fixture(t);
  const script = write('@test/host/index.mjs', 'export const url = import.meta.url;\n');
  const large = write('lib/large.js', ' '.repeat(20000));
  const url = pathToFileURL(script).href;
  stagePreload(root);
  stagePreload(root, true);
  const hook = hostPreload(root);
  const next = () => 'native';
  const context = {format: 'module'};
  const result = hook.load(url, context, next);
  assert.equal(result.shortCircuit, true);
  assert.ok(result.source.equals(fs.readFileSync(script)));
  assert.equal(hook.load(url, {format:null}, next), 'native');
  assert.equal(hook.load(url, {...context, importAttributes:{type:'json'}}, next), 'native');
  assert.equal(hook.load(url + '?variant', context, next), 'native');
  assert.equal(hook.load(pathToFileURL(large).href, context, next), 'native');
  assert.equal(hook.load(pathToFileURL(__filename).href, context, next), 'native');
  const handle = require('node:module').registerHooks(hook);
  try {
    assert.equal((await import(url)).url, url);
  } finally { handle.deregister(); }
  fs.writeFileSync(script, 'changed');
  assert.throws(() => stagePreload(root, true), /preload mismatch/);
  fs.unlinkSync(script);
  assert.throws(() => stagePreload(root, true), /Unexpected Host preload/);
  const deployment = require('../package.json').build.extraResources.find(row => row.to === 'dsh-runtime');
  assert.ok(deployment.filter.includes('preload.zst'));
});

test('preload rejects escape paths, duplicate keys, truncated and trailing data', () => {
  for (const header of [[['../x.js',1]], [['foo\\bar.js',1]], [['x.js',0],['x.js',1]],
    [['x.js',-1]], [['x.js',2]], [['x.js',0]]]) {
    const bytes = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\nx'));
    assert.throws(() => unpack(bytes), /Host preload/);
  }
});

test('staging prunes compiled TS sources and upstream tests only in the reviewed packages', async t => {
  const {filterRuntimeFiles} = await import('../scripts/stage-dsh-runtime.mjs');
  const {root, write} = fixture(t);
  const removed = ['@deepseek-ai/dsh-web/src/user.tsx', 'openai/src/index.ts', 'zod/src/test.ts',
    '@anthropic-ai/sdk/src/index.ts', '@mixmark-io/domino/test/fixture.js'].map(name => write(name));
  const kept = ['@deepseek-ai/dsh-web/lib/user.js', '@deepseek-ai/dsh-web/src/styles.css',
    '@mixmark-io/domino/lib/test.js', '@mixmark-io/domino/LICENSE', 'other/src/index.ts',
    'other/test/index.js', 'zod/src/runtime.js'].map(name => write(name));
  filterRuntimeFiles(root);
  assert.ok(removed.every(file => !fs.existsSync(file)));
  assert.ok(kept.every(file => fs.existsSync(file)));
});
