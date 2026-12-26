const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {readHistoryRoots, sessionEvidenceWorkspace} = require('../src/workbench-evidence.cjs');
const {createWorkbenchProjection} = require('../../plugins/dsh/agent/src/workbench-projection.cjs');
const {restoreWorkbenchSession,restoreManagedHistory} = require('../src/restore-workbench-session.cjs');

test('a completed session keeps its task and run after switching source checkouts', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-evidence-'));
  const oldRoot = path.join(base, 'previous'), newRoot = path.join(base, 'current');
  const sessionId = 'session-completed-evidence', cwd = path.join(base, 'design');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify(value));
  };
  for (const root of [oldRoot, newRoot]) {
    write(path.join(root, 'desktop/eda/engine.py'), {});
    fs.mkdirSync(path.join(root, 'desktop/eda/.runtime'), {recursive: true});
  }
  const stateDir = path.join(oldRoot, 'desktop/eda/.runtime/dsh', sessionId);
  write(path.join(stateDir, 'session.json'), {sessionId, workspace:oldRoot, cwd, currentRunId:'run-finished'});
  write(path.join(stateDir, 'task/task.json'), {schema:1, sourceFolder:cwd, status:'confirmed', version:1});
  write(path.join(stateDir, 'runs/run-finished/run.json'), {runId:'run-finished', sessionId, tag:'dsh-finished'});
  const reader = createWorkbenchProjection();
  t.after(() => {reader.close();fs.rmSync(base, {recursive:true, force:true});});
  for (const status of ['running', 'completed']) {
    write(path.join(stateDir, 'runs/run-finished/state.json'), {status});
    const workspace = sessionEvidenceWorkspace({workspace:newRoot, candidates:[oldRoot], sessionId, cwd});
    assert.equal(workspace, fs.realpathSync(oldRoot));
    const model = await reader.read(workspace, {sessionId, cwd});
    assert.equal(model.sessions[0].currentRunId, 'run-finished');
    assert.equal(model.runs[0].id, 'run-finished');
  }
  assert.equal(sessionEvidenceWorkspace({workspace:newRoot, candidates:[oldRoot], sessionId:'completed-evidence', cwd}), fs.realpathSync(oldRoot));
  assert.equal(sessionEvidenceWorkspace({workspace:newRoot, candidates:[oldRoot], sessionId, cwd:path.join(base,'another-design')}), newRoot);
  assert.equal(sessionEvidenceWorkspace({workspace:newRoot, candidates:[oldRoot], sessionId:'session-another-design', cwd}), newRoot);
  // An explicitly confirmed task in the new checkout owns the current view.
  const newState = path.join(newRoot, 'desktop/eda/.runtime/dsh', sessionId);
  write(path.join(newState, 'session.json'), {sessionId, workspace:newRoot, cwd});
  write(path.join(newState, 'task/task.json'), {status:'confirmed'});
  const registry = path.join(base, 'workbench-evidence-roots.json');
  write(registry, [oldRoot, '../untrusted']);
  const scope = {workspace:newRoot, candidates:readHistoryRoots(registry), sessionId, cwd};
  assert.equal(sessionEvidenceWorkspace(scope), fs.realpathSync(oldRoot), 'a new task stub cannot hide the original run');
  write(path.join(stateDir, 'session.json'), {sessionId, workspace:oldRoot, cwd, currentRunId:null});
  assert.equal(sessionEvidenceWorkspace(scope), fs.realpathSync(oldRoot), 'the run remains discoverable when the current pointer is cleared');
  write(path.join(newState, 'runs/run-new/run.json'), {runId:'run-new', sessionId, workspace:newRoot, cwd});
  assert.equal(sessionEvidenceWorkspace(scope), fs.realpathSync(newRoot), 'native runs retain precedence');
  assert.equal(sessionEvidenceWorkspace({...scope, detailRunId:'run-finished'}), fs.realpathSync(oldRoot));
  write(path.join(stateDir, 'runs/run-finished/run.json'), {runId:'run-finished', sessionId:'session-other', tag:'dsh-finished'});
  assert.equal(sessionEvidenceWorkspace({...scope, detailRunId:'run-finished'}), fs.realpathSync(newRoot), 'foreign evidence cannot resolve the request');
});

test('restoration publishes complete evidence, preserves originals and rejects live runs', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-restore-'));
  t.after(() => fs.rmSync(base, {recursive:true, force:true}));
  const sourceWorkspace = path.join(base, 'previous'), workspace = path.join(base, 'current');
  const sessionId = 'session-restore-evidence', cwd = path.join(base,'design');
  const runtime = root => path.join(root, 'desktop/eda/.runtime');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, JSON.stringify(value));
  };
  fs.mkdirSync(runtime(workspace), {recursive:true});
  const session = path.join(runtime(sourceWorkspace),'dsh',sessionId);
  const record = {sessionId, workspace:sourceWorkspace, cwd, currentRunId:'run-restore'};
  write(path.join(session,'session.json'), record);
  write(path.join(session,'task/task.json'), {sourceFolder:cwd,workFolder:path.join(session,'task/work-v1'),requirementHash:'original'});
  write(path.join(session,'runs/run-restore/run.json'), {sessionId,workspace:sourceWorkspace,tag:'dsh-restore',runId:'run-restore'});
  const stateFile = path.join(session,'runs/run-restore/state.json');
  write(stateFile, {status:'running'});
  const verdict = path.join(runtime(sourceWorkspace),'runs/dsh-restore/attempt-01/verdict.json');
  write(verdict, {passed:true,result_status:'PASS_WITH_LIMITATIONS',acceptance_id:'original-acceptance'});
  const args = {workspace,sourceWorkspace,sessionId,cwd};
  await assert.rejects(restoreWorkbenchSession(args), /terminal runs/);
  assert.equal(fs.existsSync(path.join(runtime(workspace),'dsh',sessionId)), false);
  write(stateFile, {status:'completed',supervisorPid:null});
  const transactionId = 'a122c1ef-5be3-4625-bccd-a3df6146f099';
  write(path.join(runtime(workspace),'.restore-' + sessionId + '.lock'), {
    pid:-1, transactionId, sourceWorkspace, sessionId, tags:['dsh-restore'],
  });
  write(path.join(runtime(workspace),'.restore-' + transactionId,'partial.json'), {});
  write(path.join(runtime(workspace),'runs/dsh-restore/workbench-restoration.json'), {transactionId});
  write(path.join(runtime(workspace),'runs/unrelated/keep.json'), {untouched:true});
  const result = await restoreWorkbenchSession(args);
  assert.equal(result.ok, true);
  assert.equal(result.runs, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session,'session.json'))), record);
  assert.deepEqual(fs.readFileSync(path.join(runtime(workspace),'runs/dsh-restore/attempt-01/verdict.json')), fs.readFileSync(verdict));
  const restored = path.join(runtime(workspace),'dsh',sessionId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(restored,'session.json'))).workspace, fs.realpathSync(workspace));
  const task = JSON.parse(fs.readFileSync(path.join(restored,'task/task.json')));
  assert.equal(task.workFolder, path.join(restored,'task/work-v1'));
  assert.equal(task.requirementHash, 'original');
  assert.equal(fs.existsSync(path.join(runtime(workspace),'runs/unrelated/keep.json')), true);
  assert.equal((await restoreWorkbenchSession(args)).alreadyRestored, true);
  assert.equal(fs.readdirSync(runtime(workspace)).some(name => name.startsWith('.restore-')), false);
});

test('managed upgrades rebase past runs into the new version and retain current session state', async t => {
  const {stageEngine,markRuntimeReady,managedHistoryWorkspaces} = require('../src/setup/managed-runtime.cjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-upgrade-evidence-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const resources=path.join(base,'resources'), userData=path.join(base,'profile'), dshHome=path.join(userData,'dsh-home');
  const write = (file,value) => {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(value));
  };
  const image = 'sha256:'+'1'.repeat(64), sim = 'sha256:'+'2'.repeat(64);
  for (const name of require('../../engine/runner/engine-inventory.json'))
    write(path.join(resources,'eda-engine','desktop','eda',name),{});
  write(path.join(resources,'eda-engine','desktop','eda','orfs-lock.json'),{image_id:image,simulation_image_id:sim});
  const version = version => {
    const root = fs.realpathSync(stageEngine(resources,userData,version));
    fs.mkdirSync(path.join(root,'desktop','eda','.runtime'),{recursive:true});
    markRuntimeReady({version,userData,controller:require('../../engine/runner/controller.json').id,report:{passed:true,image_id:image,simulation_image_id:sim,native_lvs:'KLayout'}});
    return root;
  };
  const old = version('1.10.11'), current = version('1.10.12');
  version('1.10.13');
  const roots = managedHistoryWorkspaces(userData,current);
  assert.deepEqual(roots,[old]);
  const sessionId='session-design_a-upgrade', cwd=path.join(userData,'DesignA');
  const runtime = root => path.join(root,'desktop','eda','.runtime');
  const state = root => path.join(runtime(root),'dsh',sessionId);
  const evidence = (root,tag) => path.join(runtime(root),'runs',tag,'attempt-01','verdict.json');
  const recordRun = (root,id,tag,status) => {
    const dir=path.join(state(root),'runs',id);
    write(path.join(dir,'run.json'),{sessionId,runId:id,tag,workspace:root,cwd});
    write(path.join(dir,'state.json'),{status});
  };
  write(path.join(dshHome,'sessions','pico',sessionId,'chat.json'),{});
  write(path.join(state(old),'session.json'),{sessionId,workspace:old,cwd,currentRunId:'run-before'});
  recordRun(old,'run-before','dsh-before','completed');
  recordRun(old,'run-live','dsh-live','running');
  write(evidence(old,'dsh-before'),{result_status:'PASS',passed:true});
  write(path.join(state(current),'session.json'),{sessionId,workspace:current,cwd});
  write(path.join(state(current),'environment-check.json'),{current:true});
  const onError=(_id,error)=>assert.fail(error.message);
  await restoreManagedHistory(current,roots,dshHome,onError);
  const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(read(path.join(state(current),'session.json')).currentRunId,'run-before');
  assert.equal(read(path.join(state(current),'runs/run-before/run.json')).workspace,current);
  assert.deepEqual(read(path.join(state(current),'environment-check.json')),{current:true});
  assert.deepEqual(fs.readFileSync(evidence(current,'dsh-before')),fs.readFileSync(evidence(old,'dsh-before')));
  assert.equal(fs.existsSync(path.join(state(current),'runs/run-live')),false);
  recordRun(current,'run-current','dsh-current','completed');
  write(path.join(state(current),'session.json'),{sessionId,workspace:current,cwd,currentRunId:'run-current'});
  recordRun(old,'run-earlier','dsh-earlier','completed');
  write(evidence(old,'dsh-earlier'),{result_status:'FAIL',passed:false});
  await restoreManagedHistory(current,roots,dshHome,onError);
  assert.equal(read(path.join(state(current),'session.json')).currentRunId,'run-current');
  assert.deepEqual(fs.readFileSync(evidence(current,'dsh-earlier')),fs.readFileSync(evidence(old,'dsh-earlier')));
  const marker = path.join(state(current),'workbench-restoration.json');
  const originalMarker = fs.readFileSync(marker);
  await restoreManagedHistory(current,roots,dshHome,onError);
  assert.deepEqual(fs.readFileSync(marker),originalMarker);

  const privateEngine = version('1.10.18');
  const priorEngine = version('1.10.17');
  const previousPrivate = version('1.10.16');
  const earlierPrivate = version('1.10.15');
  version('1.10.19');
  const publicEngine = version('0.0.1');
  assert.deepEqual(managedHistoryWorkspaces(userData,publicEngine),[privateEngine,priorEngine,previousPrivate,earlierPrivate]);
  write(path.join(state(privateEngine),'session.json'),{sessionId,workspace:privateEngine,cwd,currentRunId:'run-private'});
  recordRun(privateEngine,'run-private','dsh-private','completed');
  write(evidence(privateEngine,'dsh-private'),{result_status:'PASS',passed:true});
  write(path.join(state(earlierPrivate),'session.json'),{sessionId,workspace:earlierPrivate,cwd,currentRunId:'run-legacy'});
  recordRun(earlierPrivate,'run-legacy','dsh-legacy','completed');
  write(evidence(earlierPrivate,'dsh-legacy'),{result_status:'PASS',passed:true});
  await restoreManagedHistory(publicEngine,managedHistoryWorkspaces(userData,publicEngine),dshHome,onError);
  assert.equal(read(path.join(state(publicEngine),'session.json')).currentRunId,'run-private');
  assert.deepEqual(read(evidence(publicEngine,'dsh-private')),read(evidence(privateEngine,'dsh-private')));
  assert.deepEqual(read(evidence(publicEngine,'dsh-legacy')),read(evidence(earlierPrivate,'dsh-legacy')));
});
