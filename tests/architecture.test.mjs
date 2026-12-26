import {build} from 'esbuild';
import {isBuiltin} from 'node:module';
import {engineDirectory} from '../engine/runner/engine-directory.cjs';
import {selectEngine} from '../engine/runner/run-engine.mjs';
import {EDA_RUNTIME_RELATIVE} from '../engine/runner/runtime-paths.cjs';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {test} from 'node:test';

const root = resolve(import.meta.dirname, '..');
const read = (name) => JSON.parse(readFileSync(resolve(root, name), 'utf8'));

test('development workspaces expose the product boundaries', () => {
  const project = read('package.json');
  for (const dir of [
    'core',
    'plugins/dsh/agent',
    'plugins/dsh/workbench',
    'desktop',
    'engine/runner',
  ]) {
    assert.ok(project.workspaces.includes(dir), dir);
    assert.ok(read(dir + '/package.json').private);
  }
  for (const source of [
    'engine/chipgo_engine/engine.py',
    'core/src/index.mjs',
    'plugins/dsh/agent/src/host.mjs',
    'plugins/dsh/workbench/src/client.jsx',
    'desktop/src/main.cjs',
  ]) {
    assert.ok(existsSync(resolve(root, source)), source);
  }
});

test('production DSH is isolated from workspace installation', () => {
  const lock = read('package-lock.json').packages;
  assert.equal(lock['desktop/runtime/dsh'], undefined);
  const cli = '@deepseek-ai/dsh';
  const runtime = read('desktop/runtime/dsh/package-lock.json').packages;
  assert.equal(runtime['node_modules/' + cli].integrity, lock['node_modules/' + cli].integrity);
});

test('runner modules depend only on the engine, Node and public Core APIs', async () => {
  const {metafile} = await build({
    absWorkingDir: root,
    entryPoints: readdirSync(resolve(root, 'engine/runner'))
      .filter((name) => /\.[mc]js$/.test(name))
      .map((name) => 'engine/runner/' + name),
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'out',
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logOverride: {'unsupported-dynamic-import': 'error', 'unsupported-require-call': 'error'},
  });
  for (const [file, module] of Object.entries(metafile.inputs)) {
    assert.ok(file.startsWith('engine/'), file);
    for (const dep of module.imports) {
      if (!dep.external || isBuiltin(dep.path)) continue;
      if (dep.path.startsWith('../chipgo_engine/platforms/')) continue;
      assert.match(dep.path, /^@chipgo\/core(?:\/|$)/, file);
      assert.ok(existsSync(new URL(import.meta.resolve(dep.path))), dep.path);
    }
  }
});

test('source engine and persisted workspace data have distinct locations', () => {
  assert.equal(engineDirectory(root), resolve(root, 'engine/chipgo_engine'));
  assert.equal(EDA_RUNTIME_RELATIVE, 'desktop/eda/.runtime');
  assert.ok(existsSync(resolve(root, 'desktop/eda/engine.py')));
  assert.match(selectEngine(root).sha256, /^[a-f0-9]{64}$/);
});
