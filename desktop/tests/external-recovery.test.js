const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-external-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const cwd=path.join(root,'project'),dir=path.join(root,'desktop/eda/.runtime/dsh/session-a');
  fs.mkdirSync(cwd,{recursive:true});fs.mkdirSync(dir,{recursive:true});
  const session={workspace:root,cwd,dir,key:'session-a',sessionId:'session-a'};
  write(path.join(dir,'session.json'),session);
  return {root,session};
}
function write(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(data));}
test('D4 numbered verdict/checks retain open checks, clock and failures',async t=>{
  const {root,session}=fixture(t);
  const {registerExternal,externalProjectRow}=await import('../../plugins/dsh/agent/src/external.mjs');
  const output=path.join(session.cwd,'evidence');
  const file=path.join(output,'40-verdict.json');
  const verdict={clockNs:2.5,rtl2gds_complete:true,checks:[
    {id:'F1',requirement:'functional',pass:true},
    {id:'T3',requirement:'port timing',pass:false,required:false,measured:-1.5},
  ]};
  write(file,verdict);
  const binding={...registerExternal(session,{evidence_dir:'evidence'}),session:{...session,id:session.sessionId}};
  let row=externalProjectRow(root,binding);
  assert.equal(row.externalVerdict.path,'40-verdict.json');
  assert.equal(row.externalVerdict.clockNs,2.5);
  assert.equal(row.state,'conditional');
  assert.deepEqual(row.externalVerdict.waived,[]);
  assert.equal(row.verdictPassed,null);
  verdict.checks[1].required=true;write(file,verdict);
  assert.equal(externalProjectRow(root,binding).state,'failed');
  verdict.checks[1].pass=true;write(file,verdict);
  assert.equal(externalProjectRow(root,binding).state,'external-reported-pass');
  verdict.checks[1].pass='true';write(file,verdict);
  assert.equal(externalProjectRow(root,binding).state,'external-unverified');
});
test('Proof external reports retain conditional criteria and cannot become verified acceptance',async t=>{
  const {root,session}=fixture(t);
  const {buildClientState}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  const {registerExternal}=await import('../../plugins/dsh/agent/src/external.mjs');
  const output=path.join(session.cwd,'rtl2gds');
  write(path.join(output,'00_inputs/SNAPSHOT.json'),{});
  const verdict={overall:'conditional',criteria:[{criterion:'density',status:'open',detail:'7 rules'}]};
  write(path.join(output,'04_verify/verdict.json'),verdict);
  write(path.join(output,'out/results/pdk/top/base/chip.gds'),{fixture:true});
  assert.equal(buildClientState({workspace:root}).runs.length,0,'project artifacts alone do not prove conversation ownership');
  registerExternal(session,{evidence_dir:'rtl2gds'});
  let row=buildClientState({workspace:root}).runs[0];
  assert.equal(row.sessionId,'session-a');assert.equal(row.state,'conditional');assert.equal(row.verdictPassed,null);
  assert.equal(row.externalVerdict.criteria[0].detail,'7 rules');
  assert.ok(row.reportFiles.some(x=>x.path==='04_verify/verdict.json'));
  assert.equal(row.reportFiles[0].relPath,'04_verify/verdict.json');
  assert.equal(row.gdsPath,'out/results/pdk/top/base/chip.gds');
  assert.equal(row.artifacts.gds.path,row.gdsPath);
  assert.ok(!row.reportFiles.some(x=>x.relPath.endsWith('.gds')),'binary artifacts are not opened as text reports');
  const {issueList}=await import('../../plugins/dsh/workbench/src/format.mjs');
  assert.equal(issueList(row).find(x=>x.id==='external-density').reportPath,'04_verify/verdict.json');
  registerExternal(session,{evidence_dir:'rtl2gds'});
  registerExternal(session,{evidence_dir:'rtl2gds'});
  assert.equal(buildClientState({workspace:root}).runs.length,1,'registration idempotent');
  write(path.join(output,'04_verify/verdict.json'),{overall:'pass',passed:true,criteria:[]});
  row=buildClientState({workspace:root}).runs[0];
  assert.equal(row.verdictPassed,null);assert.equal(row.state,'external-unverified');
  assert.throws(()=>registerExternal(session,{evidence_dir:'..'}),/current project/);
});
test('External explicit engine binding stays session scoped and preserves archived cancellation',async t=>{
  const {root,session}=fixture(t);
  const {registerExternal}=await import('../../plugins/dsh/agent/src/external.mjs');
  const {buildClientState}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  const engine=path.join(root,'desktop/eda/.runtime/runs/glb');
  write(path.join(engine,'manifest.json'),{benchmark:'glb',sessionId:session.sessionId});
  write(path.join(engine,'status.json'),{attempt:1,stage_index:3,failed:false});
  write(path.join(engine,'attempt-01/verdict.json'),{passed:true});
  const archive=path.join(session.dir,'runs/_archived-cancelled-runs/run-old');
  write(path.join(archive,'run.json'),{sessionId:session.sessionId,tag:'old'});
  write(path.join(archive,'state.json'),{status:'cancelled',engineState:{failed:false}});
  registerExternal(session,{engine_tag:'glb'});
  const rows=buildClientState({workspace:root}).runs;
  assert.equal(rows.find(x=>x.id==='run-old').state,'cancelled');
  const row=rows.find(x=>x.tag==='glb');assert.equal(row.sessionId,'session-a');assert.equal(row.verdictPassed,null);
  write(path.join(session.dir,'task/task.json'),{definition:{period:2.5}});
  write(path.join(engine,'attempt-01/input/config.json'),{CLOCK_PERIOD:3.5});
  const mismatch=buildClientState({workspace:root}).runs.find(x=>x.tag==='glb');
  assert.equal(mismatch.state,'failed');assert.match(mismatch.lastError,/3.5 ns.*2.5 ns/);
  assert.equal(mismatch.externalVerdict.reported,'pass');assert.equal(mismatch.verdictPassed,null);
  const other={...session,key:'session-b',sessionId:'session-b',dir:path.join(root,'desktop/eda/.runtime/dsh/session-b')};
  fs.mkdirSync(other.dir,{recursive:true});
  assert.throws(()=>registerExternal(other,{engine_tag:'glb'}),/another conversation/);
});
test('RedMulE timeout overrides idle lifecycle and identifies route, never acceptance',async t=>{
  const {root}=fixture(t);
  const {executionProjection}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  write(path.join(root,'attempt-01/route-execution.json'),{returncode:124,termination_reason:'timeout'});
  const row=executionProjection({failed:true,stage_index:1},root,'attempt-01');
  assert.equal(row.state,'timed-out');assert.equal(row.currentStage,'route');assert.match(row.lastError,/without restarting/);
  const {runLabel,stageStates}=await import('../../plugins/dsh/workbench/src/format.mjs');
  assert.match(runLabel(row),/超时/);assert.equal(stageStates(row).find(x=>x.key==='route').state,'failed');
});
test('cancelled nonfailed runs can recover with reason; active and passed runs remain protected',async()=>{
  const {replacementBudget}=await import('../../engine/runner/recovery.mjs');
  const state={failed:false,current_verdict:null};
  for(const lifecycle of ['cancelled','closed','interrupted','failed'])assert.equal(replacementBudget(state,'recover stopped execution',null,lifecycle),null);
  assert.throws(()=>replacementBudget(state,'recover',null,'idle'));
  assert.throws(()=>replacementBudget(state,'',null,'cancelled'));
  assert.throws(()=>replacementBudget(state,'',null,'failed'),/recovery_reason/);
  assert.throws(()=>replacementBudget({...state,failed:true},'recover',null,'failed'),/failure/);
  assert.throws(()=>replacementBudget({...state,current_verdict:{passed:true}},'recover',null,'closed'));
  assert.throws(()=>replacementBudget({...state,failed:true},'recover',null,'closed'),/failure/);
});

test('D2_Proof final acceptance survives large archives and selects cited metrics/artifacts',async t=>{
  const {root,session}=fixture(t);
  const {registerExternal}=await import('../../plugins/dsh/agent/src/external.mjs');
  const {buildClientState}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  const {stageStates,gateChecks,statusBanner,issueList}=await import('../../plugins/dsh/workbench/src/format.mjs');
  const output=path.join(session.cwd,'eda');
  for(let i=0;i<140;i++)write(path.join(output,'02_implementation/attempt-1/logs',String(i)+'.json'),{});
  const old='02_implementation/attempt-1/logs/metrics.json',current='02_implementation/run/logs/metrics.json';
  write(path.join(output,old),{'design__instance__area':22225});
  write(path.join(output,current),{'design__instance__area':25408.9,'timing__setup__ws':10.3599,'timing__hold__ws':0.273644,'power__total':0.00178759});
  write(path.join(output,'02_implementation/attempt-1/results/chip.gds'),{});
  write(path.join(output,'02_implementation/run/results/chip.gds'),{});
  write(path.join(output,'02_implementation/run/results/chip.nl.v'),{});
  const verdict={overall:'pass',clock_ns:20,corners:['slow','typ','fast'],criteria:[
    ...['functional-rtl','synthesis','implementation','routing-and-antenna','drc-local','lvs-klayout'].map(criterion=>({criterion,status:'pass',detail:'external result',evidence:['eda/'+current]})),
    {criterion:'gds',status:'pass',evidence:['eda/02_implementation/run/results/chip.gds']},
    {criterion:'logic-equivalence',status:'waived',detail:'not a formal proof'}]};
  write(path.join(output,'04_verify/verdict.json'),verdict);
  registerExternal(session,{evidence_dir:'eda'});
  let row=buildClientState({workspace:root}).runs[0];
  assert.equal(row.externalVerdict.reported,'pass');assert.equal(row.state,'external-reported-pass');
  assert.equal(row.verdictPassed,null);assert.equal(row.externalVerdict.clockNs,20);
  assert.equal(row.metrics.area,25408.9);assert.equal(row.externalVerdict.metricPath,current);
  assert.equal(row.gdsPath,'02_implementation/run/results/chip.gds');
  assert.equal(row.artifacts.nl.path,'02_implementation/run/results/chip.nl.v');
  assert.equal(row.reportFiles.length,120);assert.equal(row.reportFiles[0].path,'04_verify/verdict.json');
  assert.ok(row.reportFiles.some(x=>x.path===current));
  assert.ok(stageStates(row).every(x=>x.state==='done'));
  assert.equal(gateChecks(row).find(x=>x.label==='logic-equivalence').state,'waived');
  assert.ok(!gateChecks(row).some(x=>x.label==='九角时序'));
  assert.match(statusBanner(row,null,issueList(row)).title,/1 项豁免/);
  assert.ok(!issueList(row).some(x=>x.id==='physical-missing'));
  fs.unlinkSync(path.join(output,current));
  row=buildClientState({workspace:root}).runs[0];
  assert.equal(row.metrics.area,null,'missing final evidence must not fall back to old metrics');
  assert.equal(row.state,'external-unverified');
  assert.ok(row.externalVerdict.missingEvidence);
  assert.equal(gateChecks(row).find(x=>x.label==='implementation').state,'unknown');
});

test('ambiguous external metrics and out-of-root references are not silently selected',async t=>{
  const {root,session}=fixture(t);
  const {registerExternal}=await import('../../plugins/dsh/agent/src/external.mjs');
  const {buildClientState}=await import('../../plugins/dsh/agent/src/read-model.mjs');
  const output=path.join(session.cwd,'eda');
  for(const name of ['a','b'])write(path.join(output,name,'metrics.json'),{'design__instance__area':1});
  write(path.join(session.cwd,'secret.json'),{private:true});
  write(path.join(output,'verdict.json'),{overall:'pass',criteria:[{criterion:'inputs-frozen',status:'pass',evidence:['../secret.json']}]});
  registerExternal(session,{evidence_dir:'eda'});
  const row=buildClientState({workspace:root}).runs[0];
  assert.equal(row.metrics.area,null);assert.equal(row.state,'external-unverified');
  assert.deepEqual(row.externalVerdict.criteria[0].evidence,[]);
  assert.deepEqual(row.externalVerdict.criteria[0].missingEvidence,['../secret.json']);
  assert.ok(!row.reportFiles.some(x=>x.path.includes('secret')));
});
