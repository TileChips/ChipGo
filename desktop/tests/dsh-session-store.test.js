// Pure-node tests for native conversation deletion (desktop/src/session-store.cjs).
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {deleteSession,startupSessionIds,markDeletedSession}=require('../src/session-store.cjs');

const tmp=prefix=>fs.mkdtempSync(path.join(os.tmpdir(),prefix));
const rm=dir=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
const SESSION_A='session-00000000-0000-4000-8000-00000000000a';
const SESSION_B='session-00000000-0000-4000-8000-00000000000b';

function seedSession(dshHome, projectKey, sessionId, body='session') {
  const dir=path.join(dshHome,'sessions',projectKey,sessionId);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'session.v4.jsonl.zstd'),body);
  return dir;
}

test('startup restores only existing registered sessions and excludes deleted or archived history',()=>{
  const dir=tmp('eda-startup-selection-');
  try{
    const home=path.join(dir,'dsh-home');
    seedSession(home,'d1',SESSION_A);seedSession(home,'d1',SESSION_B);
    fs.mkdirSync(path.join(home,'storages'),{recursive:true});
    const registry={global:{workspaceIds:['d1'],archivedSessionIds:[]},tables:{workspaces:{d1:{sessionIds:[SESSION_A,SESSION_B,SESSION_A,'session-missing-00000000']}}}};
    const file=path.join(home,'storages','workspace.json');
    fs.writeFileSync(file,JSON.stringify(registry));
    assert.deepEqual(startupSessionIds(home),[SESSION_A,SESSION_B]);
    markDeletedSession(home,SESSION_A);
    assert.deepEqual(startupSessionIds(home),[SESSION_B]);
    registry.global.archivedSessionIds=[SESSION_B];fs.writeFileSync(file,JSON.stringify(registry));
    assert.deepEqual(startupSessionIds(home),[]);
    assert.deepEqual(startupSessionIds(path.join(dir,'missing')),[]);
  } finally{rm(dir);}
});

test('deleteSession removes exactly the requested Session and leaves its neighbours intact', () => {
  const dir=tmp('eda-session-delete-');
  try {
    const home=path.join(dir,'dsh-home');
    const target=seedSession(home,'--D-Project-Demo--',SESSION_A,'a');
    const other=seedSession(home,'--D-Project-Demo--',SESSION_B,'b');
    const result=deleteSession({dshHome:home,sessionId:SESSION_A});
    assert.deepEqual(result,{ok:true,removedSessionId:SESSION_A,removed:1});
    assert.equal(fs.existsSync(target),false);
    assert.equal(fs.existsSync(other),true);
    assert.equal(fs.existsSync(path.join(home,'eda-agent-api','deleted-sessions',SESSION_A+'.json')),true);
    // A second delete reports not-found instead of inventing success.
    assert.deepEqual(deleteSession({dshHome:home,sessionId:SESSION_A}),{ok:false,code:'session-not-found',message:'未找到该对话的本地记录'});
  } finally {rm(dir);}
});

test('deleteSession rejects traversal-shaped ids and non-Session values without touching disk', () => {
  const dir=tmp('eda-session-delete-invalid-');
  try {
    const home=path.join(dir,'dsh-home');
    const target=seedSession(home,'--D-Project-Demo--',SESSION_A);
    for (const bad of ['', '../'+SESSION_A, SESSION_A+'/..', 'C:\\Windows', null, 42]) {
      const result=deleteSession({dshHome:home,sessionId:bad});
      assert.equal(result.ok,false);
      assert.equal(result.code,'invalid-session-id');
    }
    assert.equal(deleteSession({dshHome:home,sessionId:'session-11bc1fe8'}).code,'session-not-found');
    assert.equal(fs.existsSync(target),true);
  } finally {rm(dir);}
});

test('deleteSession refuses to escape a missing or invalid sessions root', () => {
  const dir=tmp('eda-session-delete-root-');
  try {
    assert.equal(deleteSession({dshHome:path.join(dir,'missing'),sessionId:SESSION_A}).code,'sessions-root-missing');
    assert.equal(deleteSession({dshHome:dir,sessionId:SESSION_A}).code,'sessions-root-missing');
    assert.equal(deleteSession({dshHome:'relative-dsh-home',sessionId:SESSION_A}).code,'invalid-dsh-home');
  } finally {rm(dir);}
});

test('deleteSession supports a no-cwd Session stored directly under the root', () => {
  const dir=tmp('eda-session-delete-nocwd-');
  try {
    const home=path.join(dir,'dsh-home');
    const target=path.join(home,'sessions',SESSION_A);
    fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'session.v4.jsonl.zstd'),'x');
    const result=deleteSession({dshHome:home,sessionId:SESSION_A});
    assert.equal(result.ok,true);
    assert.equal(fs.existsSync(target),false);
  } finally {rm(dir);}
});

test('deleteSession removes orphan bare-UUID sessions and stale catalog references', () => {
  const dir=tmp('eda-session-delete-orphan-');
  try {
    const home=path.join(dir,'dsh-home');
    const bare='00000000-0000-4000-8000-00000000000c';
    const target=seedSession(home,'--D-Project-Demo--',bare,'orphan');
    const cacheDir=path.join(home,'storages','session_projcache','sessions');
    fs.mkdirSync(cacheDir,{recursive:true});
    fs.writeFileSync(path.join(cacheDir,`session-${bare}.json`),'cache');
    const workspaceFile=path.join(home,'storages','workspace.json');
    fs.mkdirSync(path.dirname(workspaceFile),{recursive:true});
    fs.writeFileSync(workspaceFile,JSON.stringify({global:{archivedSessionIds:[`session-${bare}`],pinnedSessionIds:[bare]},tables:{workspaces:{w:{sessionIds:[bare,SESSION_B]}}}}));
    const result=deleteSession({dshHome:home,sessionId:bare});
    assert.equal(result.ok,true);
    assert.equal(fs.existsSync(target),false);
    assert.equal(fs.existsSync(path.join(cacheDir,`session-${bare}.json`)),false);
    const workspace=JSON.parse(fs.readFileSync(workspaceFile,'utf8'));
    assert.deepEqual(workspace.global.archivedSessionIds,[]);
    assert.deepEqual(workspace.global.pinnedSessionIds,[]);
    assert.deepEqual(workspace.tables.workspaces.w.sessionIds,[SESSION_B]);
  } finally {rm(dir);}
});

test('deleteSession reports ambiguity instead of guessing between duplicate Session ids', () => {
  const dir=tmp('eda-session-delete-dup-');
  try {
    const home=path.join(dir,'dsh-home');
    seedSession(home,'--D-Project-One--',SESSION_A);
    seedSession(home,'--D-Project-Two--',SESSION_A);
    const result=deleteSession({dshHome:home,sessionId:SESSION_A});
    assert.equal(result.ok,false);
    assert.equal(result.code,'session-ambiguous');
  } finally {rm(dir);}
});

const {openActivation} = require('../src/runtime/activation.cjs');

function upgrade(t) {
  const root = tmp('chipgo-upgrade-');
  const home = path.join(root, 'dsh-home');
  const workspace = 'eda-environment/workspace/desktop/eda/.runtime/dsh/owner';
  const options = {initialActive:'A', verify:id => ['A','B','C'].includes(id)};
  const store = openActivation(root, options);
  let active = store;
  function reopen() {
    active.close();
    active = openActivation(root, options);
    return active;
  }
  t.after(() => { active.close(); rm(root); });
  store.stage('B');
  function write(name, value) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, value);
  }
  const read = (...names) => fs.readFileSync(path.join(root, ...names), 'utf8');
  return {root, home, workspace, reopen, store, write, read};
}

test('trial restores both DSH and managed Core data while leaving run evidence and API identity in place', t => {
  const {root,home,workspace,store,write,read} = upgrade(t);
  const session = seedSession(home,'d1',SESSION_A,'a');
  const restored = [
    'settings.json', 'dsh-home/cordis.patch.yml', 'dsh-home/profiles/eda-studio/cordis.patch.yml',
    'dsh-home/storages/workspace.json', path.relative(root, path.join(session,'session.v4.jsonl.zstd')),
    workspace + '/session.json', workspace + '/task/design-state/v1/state.sqlite',
  ];
  const excluded = [
    'dsh-home/profiles/eda-studio/node_modules/plugin/config.json',
    'dsh-home/eda-agent-api/connection.json', 'dsh-home/credentials.json',
    workspace + '/runs/r1/run.json', workspace + '/trace/result.json',
    workspace + '/admissions/test/report.json',
    workspace + '/task/versions/v1/definition.json', workspace + '/task/work-v1/source.sv',
  ];
  for (const file of [...restored, ...excluded]) write(file, 'A');
  const excludedInodes = excluded.map(file => fs.statSync(path.join(root,file)).ino);
  const trial = store.begin();
  const snapshot = path.join(root,'activation-snapshots',trial.snapshot);
  for (const file of excluded) assert.equal(fs.existsSync(path.join(snapshot,file)),false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(snapshot).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(snapshot,'settings.json')).mode & 0o077, 0);
  }
  for (const file of [...restored, ...excluded]) write(file, 'B');
  const newSession = seedSession(home,'d1',SESSION_B,'new');
  fs.unlinkSync(path.join(root,restored[0]));
  const recovered = store.recover('client error');
  assert.equal(recovered.phase, 'idle');
  assert.equal(recovered.reason, 'client error');
  for (const file of restored) assert.equal(read(file), 'A', file);
  for (const file of excluded) assert.equal(read(file), 'B', file);
  assert.deepEqual(excluded.map(file => fs.statSync(path.join(root,file)).ino), excludedInodes);
  assert.equal(fs.existsSync(newSession),false);
  assert.equal(read('activation-snapshots', recovered.archive, path.relative(root,newSession), 'session.v4.jsonl.zstd'), 'new');
});

test('a linked profile or ancestor, hardlink or unapproved path cannot import foreign history', t => {
  const {root,home,store} = upgrade(t);
  const outside = tmp('outside-activation-');
  t.after(() => rm(outside));
  const foreign = path.join(outside,'data');
  fs.writeFileSync(foreign,'other');
  for (const entry of [outside, '../outside', 'dsh-home/../settings.json', 'dsh-home/eda-agent-api']) {
    assert.throws(() => store.begin([entry]), /UNSAFE/);
  }
  fs.symlinkSync(outside, home, 'junction');
  assert.throws(() => store.begin(), /UNSAFE/);
  fs.unlinkSync(home);
  fs.linkSync(foreign, path.join(root, 'settings.json'));
  assert.throws(() => store.begin(), /UNSAFE/);
  assert.equal(store.state.phase, 'staged');
  assert.equal(fs.readFileSync(foreign,'utf8'), 'other');
});

test('tampered rollback data enters persistent read-only diagnostics without retrying a migration', t => {
  const {reopen,store,write,read} = upgrade(t);
  write('settings.json','A');
  const trial = store.begin();
  write('settings.json','B');
  const backup = path.join('activation-snapshots',trial.snapshot,'settings.json');
  write(backup,'tampered');
  assert.throws(() => store.healthy(), /SNAPSHOT_CHANGED/);
  assert.equal(store.recover('broken').phase,'diagnostic');
  assert.equal(read('settings.json'),'B');
  store.close();
  write(backup,'A');
  const again = reopen();
  assert.equal(again.state.phase,'diagnostic');
  assert.throws(() => again.stage('C'), /DIAGNOSTIC/);
  assert.equal(read('settings.json'),'B');
});

test('a closed Core database and event journal agree after an interrupted upgrade', t => {
  const {DatabaseSync} = require('node:sqlite');
  const {root,workspace,store,reopen,write,read} = upgrade(t);
  const dir = workspace + '/task/design-state/v2';
  const events = dir + '/events.jsonl';
  write(events,'{"seq":1}\n');
  const file = path.join(root,dir,'state.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE events(seq INTEGER); INSERT INTO events VALUES (1)');
  old.close();
  store.begin();
  const trial = new DatabaseSync(file);
  trial.exec('ALTER TABLE events RENAME TO events_new');
  trial.close();
  write(events,'{"seq":2}\n');
  const recovered = reopen();
  assert.equal(recovered.state.active,'A');
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('SELECT seq FROM events').get().seq, 1);
    assert.equal(read(events),'{"seq":1}\n');
  } finally { db.close(); }
});

for (const readable of [false, true]) {
  test('manual rollback archives post-upgrade sessions and ' + (readable ? 'retains compatible writes' : 'stops on incompatible history'), t => {
    const {home,reopen,store,root,read} = upgrade(t);
    const old = seedSession(home,'d1',SESSION_A,'old');
    const snapshot = store.begin().snapshot;
    store.healthy();
    const added = seedSession(home,'d1',SESSION_B,'new');
    const oldFile = path.relative(root, path.join(old,'session.v4.jsonl.zstd'));
    const addedFile = path.relative(root, path.join(added,'session.v4.jsonl.zstd'));
    const again = reopen();
    let checked;
    const next = again.rollback(({archive}) => {
      checked = read('activation-snapshots',archive,addedFile);
      return readable;
    });
    assert.equal(checked, 'new');
    assert.equal(next.phase, readable ? 'idle' : 'diagnostic');
    assert.equal(next.active, readable ? 'A' : 'B');
    assert.equal(read('activation-snapshots',snapshot,oldFile), 'old');
    assert.equal(read(addedFile), 'new');
  });
}

test('bulk history snapshots restore nested receipts, empty files and directories after interruption', t => {
  const {root,workspace,store,write,read,reopen} = upgrade(t);
  const folder = workspace + '/task/cost/v1';
  for (let i=0;i<140;i++) write(folder + '/' + i + '.json', String(i));
  write(workspace + '/operations/one/result.json','');
  fs.mkdirSync(path.join(root,workspace,'empty'));
  const trial = store.begin();
  assert.equal(fs.existsSync(path.join(root,'activation-snapshots',trial.snapshot,'task-history.sqlite')),true);
  write(folder + '/7.json','changed');
  write(folder + '/new.json','new');
  fs.rmSync(path.join(root,workspace,'operations'),{recursive:true});
  fs.rmdirSync(path.join(root,workspace,'empty'));
  assert.equal(reopen().state.phase,'idle');
  for (let i=0;i<140;i++) assert.equal(read(folder,i+'.json'),String(i));
  assert.equal(read(workspace,'operations/one/result.json'),'');
  assert.equal(fs.statSync(path.join(root,workspace,'empty')).isDirectory(),true);
  assert.equal(fs.existsSync(path.join(root,folder,'new.json')),false);
});

test('a damaged bulk history snapshot cannot replace live data', t => {
  const {root,workspace,store,write,read} = upgrade(t);
  for(let i=0;i<134;i++) write(workspace+'/operations/'+i+'/operation.json',String(i));
  const trial=store.begin();
  const backup=path.join(root,'activation-snapshots',trial.snapshot,'task-history.sqlite');
  const db=new (require('node:sqlite').DatabaseSync)(backup);
  try { db.exec("UPDATE files SET data=x'00' WHERE data IS NOT NULL"); } finally { db.close(); }
  write(workspace+'/task/task.json','retain');
  assert.throws(()=>store.healthy(),/SNAPSHOT_CHANGED/);
  assert.equal(store.recover().phase,'diagnostic');
  assert.equal(read(workspace,'task/task.json'),'retain');
});
