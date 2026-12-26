const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  stageEngine,
  markRuntimeReady,
  managedRuntime,
  managedHistoryWorkspaces,
  readReceipt,
  runtimeDirectory,
} = require('../dsh-shell/setup/managed-runtime.cjs');
const {requireImage} = require('../dsh-shell/setup/docker-runtime.cjs');
const {runtimeImages} = require('../dsh-shell/setup/registry.cjs');
const {id: controller} = require('../dsh-shell/setup/controller.json');
const lock = require('../eda/orfs-lock.json');
const previous = {...lock, simulation_image_id: 'sha256:' + 'c'.repeat(64)};
const oldVersion = '0.0.1';
const {version} = require('../package.json');

function setup(t, platform) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-upgrade-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userData = path.join(base, 'data');
  const resources = path.join(base, 'resources');
  const engine = path.join(resources, 'eda-engine', 'desktop', 'eda');
  for (const file of require('../harness/engine-inventory.json')) {
    fs.mkdirSync(path.dirname(path.join(engine, file)), {recursive: true});
    fs.writeFileSync(path.join(engine, file), file);
  }
  const arch = platform === 'darwin' ? 'arm64' : 'x64';
  const endpoint = platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  const stage = (id, data) => {
    fs.writeFileSync(path.join(engine, 'orfs-lock.json'), JSON.stringify(data));
    return stageEngine(resources, userData, id);
  };
  const ready = (id, data) =>
    markRuntimeReady({
      version: id,
      userData,
      platform,
      arch,
      controller,
      endpoint,
      imageIds: {[data.image_id]: data.image_id},
      report: {
        passed: true,
        native_lvs: 'KLayout',
        image_id: data.image_id,
        simulation_image_id: data.simulation_image_id,
      },
    });
  const check = (id) =>
    managedRuntime({isPackaged: true, getVersion: () => id}, userData, platform, arch, resources);
  const receipt = (id) => readReceipt(runtimeDirectory(userData, id));
  const history = (workspace) => managedHistoryWorkspaces(userData, workspace, platform, arch);
  const old = stage(oldVersion, previous);
  ready(oldVersion, previous);
  // Simulate an installed, verified engine from the pre-Docker series.
  const legacy = receipt(oldVersion);
  for (const key of ['controller', 'endpoint', 'imageIds']) delete legacy[key];
  fs.writeFileSync(path.join(runtimeDirectory(userData, oldVersion), 'ready.json'), JSON.stringify(legacy));
  assert.equal(check(oldVersion), null);
  const evidence = path.join(old, 'desktop', 'eda', '.runtime', 'history');
  fs.mkdirSync(path.dirname(evidence), {recursive: true});
  fs.writeFileSync(evidence, 'preserve');
  return {old, evidence, stage, ready, check, receipt, history, endpoint, userData};
}

test('same-version Docker replacement keeps evidence and never commits a failed probe', async (t) => {
  const f = setup(t, 'win32');
  const before = f.receipt(oldVersion);
  assert.equal(f.stage(oldVersion, lock), f.old);
  assert.equal(f.check(oldVersion), null);
  const {ref, id} = runtimeImages(lock).find((item) => item.simulation);
  await assert.rejects(
    requireImage(async () => {
      throw Error('network unavailable');
    }, ref, id),
    /network/,
  );
  assert.throws(() => f.ready(oldVersion, previous), /probe/);
  assert.deepEqual(f.receipt(oldVersion), before);
  f.ready(oldVersion, lock);
  assert.equal(f.check(oldVersion).workspace, f.old);
  const receipt = f.receipt(oldVersion);
  assert.equal(receipt.identity.simulationImageId, lock.simulation_image_id);
  assert.equal(receipt.controller, controller);
  assert.equal(receipt.endpoint, f.endpoint);
  assert.equal(fs.readFileSync(f.evidence, 'utf8'), 'preserve');
});

for (const platform of ['win32', 'darwin', 'linux']) {
  test('Docker upgrade preserves verified prior workspaces on ' + platform, (t) => {
    const f = setup(t, platform);
    const oldReceipt = f.receipt(oldVersion);
    const current = f.stage(version, lock);
    f.ready(version, lock);
    assert.deepEqual(f.check(version), {workspace: current});
    assert.deepEqual(f.history(current), [f.old]);
    assert.deepEqual(f.receipt(oldVersion), oldReceipt);
    assert.equal(fs.readFileSync(f.evidence, 'utf8'), 'preserve');

    fs.writeFileSync(path.join(f.old, 'desktop', 'eda', 'orfs-lock.json'), '{}');
    assert.deepEqual(f.history(current), []);
    assert.equal(f.check(version).workspace, current);
  });
}

test('an old receipt cannot reactivate a retired image or a replaced controller', (t) => {
  const f = setup(t, 'win32');
  f.stage(version, lock);
  f.ready(version, lock);
  const receipt = f.receipt(version);
  const file = path.join(runtimeDirectory(f.userData, version), 'ready.json');
  for (const patch of [
    {retiredImages: [lock.image_id]},
    {retiredImages: [lock.simulation_image_id]},
    {controller: previous.simulation_image_id},
  ]) {
    fs.writeFileSync(file, JSON.stringify({...receipt, ...patch}));
    assert.equal(f.check(version), null);
  }
});
