// Pure-node tests for native conversation deletion (desktop/dsh-shell/session-store.cjs).
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {deleteSession,startupSessionIds,markDeletedSession}=require('../dsh-shell/session-store.cjs');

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
