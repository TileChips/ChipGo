const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('listed design text previews include YAML and reject traversal, secrets, binary and escaped links',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-input-preview-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {readDesignInput}=require('../../plugins/dsh/shared/project-files.cjs');
  const project=path.join(root,'project');fs.mkdirSync(project);
  fs.writeFileSync(path.join(project,'info.yaml'),'name: 芯片\nclock: 20\n');
  fs.writeFileSync(path.join(project,'.env'),'SECRET');
  fs.writeFileSync(path.join(project,'binary.v'),Buffer.from([0,1,2]));
  fs.writeFileSync(path.join(root,'outside.yaml'),'OUTSIDE');
  const result=readDesignInput({cwd:project,path:'info.yaml'});
  assert.equal(result.ok,true);assert.match(result.value.text,/芯片/);assert.equal(result.value.truncated,false);
  for(const file of ['../outside.yaml','.env','binary.v',path.join(root,'outside.yaml')])assert.equal(readDesignInput({cwd:project,path:file}).ok,false,file);
  const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'escape.yaml'),'OUTSIDE');
  fs.symlinkSync(outside,path.join(project,'linked'),process.platform==='win32'?'junction':'dir');
  assert.equal(readDesignInput({cwd:project,path:'linked/escape.yaml'}).ok,false);
  fs.writeFileSync(path.join(project,'large.sv'),'// 中文\n'.repeat(50000));
  const large=readDesignInput({cwd:project,path:'large.sv'});
  assert.equal(large.ok,true);assert.equal(large.value.truncated,true);assert.ok(large.value.bytesRead<=256*1024);
});

test('critical paths group setup and hold, place worst finite slack first, and retain duplicate evidence',async()=>{
  const {prioritizedTimingPaths,timingReportLabel}=await import('../../plugins/dsh/workbench/src/physical-locations.mjs');
  const pathRow=(type,slack,reportPath)=>({type,slack,startpoint:'a',endpoint:'b',corner:'tt',reportPath});
  const rows=[pathRow('max',13,'attempt-01/54-openroad-sta/checks.rpt'),pathRow('min',.2,'hold.rpt'),pathRow('max',-1,'a.rpt'),pathRow('max',-1,'b.rpt'),pathRow('min',null,'missing.rpt')];
  const result=prioritizedTimingPaths(rows);
  assert.deepEqual(result.map(row=>[row.type,row.slack]),[['max',-1],['max',13],['min',.2],['min',null]]);
  assert.deepEqual(result[0].reportPaths,['a.rpt','b.rpt']);assert.equal(rows[0].slack,13);
  assert.equal(timingReportLabel(rows[0].reportPath),'54-openroad-sta / checks.rpt');
});

test('scoped projections retain same-project sessions and bindings, exclude unrelated evidence and remain fresh',async t=>{
  const {buildClientState}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'eda-scoped-projection-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const write=(relative,value)=>{const file=path.join(workspace,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
  const project=path.join(workspace,'chip'),other=path.join(workspace,'unrelated');
  for(const [key,cwd] of [['session-a',project],['session-b',project],['session-c',other]]){
    write(`desktop/eda/.runtime/dsh/${key}/session.json`,{sessionId:key,cwd});
    write(`desktop/eda/.runtime/dsh/${key}/runs/run-${key}/run.json`,{sessionId:key,tag:`tag-${key}`});
    write(`desktop/eda/.runtime/dsh/${key}/runs/run-${key}/state.json`,{status:'cancelled'});
  }
  write('desktop/eda/.runtime/dsh/session-b/external-runs.json',[{id:'external-bound',engineTag:'bound-tag'}]);
  write('desktop/eda/.runtime/runs/bound-tag/manifest.json',{design:'SYNTHETIC'});
  const scoped=()=>buildClientState({workspace,sessionId:'a',cwd:project});
  assert.deepEqual(scoped().runs.map(row=>row.id).sort(),['bound-tag','run-session-a','run-session-b'].sort());
  assert.equal(buildClientState({workspace}).runs.some(row=>row.id==='run-session-c'),true);
  const focused=buildClientState({workspace,sessionId:'a',cwd:project,detailRunId:'run-session-a'});
  assert.ok(focused.runs.find(row=>row.id==='run-session-a').engineering);
  assert.equal(focused.runs.find(row=>row.id==='run-session-b').engineering,undefined);
  write('desktop/eda/.runtime/dsh/session-a/runs/run-session-a/state.json',{status:'failed'});
  assert.equal(scoped().runs.find(row=>row.id==='run-session-a').state,'failed');
});
