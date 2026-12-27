require('../src/agent-host.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  engineIdentity,
  prepareEngineWorkspace,
  stageEngine,
  markRuntimeReady,
  managedRuntime,
  managedHistoryWorkspaces,
  readReceipt,
  runtimeDirectory,
} = require('../src/setup/managed-runtime.cjs');
const {requireImage} = require('../src/setup/docker-runtime.cjs');
const {runtimeImages} = require('../src/setup/registry.cjs');
const {id: controller} = require('../../engine/runner/controller.json');
const lock = require('../../engine/chipgo_engine/orfs-lock.json');
const previous = {...lock, simulation_image_id: 'sha256:' + 'c'.repeat(64)};
const oldVersion = '0.0.1';
const {version} = require('../package.json');

function setup(t, platform) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-upgrade-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userData = path.join(base, 'data');
  const resources = path.join(base, 'resources');
  const engine = path.join(resources, 'eda-engine', 'desktop', 'eda');
  for (const file of require('../../engine/runner/engine-inventory.json')) {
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

function engineFixture(t) {
  const {packagedEngine} = require('../../engine/runner/engine-release.cjs');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-engine-')));
  t.after(() => fs.rmSync(base,{recursive:true,force:true}));
  const resources = path.join(base,'resources'), userData = path.join(base,'instance');
  const source = path.join(resources,'eda-engine');
  for (const name of require('../../engine/runner/engine-inventory.json')) {
    const file = path.join(source,'desktop','eda',name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,name === 'orfs-lock.json' ? JSON.stringify(lock) : name);
  }
  const marker = path.join(resources,'eda-setup','engine-release.json');
  fs.mkdirSync(path.dirname(marker));
  function approve() {
    const ref = {...require('../../engine/runner/engine-version.json'), ...engineIdentity(source)};
    fs.writeFileSync(marker,JSON.stringify(ref));
    assert.deepEqual(packagedEngine(resources),ref);
    return ref;
  }
  const ready = engine => markRuntimeReady({userData,version,engine,controller,report:{
    passed:true,native_lvs:'KLayout',image_id:lock.image_id,simulation_image_id:lock.simulation_image_id,
  }});
  return {base,source,userData,resources,approve,ready};
}

test('the approved engine is immutable across shell upgrades and rejects replacement before staging', t => {
  const {engineRelease} = require('../../engine/runner/engine-release.cjs');
  const {source,userData,resources,approve,ready} = engineFixture(t);
  const first = approve();
  const script = path.join('desktop','eda','engine.py');
  fs.writeFileSync(path.join(source,script),'second');
  assert.throws(() => stageEngine(resources,userData,first),/ENGINE_ID/);
  assert.ok(!fs.existsSync(userData),'unapproved source must not be written');
  fs.writeFileSync(path.join(source,script),'engine.py');
  const firstDir = stageEngine(resources,userData,first);
  assert.equal(firstDir,engineRelease(userData,first));
  const workspace = prepareEngineWorkspace(userData,first);
  ready(first);
  const resolve = () => managedRuntime({isPackaged:true,getVersion:()=> '99.0.1'},userData,process.platform,process.arch,resources);
  assert.deepEqual(resolve(),{workspace});
  const evidence = path.join(workspace,'desktop','eda','.runtime','runs','old','evidence');
  fs.mkdirSync(path.dirname(evidence),{recursive:true});
  fs.writeFileSync(evidence,'first');
  fs.writeFileSync(path.join(source,script),'second');
  const second = approve();
  assert.equal(resolve(),null);
  assert.throws(() => stageEngine(resources,userData,first),/ENGINE_ID/);
  const secondDir = stageEngine(resources,userData,second);
  assert.notEqual(firstDir,secondDir);
  assert.equal(prepareEngineWorkspace(userData,second),workspace);
  ready(second);
  assert.deepEqual(resolve(),{workspace});
  assert.equal(fs.readFileSync(path.join(firstDir,script),'utf8'),'engine.py');
  assert.equal(fs.readFileSync(evidence,'utf8'),'first');
  fs.writeFileSync(path.join(secondDir,script),'tampered');
  assert.throws(() => stageEngine(resources,userData,second),/ENGINE_ID/);
  assert.equal(resolve(),null);
  assert.equal(fs.readFileSync(path.join(secondDir,script),'utf8'),'tampered');
});

test('restarting the host and switching engines preserves parked workers and their evidence', async t => {
  const {SessionStore} = await import('../../plugins/dsh/agent/src/state.mjs');
  const runs = await import('../../plugins/dsh/agent/src/runs.mjs');
  const {base,source,userData,resources,approve,ready} = engineFixture(t);
  const cwd = path.join(base,'project');
  fs.mkdirSync(cwd);
  function install(build) {
    fs.writeFileSync(path.join(source,'desktop/eda/harness_bridge.py'),`
import json, sys, pathlib
for line in sys.stdin:
    msg = json.loads(line)
    if msg['action'] == 'begin':
        job = pathlib.Path('desktop/eda/.runtime/runs') / msg['arguments']['tag']
        job.mkdir(parents=True)
        (job / 'marker').write_text('${build}')
    result = dict(state={'build':'${build}'}, parked=True, sha256='a'*64, restored=True, closed=True)
    print(json.dumps(dict(id=msg['id'],result=result)), flush=True)
`);
    const ref = approve();
    const dir = stageEngine(resources,userData,ref);
    const workspace = prepareEngineWorkspace(userData,ref);
    ready(ref);
    return {ref,dir,workspace};
  }
  const start = (session,tag,frozenEngineRunId=null) => runs.startRun(session,{tag,projectFolder:cwd,idleMs:700,frozenEngineRunId,
    begin:{tag,model_supervised:true,flowProfile:{runtime:'native',adapters:{},digest:'b'.repeat(64)}}});
  async function parked(session,id) {
    const until = Date.now()+10000;
    while (Date.now()<until) {
      const row = runs.readRun(session,id);
      if (runs.canResumeRun(row)) return row;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail('idle worker did not produce a checkpoint');
  }
  const old = install('first');
  const host = new SessionStore({workspace:old.workspace});
  const original = host.forSession('session-engine-test',cwd);
  const first = await start(original,'dsh-1000-a');
  host.dispose();
  const updated = install('second');
  const restart = new SessionStore({workspace:updated.workspace});
  const session = restart.forSession('session-engine-test',cwd);
  t.after(() => restart.dispose());
  assert.equal(session.currentRunId,first.runId);
  const firstRow = await parked(session,first.runId);
  assert.equal(firstRow.run.schema,1);
  assert.equal(firstRow.run.components.engineSha256,old.ref.sha256);
  assert.equal(firstRow.run.components.engineVersion,old.ref.version);
  assert.match(firstRow.run.components.supervisorSha256,/^[a-f0-9]{64}$/);
  assert.equal(firstRow.run.components.runSchema,1);
  assert.equal(firstRow.run.components.flowDigest,'b'.repeat(64));
  for (const key of ['imageId','simulationImageId','toolchainDigest','pdkDigest'])
    assert.equal(firstRow.run.components[key],null,key);
  const restored = await runs.resumeRun(session,first.runId);
  assert.equal(restored.state.engineState.build,'first');
  const second = await start(session,'dsh-2000-b');
  const secondRow = await parked(session,second.runId);
  assert.equal(secondRow.run.components.engineSha256,updated.ref.sha256);
  assert.equal(secondRow.state.engineState.build,'second');
  const marker = tag => fs.readFileSync(path.join(runs.engineRunDir(session.workspace,tag),'marker'),'utf8');
  assert.equal(marker(first.tag),'first');
  assert.equal(marker(second.tag),'second');
  await parked(session,first.runId);
  fs.unlinkSync(path.join(old.dir,'desktop/eda/engine.py'));
  await assert.rejects(runs.resumeRun(session,first.runId),/ENGINE_UNAVAILABLE/);
  assert.equal(runs.readRun(session,first.runId).state.engineState.build,'first');
  assert.equal(marker(first.tag),'first');
  // A pre-component record can be inspected, but a new run may not
  // silently claim the current release as the owner of its old snapshot.
  const legacyFiles = [secondRow.paths.runFile,secondRow.paths.configFile];
  const originals = legacyFiles.map(file=>fs.readFileSync(file,'utf8'));
  legacyFiles.forEach((file,index)=>{
    const record = JSON.parse(originals[index]);
    delete record.components;
    fs.writeFileSync(file,JSON.stringify(record));
  });
  await assert.rejects(start(session,'dsh-3000-c',second.runId),{code:'ENGINE_UNAVAILABLE'});
  assert.equal(runs.readRun(session,second.runId).state.engineState.build,'second');
  legacyFiles.forEach((file,index)=>fs.writeFileSync(file,originals[index]));
  fs.writeFileSync(path.join(secondRow.run.engineSnapshot,'harness_bridge.py'),'modified');
  await assert.rejects(runs.resumeRun(session,second.runId),/ENGINE_UNAVAILABLE/);
});

test('only the current instance can supply a historical release or runtime',async t => {
  const {selectEngine,runComponents} = await import('../../engine/runner/run-engine.mjs');
  const {source,userData,resources,approve,ready,base} = engineFixture(t);
  const technology = {pdk:'nangate45'};
  fs.writeFileSync(path.join(source,'desktop/eda/platforms/nangate45/lock.json'),'{}');
  const engine = approve();
  const dir = stageEngine(resources,userData,engine);
  const workspace = prepareEngineWorkspace(userData,engine);
  ready(engine);
  const selection = selectEngine(workspace);
  const begin = {flowProfile:{technology,digest:'d'.repeat(64)}};
  const pins = runComponents(selection,begin,1);
  assert.equal(pins.imageId,lock.image_id);
  assert.equal(pins.simulationImageId,lock.simulation_image_id);
  assert.match(pins.toolchainDigest,/^[0-9a-f]{64}$/);
  assert.match(pins.pdkDigest,/^[0-9a-f]{64}$/);
  const custom = runComponents(selection,{flowProfile:{technology,toolchain:{lock:previous}}},1);
  assert.equal(custom.imageId,pins.imageId);
  assert.notEqual(custom.simulationImageId,pins.simulationImageId);
  assert.notEqual(custom.toolchainDigest,pins.toolchainDigest);
  assert.equal(custom.pdkDigest,pins.pdkDigest);
  const other = path.join(base,'other-instance');
  const otherDir = stageEngine(resources,other,engine);
  const otherWorkspace = prepareEngineWorkspace(other,engine);
  assert.notEqual(otherWorkspace,workspace);
  assert.notEqual(otherDir,dir);
  fs.renameSync(dir,dir+'.hidden');
  assert.throws(() => selectEngine(workspace,pins),/ENGINE_UNAVAILABLE/);
  fs.symlinkSync(otherDir,dir,'junction');
  assert.throws(() => selectEngine(workspace,pins),/ENGINE_UNAVAILABLE/);
  fs.unlinkSync(dir);
  fs.renameSync(dir+'.hidden',dir);
  const runtime = root => path.join(root,'desktop/eda/.runtime');
  fs.mkdirSync(runtime(otherWorkspace));
  fs.symlinkSync(runtime(otherWorkspace),runtime(workspace),'junction');
  assert.equal(managedRuntime({isPackaged:true,getVersion:()=>version},userData,process.platform,process.arch,resources),null);
});

test('first managed upgrade fences legacy conversations instead of creating empty replacement state',async t=>{
  const {SessionStore} = await import('../../plugins/dsh/agent/src/state.mjs');
  const {createApiAdapter} = await import('../../plugins/dsh/agent/src/api-host.mjs');
  const {base,resources,userData,approve,ready} = engineFixture(t);
  const cwd = path.join(base,'project');
  fs.mkdirSync(cwd);
  const old = stageEngine(resources,userData,oldVersion);
  markRuntimeReady({userData,version:oldVersion,controller,report:{
    passed:true,native_lvs:'KLayout',image_id:lock.image_id,simulation_image_id:lock.simulation_image_id,
  }});
  const sessionId = 'session-legacy-upgrade';
  const original = new SessionStore({workspace:old});
  const session = original.forSession(sessionId,cwd);
  const runId = 'run-1000-legacy';
  fs.mkdirSync(session.runDir(runId));
  fs.writeFileSync(path.join(session.runDir(runId),'run.json'),JSON.stringify({runId,sessionId,workspace:old,tag:'dsh-1000-a'}));
  fs.writeFileSync(path.join(session.taskDir,'task.json'),JSON.stringify({id:'confirmed'}));
  session.persist({currentRunId:runId});
  original.dispose();
  const existing = fs.readFileSync(session.sessionFile,'utf8');
  const engine = approve();
  stageEngine(resources,userData,engine);
  const workspace = prepareEngineWorkspace(userData,engine);
  ready(engine);
  const destination = path.join(workspace,'desktop/eda/.runtime/dsh',sessionId);
  const store = new SessionStore({workspace});
  const api = createApiAdapter({ctx:{agents:{get:()=>({session:{header:{cwd}}})},workspaceRegistry:{archivedSessionIds:[]}},store});
  for (const code of ['LEGACY_SESSION_READ_ONLY','LEGACY_ENGINE_UNAVAILABLE']) {
    if (code==='LEGACY_ENGINE_UNAVAILABLE') fs.unlinkSync(path.join(old,'desktop/eda/engine.py'));
    assert.throws(()=>store.forSession(sessionId,cwd),{code});
    await assert.rejects(api.session(sessionId),{code});
    assert.ok(!fs.existsSync(destination));
    assert.equal(fs.readFileSync(session.sessionFile,'utf8'),existing);
  }
  assert.equal(store.forSession('session-new-upgrade',cwd).workspace,workspace);
  store.dispose();
});
