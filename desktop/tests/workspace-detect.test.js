// Unit tests for EDA workspace auto-detection (desktop/src/workspace-detect.cjs).
//
// Every fixture lives under os.tmpdir(); the real profile and checkouts are never touched.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const detect = require('../src/workspace-detect.cjs');

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function scratch(prefix, run) {
  const root = tmp(prefix);
  try {
    run(root);
  } finally {
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 20});
  }
}

/** Create an EDA runtime checkout skeleton at `dir`. */
function makeEdaCheckout(dir) {
  fs.mkdirSync(path.join(dir, 'desktop', 'eda'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'desktop', 'eda', 'engine.py'), '# fake engine\n');
  fs.mkdirSync(path.join(dir, 'desktop', 'eda', '.runtime'), {recursive: true});
  return dir;
}

function makeDesignProject(root) {
  const project = path.join(root, 'ChipMind-Bench', 'benchmark', 'fixture-project');
  fs.mkdirSync(project, {recursive: true});
  return project;
}

function writeRegistry(file, rows) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const workspaces = {};
  for (const [index, row] of rows.entries()) {
    workspaces['id-' + index] = {path: row.project, title: path.basename(row.project), updatedAt: row.updatedAt || '2026-11-02T00:00:00.000Z'};
  }
  fs.writeFileSync(file, JSON.stringify({unit: {name: 'workspace', version: 2}, global: {initialized: true}, tables: {workspaces}}, null, 2));
}

test('environment-backed projects expose only their primary folder and keep legacy workspace paths readable', () => {
  scratch('eda-wsdetect-env-', root => {
    const {workspaceDomainSpec: spec} = require('@deepseek-ai/dsh-workspace');
    const profile = require('../src/profile.cjs');
    const file = detect.workspaceRegistryFile(path.join(root, 'dsh-home'));
    profile.repairStorage(root);
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(registry.unit, {name: spec.name, version: spec.version});
    assert.deepEqual(registry.global, {...spec.global.initial, initialized: true});
    assert.deepEqual(Object.keys(registry.tables).sort(), Object.keys(spec.tables).sort());
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'reference');
    const oldProject = path.join(root, 'previous');
    const createdAt = '2026-11-01T00:00:00.000Z';
    const updatedAt = '2026-11-03T00:00:00.000Z';
    const legacy = {path: oldProject, title: 'previous', createdAt, updatedAt: '2026-11-02T00:00:00.000Z', sessionIds: ['previous-session']};
    const current = {defaultEnvironmentId: 'e', title: 'current', createdAt, updatedAt: createdAt, sessionIds: ['current-session']};
    const environment = {resources: [{kind: 'dir', path: primary}, {kind: 'dir', path: secondary}], createdAt, updatedAt};
    registry.global.workspaceIds = ['a', 'b'];
    registry.tables.workspaces = {
      a: spec.tables.workspaces.valueSchema.parse(legacy),
      b: spec.tables.workspaces.valueSchema.parse(current),
    };
    registry.tables.environments.e = spec.tables.environments.valueSchema.parse(environment);
    const contents = JSON.stringify(registry);
    fs.writeFileSync(file, contents);
    assert.deepEqual(detect.readWorkspaceRegistry(file), [
      {project: primary, updatedAt, id: 'b'},
      {project: oldProject, updatedAt: legacy.updatedAt, id: 'a'},
    ]);
    profile.repairStorage(root);
    assert.equal(fs.readFileSync(file, 'utf8'), contents, 'the desktop leaves migration and membership to DSH');
    assert.equal(detect.storedProject(registry.tables, {...legacy, defaultEnvironmentId: 'missing'}), null);
    assert.equal(detect.storedProject(registry.tables, {path: 'relative'}), null);
    registry.tables.environments.e.resources[0].kind = 'unknown';
    assert.equal(detect.storedProject(registry.tables, current), null);
  });
});

test('recent design project resolves to the sibling EDA runtime checkout', () => {
  scratch('eda-wsdetect-project-', root => {
    const runtime = makeEdaCheckout(path.join(root, 'EDA-Agent'));
    const project = makeDesignProject(root);
    const registry = path.join(root, 'dsh-home', 'storages', 'workspace.json');
    writeRegistry(registry, [{project}]);
    const candidates = detect.detectWorkspaceCandidates({prefs: {}, registryFile: registry, env: {}});
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].workspace, fs.realpathSync(runtime));
    assert.equal(candidates[0].source, 'recent-workspace');
    assert.equal(candidates[0].project, path.resolve(project));
    assert.deepEqual(detect.autoBindWorkspace({prefs: {}, registryFile: registry, env: {}}), candidates[0]);
  });
});

test('explicit settings workspace is preferred over the registry', () => {
  scratch('eda-wsdetect-settings-', root => {
    const explicit = makeEdaCheckout(path.join(root, 'explicit-EDA-Agent'));
    // Keep the registry branch in its own directory so walking up from the design project
    // finds this runtime before reaching `root` (where the explicit checkout also lives).
    const other = makeEdaCheckout(path.join(root, 'registry', 'runtime-EDA-Agent'));
    const project = path.join(root, 'registry', 'ChipMind-Bench', 'benchmark', 'X');
    const registry = path.join(root, 'storages', 'workspace.json');
    writeRegistry(registry, [{project}]);
    const candidates = detect.detectWorkspaceCandidates({prefs: {workspace: explicit}, registryFile: registry, env: {}});
    assert.equal(candidates[0].workspace, fs.realpathSync(explicit));
    assert.equal(candidates[0].source, 'settings');
    assert.ok(candidates.some(candidate => candidate.workspace === fs.realpathSync(other)));
  });
});

test('default workspace and environment are valid candidates', () => {
  scratch('eda-wsdetect-default-', root => {
    const byDefault = makeEdaCheckout(path.join(root, 'runtime-default'));
    const byEnv = makeEdaCheckout(path.join(root, 'runtime-env'));
    const candidates = detect.detectWorkspaceCandidates({
      prefs: {defaultWorkspace: path.join(root, 'agent-workspace')},
      env: {EDA_WORKSPACE: byEnv},
    });
    // defaultWorkspace points at a directory without an EDA checkout; walking up finds the
    // runtime-default checkout as a sibling of root, so it is still a valid candidate.
    assert.equal(candidates[0].workspace, fs.realpathSync(byEnv));
    assert.equal(candidates[0].source, 'environment');
    assert.ok(candidates.some(candidate => candidate.workspace === fs.realpathSync(byDefault)));
  });
});

test('missing files and empty prefs produce no candidates', () => {
  scratch('eda-wsdetect-empty-', root => {
    assert.deepEqual(detect.detectWorkspaceCandidates({prefs: {}, registryFile: path.join(root, 'absent.json'), env: {}}), []);
    assert.equal(detect.autoBindWorkspace({prefs: {}, registryFile: path.join(root, 'absent.json'), env: {}}), null);
    // A directory that merely exists (no desktop/eda/engine.py) is not a checkout.
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    assert.deepEqual(detect.detectWorkspaceCandidates({prefs: {workspace: plain}, env: {}}), []);
  });
});

test('malformed registry JSON and a BOM are tolerated', () => {
  scratch('eda-wsdetect-json-', root => {
    const runtime = makeEdaCheckout(path.join(root, 'runtime'));
    const project = path.join(root, 'design');
    fs.mkdirSync(project, {recursive: true});
    const registry = path.join(root, 'workspace.json');
    const payload = {tables: {workspaces: {one: {path: project, updatedAt: '2026-11-01T00:00:00.000Z'}}}};
    fs.writeFileSync(registry, '\uFEFF' + JSON.stringify(payload));
    assert.equal(detect.detectWorkspaceCandidates({prefs: {}, registryFile: registry, env: {}})[0].workspace, fs.realpathSync(runtime));
    fs.writeFileSync(registry, '\uFEFF{ not json');
    assert.deepEqual(detect.detectWorkspaceCandidates({prefs: {}, registryFile: registry, env: {}}), []);
  });
});

test('duplicate candidates are de-duplicated across settings and registry', () => {
  scratch('eda-wsdetect-dedupe-', root => {
    const runtime = makeEdaCheckout(path.join(root, 'runtime'));
    const project = path.join(root, 'design');
    fs.mkdirSync(project, {recursive: true});
    const registry = path.join(root, 'workspace.json');
    writeRegistry(registry, [{project}]);
    const candidates = detect.detectWorkspaceCandidates({prefs: {workspace: runtime}, registryFile: registry, env: {}});
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].source, 'settings');
  });
});

test('ambiguous recent projects are never auto-bound to the first checkout', () => {
  scratch('eda-wsdetect-ambiguous-', root => {
    const first = makeEdaCheckout(path.join(root, 'group-a', 'runtime-a'));
    const second = makeEdaCheckout(path.join(root, 'group-b', 'runtime-b'));
    const firstProject = path.join(root, 'group-a', 'design-a');
    const secondProject = path.join(root, 'group-b', 'design-b');
    fs.mkdirSync(firstProject, {recursive: true});
    fs.mkdirSync(secondProject, {recursive: true});
    const registry = path.join(root, 'workspace.json');
    writeRegistry(registry, [{project: firstProject, updatedAt: '2026-11-02T00:00:00.000Z'}, {project: secondProject, updatedAt: '2026-11-01T00:00:00.000Z'}]);
    // Each project is deliberately placed beside a different runtime checkout.
    // Detection can report both choices, but automatic binding must stop and ask.
    const candidates = detect.detectWorkspaceCandidates({prefs: {}, registryFile: registry, env: {}});
    assert.equal(candidates.length, 2);
    assert.equal(detect.autoBindWorkspace({prefs: {}, registryFile: registry, env: {}}), null);
    assert.ok(candidates.some(candidate => candidate.workspace === fs.realpathSync(first)));
    assert.ok(candidates.some(candidate => candidate.workspace === fs.realpathSync(second)));
  });
});

test('workspaceRegistryFile points at the Host storage layout', () => {
  assert.equal(detect.workspaceRegistryFile('D:\\data\\dsh-home'), path.join('D:\\data\\dsh-home', 'storages', 'workspace.json'));
});


test('sibling checkouts are all surfaced and an invalid override never falls back', () => {
  const {mkdtempSync, mkdirSync, writeFileSync, rmSync} = require('node:fs');
  const temp = mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-ambiguous-'));
  try {
    const project = path.join(temp, 'design');
    mkdirSync(project);
    const roots = ['alpha', 'beta'].map(name => path.join(temp, name));
    for (const root of roots) {
      mkdirSync(path.join(root, 'desktop/eda/.runtime'), {recursive:true});
      writeFileSync(path.join(root, 'desktop/eda/engine.py'), '');
    }
    const prefs = {defaultWorkspace:project};
    assert.deepEqual(detect.detectWorkspaceCandidates({prefs, env:{}}).map(row=>row.workspace),
      roots.map(root=>require('node:fs').realpathSync(root)));
    assert.equal(detect.autoBindWorkspace({prefs, env:{}}), null);
    assert.equal(detect.autoBindWorkspace({prefs:{workspace:roots[0]}, env:{EDA_WORKSPACE:project}}), null);
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
});

test('an invalid explicit workspace blocks automatic selection', (t) => {
  const {selectWorkspace} = require('../src/profile.cjs');
  const root = tmp('chipgo-explicit-');
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const requested = path.join(root, 'missing');
  const previous = process.env.EDA_WORKSPACE;
  try {
    process.env.EDA_WORKSPACE = requested;
    const selection = selectWorkspace({}, {isPackaged:false}, root, {discover:true});
    assert.equal(selection.workspace, null);
    assert.ok(selection.binding.reason);
    assert.equal(selection.detected, undefined);
    assert.equal(fs.existsSync(path.join(root, 'dsh-home')), false);
  } finally {
    if (previous === undefined) delete process.env.EDA_WORKSPACE;
    else process.env.EDA_WORKSPACE = previous;
  }
});
