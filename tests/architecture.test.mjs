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
    entryPoints: readdirSync(resolve(root, 'engine/runner'), {recursive: true})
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

function staticCycles(inputs) {
  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  function visit(file) {
    if (stack.has(file)) {
      const path = [...stack];
      cycles.push([...path.slice(path.indexOf(file)), file].join(' -> '));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    stack.add(file);
    for (const dep of inputs[file]?.imports ?? []) {
      if (!dep.external && ['import-statement', 'require-call'].includes(dep.kind)) visit(dep.path);
    }
    stack.delete(file);
  }
  for (const file of Object.keys(inputs)) visit(file);
  return cycles.sort();
}

test('cycle checks follow static ESM and CommonJS imports across shared dependencies', () => {
  const inputs = {
    a: {imports: [{kind: 'import-statement', path: 'b'}]},
    b: {imports: [{kind: 'require-call', path: 'c'}]},
    c: {imports: [{kind: 'dynamic-import', path: 'a'}]},
    d: {imports: [{kind: 'require-call', path: 'c'}]},
  };
  assert.deepEqual(staticCycles(inputs), []);
  inputs.c.imports.push({kind: 'require-call', path: 'b'});
  assert.deepEqual(staticCycles(inputs), ['b -> c -> b']);
});

test('production adapters consume only public module entry points', async () => {
  const runner = 'engine/runner';
  const agent = 'plugins/dsh/agent';
  const workbench = 'plugins/dsh/workbench';
  const publicFiles = new Set();
  const packages = new Map();
  for (const dir of [runner, agent, workbench]) {
    const manifest = read(dir + '/package.json');
    packages.set(manifest.name, manifest.exports);
    for (const entry of Object.values(manifest.exports)) {
      assert.ok(existsSync(resolve(root, dir, entry)), dir + '/' + entry);
      publicFiles.add(dir + '/' + entry.slice(2));
    }
  }
  // Source utilities have no runtime package exports. A new caller does
  // not need another exception, but must stay on its side of the boundary.
  const tooling = new Set([
    agent + '/tooling.mjs',
    agent + '/replay.mjs',
    workbench + '/tooling.mjs',
    workbench + '/build.mjs',
  ]);
  const legacy = agent + '/compat.mjs';
  const entryPoints = [
    'core/src',
    'engine/runner',
    'plugins/dsh/agent/src',
    'plugins/dsh/workbench/src',
    'plugins/dsh/shared',
    'desktop/src',
    'desktop/compat',
    'desktop/scripts',
    'desktop/tooling',
  ].flatMap((dir) =>
    readdirSync(resolve(root, dir), {recursive: true})
      .filter((p) => /\.[mc]?jsx?$/.test(p))
      .map((p) => dir + '/' + p),
  );
  const {metafile} = await build({
    absWorkingDir: root,
    entryPoints: [...entryPoints, 'plugins/dsh/community-agent.mjs', ...tooling, legacy, ...publicFiles],
    bundle: true,
    write: false,
    outdir: 'out',
    entryNames: '[dir]/[name]-[hash]',
    metafile: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    loader: {'.css': 'text', '.svg': 'dataurl'},
    logLevel: 'silent',
  });
  assert.deepEqual(staticCycles(metafile.inputs), []);
  for (const [file, info] of Object.entries(metafile.inputs)) {
    const directImports = new Set();
    for (const {path, kind, external} of info.imports) {
      if (!external && kind === 'import-statement') {
        assert.ok(!directImports.has(path), 'Duplicate static import: ' + file + ' -> ' + path);
        directImports.add(path);
      }
      const edge = file + ' -> ' + path;
      const desktop = file.startsWith('desktop/');
      const plugin = file.startsWith('plugins/dsh/');
      if (file.startsWith('desktop/scripts/') && path.startsWith('desktop/src/'))
        assert.fail('Use the Desktop tooling API: ' + edge);
      if (path.startsWith('desktop/tooling/'))
        assert.ok(file.startsWith('desktop/scripts/'), edge);
      if (file.startsWith('desktop/src/') && path !== 'desktop/scripts/client-adapters.json')
        assert.doesNotMatch(path, /^desktop\/(?:scripts|compat)\//, edge);
      if (tooling.has(path)) {
        assert.ok(file.startsWith('desktop/scripts/') || tooling.has(file), edge);
        continue;
      }
      if (path === legacy) {
        assert.ok(file.startsWith('desktop/compat/'), edge);
        continue;
      }
      if (!desktop && !plugin) continue;
      if (file.startsWith(agent + '/src/')) {
        const local = file.slice((agent + '/src/').length);
        if (/^(services|results)\//.test(local)) {
          assert.doesNotMatch(path, /^@deepseek-ai\/|^electron$/, edge);
          assert.ok(!path.startsWith(agent + '/src/tools/'), edge);
          assert.ok(!path.startsWith(agent + '/src/adapters/'), edge);
          assert.notEqual(path, agent + '/src/tool-registration.mjs', edge);
          assert.notEqual(path, agent + '/src/agent-api.mjs', edge);
          assert.ok(!path.startsWith(agent + '/src/api/'), edge);
        }
        if (/^(services\/|results\/|tools\/admission\.mjs$)/.test(local))
          assert.notEqual(path, agent + '/src/read-model.mjs', edge);
      }
      assert.notEqual(path, runner + '/api/legacy-results.mjs', edge);
      assert.notEqual(path, '@chipgo/runner/evidence', edge);
      for (const [name, exports] of packages) {
        if (path === name || path.startsWith(name + '/'))
          assert.ok(Object.hasOwn(exports, '.' + path.slice(name.length)), edge);
      }
      if (path.startsWith(runner + '/')) assert.ok(publicFiles.has(path), edge);
      if (file.startsWith(workbench + '/') || file.startsWith('plugins/dsh/shared/'))
        assert.ok(!path.startsWith(agent + '/'), edge);
      if (desktop || file === 'plugins/dsh/community-agent.mjs') {
        if (path.startsWith(agent + '/') || path.startsWith(workbench + '/'))
          assert.ok(publicFiles.has(path), edge);
      }
    }
  }
  for (const entry of [...tooling, legacy]) {
    assert.ok(!publicFiles.has(entry), 'Development entry exported at runtime: ' + entry);
    assert.ok(Object.values(metafile.inputs).some((file) => file.imports.some((dep) => dep.path === entry)),
      'Unused development entry: ' + entry);
  }
});

test('execution manifest covers transitive Supervisor code including Core policies', async () => {
  const {metafile} = await build({
    absWorkingDir: root,
    entryPoints: ['engine/runner/supervisor.mjs'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const sources = Object.keys(metafile.inputs)
    .filter((name) => /\.[cm]js$/.test(name))
    .sort();
  assert.ok(sources.includes('engine/runner/transport.mjs'));
  assert.ok(sources.includes('core/src/policy/execution-policy.mjs'));
  assert.deepEqual(read('engine/runner/execution-files.json'), sources);
});

test('runner snapshot validation rejects mismatches while retaining the legacy execution format', async () => {
  const {runComponents, verifyExecution} = await import('../engine/runner/run-engine.mjs');
  const bridgeCommand = ['fixture'];
  const begin = {},
    schema = 1;
  const components = runComponents(selectEngine(root, null, bridgeCommand), begin, schema);
  const run = {workspace: root, runId: 'test', tag: 'tag', begin, schema, components};
  const config = {...run, bridgeCommand, runDir: root, runFile: resolve(root, 'run.json')};
  const verify = () => verifyExecution(root, root, run, config);
  assert.match(components.runnerSha256, /^[0-9a-f]{64}$/);
  verify();
  components.runnerSha256 = '0'.repeat(64);
  assert.throws(verify, /ENGINE_UNAVAILABLE/);
  delete components.runnerSha256;
  verify();
  config.components = {...components, runnerSha256: '0'.repeat(64)};
  assert.throws(verify, /ENGINE_UNAVAILABLE/);
});

test('each module has an independent test command and colocated suites', () => {
  const {scripts} = read('package.json');
  for (const [name, dir] of Object.entries({
    core: 'core/tests',
    runner: 'engine/tests/runner',
    agent: 'plugins/dsh/agent/tests',
    workbench: 'plugins/dsh/workbench/tests',
    desktop: 'desktop/tests',
  })) {
    assert.ok(scripts['test:' + name], name);
    assert.ok(
      readdirSync(resolve(root, dir)).some((file) => /\.test\.[mc]?js$/.test(file)),
      dir,
    );
  }
});

test('timeline, optimization and navigation project the engine stage contract', async () => {
  const {stages} = read('engine/chipgo_engine/flow-stages.json');
  const {EXECUTION_STAGES} = await import('../plugins/dsh/agent/src/execution-timeline.mjs');
  const {
    default: {schemas},
  } = await import('../plugins/dsh/shared/desktop-contract.cjs');
  assert.deepEqual(EXECUTION_STAGES, ['functional', ...stages, 'verify']);
  assert.deepEqual(schemas['optimization-stage'].properties.stage.enum, stages);
  assert.deepEqual(schemas['optimization-plan'].properties.startStage.enum, stages);
  const actions = schemas['workbench-action'].properties;
  assert.deepEqual(actions.qorStage.enum, stages);
  assert.deepEqual(actions.stage.enum, [...stages.filter((s) => s !== 'signoff'), 'verify']);
});

test('source paths name the kind of run data they contain', () => {
  const sources = [
    'core/src',
    'engine/runner',
    'engine/chipgo_engine',
    'desktop/src',
    'plugins/dsh/agent/src',
    'plugins/dsh/workbench/src',
  ];
  for (const dir of sources) {
    const names = readdirSync(resolve(root, dir), {recursive: true});
    const generic = names.filter(
      (name) => /\.(?:[cm]?jsx?|py|json)$/i.test(name) && /evidence/i.test(name),
    );
    assert.deepEqual(generic, [], dir);
  }
});
