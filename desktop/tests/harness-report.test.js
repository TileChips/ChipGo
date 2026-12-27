const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

test('report counts direct pins once and separates upstream edits from client overrides', async () => {
  const {inventory} = await import('../scripts/harness-report.mjs');
  const pkg = {
    dependencies: {'@deepseek-ai/dsh': '1.0.0', react: '18'},
    devDependencies: {'@deepseek-ai/dsh-tools': '1.0.0', '@deepseek-ai/dshx': '1.0.0'},
  };
  assert.deepEqual(inventory(pkg, {'x/lib/b.js': {}, 'x/lib/a.js': {}}, ['panel']), {
    dsh: '1.0.0',
    direct: 2,
    files: ['x/lib/a.js', 'x/lib/b.js'],
    packages: ['x'],
    overrides: ['panel'],
  });
});

test('installed desktop report matches its pinned CLI and contains no machine paths', async () => {
  const {report} = await import('../scripts/harness-report.mjs');
  const desktop = path.resolve(__dirname, '..');
  const result = report(desktop);
  assert.equal(result.dsh, require('../runtime/dsh/package.json').dependencies['@deepseek-ai/dsh']);
  assert.equal(result.files.length, Object.keys(require('../scripts/client-adapters.json')).length);
  assert.ok(result.overrides.includes('@deepseek-ai/dsh-client-ui-workspace'));
  assert.equal(JSON.stringify(result).includes(desktop), false);
  assert.ok(result.selectors.checked > 0);
  assert.deepEqual(result.selectors.missing, []);
});

test('report refuses a stale root lock before checking installed packages', async (t) => {
  const {report} = await import('../scripts/harness-report.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-lock-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const pkg = {dependencies: {'@deepseek-ai/dsh': '1.0.0'}, devDependencies: {}};
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(root, 'package-lock.json'),
    JSON.stringify({packages: {'': {dependencies: {'@deepseek-ai/dsh': '0.9.0'}}}}),
  );
  assert.throws(() => report(root), /locked Harness dependency/);
});

function installFixture(t, version = '1.0.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-report-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (file, value) => {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.writeFileSync(dest, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const client = '@deepseek-ai/dsh-client-ui-test';
  const cli = '@deepseek-ai/dsh';
  const manifest = {dependencies: {[cli]: version}};
  const packages = {'': manifest};
  for (const name of [cli, client]) {
    packages['node_modules/' + name] = {version, integrity: 'sha512-test'};
    write('node_modules/' + name + '/package.json', {name, version, dsh: {client: {inject: []}}});
  }
  const shell = {dependencies: {}, devDependencies: manifest.dependencies};
  write('package.json', shell);
  write('package-lock.json', {packages: {...packages, '': shell}});
  write('runtime/dsh/package.json', {...manifest, version});
  write('runtime/dsh/package-lock.json', {packages: {...packages, '': {...manifest, version}}});
  write('src/example-client/package.json', {name: client, dsh: {client: {inject: []}}});
  write('node_modules/' + client + '/lib/client.js', 'client');
  const digest = (data) => require('node:crypto').createHash('sha256').update(data).digest('hex');
  const file = 'dsh/lib/bin.js';
  write('scripts/client-adapters.json', {
    [file]: {source: digest('stock\n'), adapted: digest('modified')},
  });
  const entry = 'node_modules/@deepseek-ai/' + file;
  write(entry, 'stock\r\n');
  return {root, write, entry, file, client};
}

test('comparison classifies changes, missing files and untrusted baselines', async (t) => {
  const {compareInstallations, adapterStatus} = await import('../scripts/harness-report.mjs');
  const a = installFixture(t);
  const b = installFixture(t);
  assert.deepEqual(adapterStatus(a.root), {
    source: [a.file],
    adapted: [],
    unknown: [],
    missing: [],
  });
  const {selectors, ...comparison} = compareInstallations(a.root, b.root);
  assert.ok(selectors.missing.length > 0);
  assert.deepEqual(comparison, {
    baseline: '1.0.0',
    candidate: '1.0.0',
    staticChecks: {
      development: {status: 'passed'},
      runtime: {status: 'passed'},
      client: {status: 'passed'},
    },
    changed: [],
    versions: [],
    missing: [],
  });
  b.write(b.entry, 'changed');
  assert.deepEqual(compareInstallations(a.root, b.root).changed, [b.file]);
  assert.deepEqual(adapterStatus(b.root).unknown, [b.file]);
  fs.unlinkSync(path.join(b.root, b.entry));
  assert.deepEqual(compareInstallations(a.root, b.root).missing, [b.file]);
  a.write(a.entry, 'modified');
  assert.deepEqual(adapterStatus(a.root).adapted, [a.file]);
  assert.throws(() => compareInstallations(a.root, b.root), /clean baseline/);
  b.write(b.entry, 'stock\n');
  assert.throws(() => compareInstallations(b.root, a.root), /adapted candidate/);
  a.write(a.entry, 'stock\n');
  a.write('node_modules/@deepseek-ai/dsh/package.json', {
    name: '@deepseek-ai/dsh',
    version: '1.1.1',
  });
  assert.match(
    compareInstallations(b.root, a.root).validationError,
    /Unexpected installed Harness dependency/,
  );
});

test('comparison rejects runtime drift even when the development graph still passes', async (t) => {
  const {compareInstallations} = await import('../scripts/harness-report.mjs');
  const a = installFixture(t);
  const b = installFixture(t);
  const file = 'runtime/dsh/package-lock.json';
  const lock = JSON.parse(fs.readFileSync(path.join(b.root, file), 'utf8'));
  lock.packages['node_modules/@deepseek-ai/dsh'].integrity = 'sha512-different';
  b.write(file, lock);
  const result = compareInstallations(a.root, b.root);
  assert.match(result.validationError, /Different Harness package/);
  assert.equal(result.staticChecks.development.status, 'passed');
  assert.equal(result.staticChecks.runtime.status, 'blocked');
  assert.equal(result.staticChecks.client.status, 'passed');
});

test('a dependency conflict preserves the upstream diff and an incomplete baseline blocks it', async (t) => {
  const {compareInstallations} = await import('../scripts/harness-report.mjs');
  const a = installFixture(t);
  const b = installFixture(t, '1.0.1');
  const lock = JSON.parse(fs.readFileSync(path.join(b.root, 'package-lock.json'), 'utf8'));
  lock.packages['node_modules/@deepseek-ai/dsh'].dependencies = {
    '@deepseek-ai/cordis-plugin-timer': '1.3.2',
  };
  lock.packages['node_modules/@deepseek-ai/dsh/node_modules/zod'] = {version: '1.0.1'};
  lock.packages['node_modules/helper/node_modules/@deepseek-ai/cordis-plugin-timer'] = {
    version: '1.3.2',
  };
  b.write('package-lock.json', lock);
  b.write(b.entry, 'changed');
  const result = compareInstallations(a.root, b.root);
  assert.match(result.validationError, /requires @deepseek-ai\/cordis-plugin-timer/);
  assert.equal(result.staticChecks.development.status, 'blocked');
  assert.equal(result.staticChecks.client.status, 'passed');
  assert.ok(result.versions.includes('helper/node_modules/@deepseek-ai/cordis-plugin-timer'));
  assert.ok(!result.versions.some((name) => name.includes('zod')));
  assert.deepEqual(result.changed, [b.file]);
  fs.unlinkSync(path.join(a.root, 'node_modules', a.client, 'lib/client.js'));
  assert.throws(() => compareInstallations(a.root, b.root), /Incomplete baseline/);
});

test('comparison inspects the original upstream client declarations and bundles', async (t) => {
  const {compareInstallations} = await import('../scripts/harness-report.mjs');
  const a = installFixture(t);
  const b = installFixture(t, '1.0.1');
  b.write('node_modules/' + b.client + '/package.json', {
    name: b.client,
    version: '1.0.1',
    dsh: {client: {inject: ['new-service']}},
  });
  b.write('node_modules/' + b.client + '/lib/client.js', 'new client source');
  const result = compareInstallations(a.root, b.root);
  assert.equal(result.candidate, '1.0.1');
  assert.ok(result.versions.includes('@deepseek-ai/dsh'));
  assert.deepEqual(result.changed, [
    'dsh-client-ui-test/lib/client.js',
    'dsh-client-ui-test/package.json#dsh.client',
  ]);
  assert.doesNotMatch(JSON.stringify(result), /new client source|new-service/);
  assert.match(result.validationError, /upstream client manifest: @deepseek-ai\/dsh-client-ui-test/);
  const {reviewPlan} = await import('../scripts/harness-qualification.mjs');
  const selectors = {missing: [], added: []};
  assert.equal(reviewPlan({...result, selectors}).blocked, true);
  // Changing the candidate's own override cannot bypass the trusted checkout.
  b.write('src/example-client/package.json', {name: b.client, dsh: {client: {inject: ['new-service']}}});
  assert.equal(compareInstallations(a.root, b.root).validationError, result.validationError);
});

test('watcher selects one newer version per channel, checks manual pins and rejects broken data', async () => {
  const {candidates} = await import('../scripts/harness-candidates.mjs');
  const versions = ['0.3.0', '0.4.0-alpha.2', '0.4.0-alpha.10', '0.4.0', '0.4.1'];
  assert.deepEqual(candidates('0.4.0-alpha.1', versions), ['0.4.1', '0.4.0-alpha.10']);
  const lines = [...versions, '0.4.0-rc.1', '0.4.1-alpha.1'];
  assert.deepEqual(candidates('0.4.0-alpha.1', lines),
    ['0.4.1', '0.4.1-alpha.1', '0.4.0-alpha.10']);
  assert.deepEqual(candidates('0.4.0-alpha.1', ['0.4.0-rc.1', '0.4.0-alpha.3']),
    ['0.4.0-rc.1', '0.4.0-alpha.3']);
  assert.deepEqual(candidates('0.4.1', versions), []);
  assert.deepEqual(candidates('0.4.1', versions, '0.4.1'), ['0.4.1']);
  assert.throws(() => candidates('0.4.1', []), /registry/);
  assert.throws(() => candidates('0.4.1', ['bad']), /registry/);
  for (const input of ['latest', 'v0.4.1', '1.2.3', '0.3.0; echo oops'])
    assert.throws(() => candidates('0.4.1', versions, input), /published version/);
});

test('candidate verification runs read-only without approving or publishing changes', () => {
  const {parse} = require('yaml');
  const file = path.join(__dirname, '../../.github/workflows/harness-watch.yml');
  const workflow = parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(workflow.permissions, {contents: 'read'});
  assert.ok(workflow.on.schedule.length);
  assert.ok(workflow.on.workflow_dispatch);
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.permissions, undefined);
    for (const step of job.steps) {
      if (step.uses?.startsWith('actions/checkout'))
        assert.equal(step.with['persist-credentials'], false);
      if (step.run)
        assert.doesNotMatch(step.run, /harness:review|npm publish|git push|\$\{\{.*inputs/);
    }
  }
});

test('candidate inspection detects renamed host classes without running client code', async (t) => {
  const {inspectSelectors} = await import('../scripts/harness-selectors.mjs');
  const {root, write} = installFixture(t);
  write('fixture.css', '.dsh-layout__frame .dsh-layout__handle, .dsh-layout__frame {}');
  write('node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js',
    'throw Error("never run"); /* pI_x6G_frame pI_x6G_handleNew */');
  const before = installFixture(t);
  before.write('node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js',
    '/* pI_x6G_frame pI_x6G_handle */');
  assert.deepEqual(inspectSelectors(root, {directory: root, baseline: before.root}), {
    added: ['dsh-client-ui-layout/pI_x6G_handleNew'],
    checked: 2,
    missing: ['dsh-client-ui-layout/pI_x6G_handle'],
  });
});

test('candidate review only recommends UI coverage and reports missing inputs', async () => {
  const {reviewPlan} = await import('../scripts/harness-qualification.mjs');
  const plan = reviewPlan({changed: ['theme'], versions: ['chat'], missing: [],
    selectors: {missing: ['sidebar/row'], added: ['settings-models/model']}});
  assert.deepEqual(plan, {
    blocked: true, stock: 'not-run', desktop: 'not-run',
    priorityUI: ['dsh-client-plugin', 'dsh-conversation-layout', 'sidebar-collapse', 'appearance', 'model-setup'],
  });
});

test('stock exceptions cannot bypass managed tests or qualify a different pin', async () => {
  const {qualify} = await import('../scripts/harness-qualification.mjs');
  const stock = {dsh: '0.4.0-alpha.1', cleanTree: true, promptIsolation: false, guard: true, workspaceStop: true};
  const calls = [];
  const run = (args, capture) => {
    calls.push(args);
    if (capture) return {status: 1, stdout: JSON.stringify(stock)};
  };
  const result = qualify(false, run);
  assert.equal(result.stock, 'requires-prompt-adapter');
  assert.equal(result.managed, 'passed');
  assert.equal(result.ui, 'not-run');
  assert.ok(calls.at(-1).includes('tests/harness-compat.test.js'));
  stock.dsh = '0.5.0';
  assert.equal(qualify(true, run).managed, 'not-run');
  stock.guard = false;
  assert.equal(qualify(false, run).stock, 'failed');
  assert.equal(qualify(true, () => { throw Error('invalid lock'); }).stock, 'not-run');
});

test('upgrade review collects all service and client conflicts without executing candidate code', async (t) => {
  const {upgradeReview} = await import('../scripts/harness-report.mjs');
  const a = installFixture(t), b = installFixture(t, '1.0.1');
  const lock = JSON.parse(fs.readFileSync(path.join(b.root, 'package-lock.json')));
  lock.packages['node_modules/@deepseek-ai/dsh'].dependencies = {
    '@deepseek-ai/cordis-plugin-timer': '1.0.0',
    '@deepseek-ai/cordis-plugin-group': '1.0.0',
  };
  lock.packages['node_modules/helper/node_modules/@deepseek-ai/cordis-plugin-group'] = {version:'1.0.0'};
  b.write('package-lock.json', lock);
  b.write('node_modules/' + b.client + '/package.json', {name:b.client, version:'1.0.1',
    dsh:{client:{inject:['new-service']}}});
  b.write(b.entry, 'throw Error("never execute a candidate")');
  const report = upgradeReview(a.root,b.root);
  assert.equal(report.review.blocked,true);
  assert.deepEqual(report.conflicts.development.map(row => row.kind), ['range','range','nested']);
  assert.deepEqual(report.clients[0].upstream.inject, ['new-service']);
  assert.equal(report.clients[0].file,'src/example-client/package.json');
  assert.equal(fs.readFileSync(path.join(b.root, b.entry),'utf8'), 'throw Error("never execute a candidate")');
});

test('adapter preview reports broken anchors without rewriting files', async (t) => {
  const {previewAdapters} = await import('../scripts/harness-adapters.mjs');
  const b = installFixture(t);
  const file = 'dsh-system-prompt/lib/index.js';
  const entry = 'node_modules/@deepseek-ai/' + file;
  b.write(entry, 'throw Error("untrusted")');
  const [row] = previewAdapters(b.root,new Set([file]));
  assert.equal(row.status,'blocked');
  assert.match(row.reason,/anchor/);
  assert.equal(fs.readFileSync(path.join(b.root,entry),'utf8'),'throw Error("untrusted")');
});
