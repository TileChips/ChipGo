const {test}=require('node:test');
const assert=require('node:assert/strict');
const load=()=>import('../../plugins/dsh/workbench/src/format.mjs');

test('flow actions follow acceptance and terminal state instead of treating every stopped run as recoverable',async()=>{
  const {flowPresentation}=await load();
  assert.equal(flowPresentation({state:'completed',verdictPassed:true}).action,'delivery');
  assert.equal(flowPresentation({state:'completed'}).action,'delivery');
  assert.equal(flowPresentation({state:'running',live:true,currentStage:'route'}).action,'stop');
  assert.equal(flowPresentation({state:'running',stale:true}).action,'review');
  for(const state of ['failed','timed-out','interrupted','cancelled'])assert.equal(flowPresentation({state}).action,'review');
  assert.equal(flowPresentation({state:'cancelling'}).action,'none');
  assert.equal(flowPresentation({state:'completed',verdictPassed:true,resultStatus:'INVALID_BENCHMARK'}).action,'issues');
});

test('blocked runs explain the pending condition in both overview and flow without inventing approval',async()=>{
  const {flowPresentation,statusBanner}=await load();
  for(const state of ['blocked','paused','waiting_for_user']){
    const run={state,lifecycleNote:'TEST: waiting for a user answer'};
    assert.equal(flowPresentation(run).action,'conversation');
    assert.equal(flowPresentation(run).detail,run.lifecycleNote);
    assert.equal(statusBanner(run,null,[]).detail,run.lifecycleNote);
  }
});

test('condition comparisons identify changed fields and never infer equivalence from missing evidence',async()=>{
  const {analysisComparison}=await import('../../plugins/dsh/workbench/src/analysis-basis.mjs');
  const analysis={requirementHash:'same',image:'image@sha256:1',pdk:'nangate45',pdkRevision:'rev',library:'NangateOpenCellLibrary',period:20,corners:['ss','tt']};
  assert.equal(analysisComparison(analysis,{...analysis,corners:['tt','ss']}).basis,'matched');
  const changed=analysisComparison(analysis,{...analysis,period:10,pdk:'different-process'});
  assert.equal(changed.basis,'different');
  assert.deepEqual(changed.differences.map(row=>row.key).sort(),['pdk','period']);
  const missing=analysisComparison(analysis,{...analysis,image:null});
  assert.equal(missing.basis,'unknown');
  assert.deepEqual(missing.missing,['image']);
});

test('power comparisons require matching activity, method, corner and coverage independently of area/timing',async()=>{
  const {powerComparable}=await import('../../plugins/dsh/workbench/src/analysis-basis.mjs');
  const a={activity:'default',powerMethod:'OpenSTA',powerCorner:'tt',coverage:'full'};
  assert.equal(powerComparable(a,{...a}),true);
  for(const key of Object.keys(a)){
    assert.equal(powerComparable(a,{...a,[key]:'different'}),false);
    assert.equal(powerComparable(a,{...a,[key]:null}),false);
  }
});

test('named decision API rejects incomplete or arbitrary actions before dispatch',()=>{
  const {validate}=require('../../plugins/dsh/agent/src/desktop-contract.cjs');
  assert.doesNotThrow(()=>validate('workbench-action',{action:'flow-next'}));
  assert.throws(()=>validate('workbench-action',{action:'candidate-prepare',searchId:'search',candidateId:'trial'}), /Invalid arguments.action/);
  assert.throws(()=>validate('workbench-action',{action:'candidate-prepare',searchId:'search'}));
  assert.throws(()=>validate('workbench-action',{action:'flow-next',script:'anything'}));
});

// The picker and result summary must agree with the flow banner while a run is active.
test('run picker labels do not mistake an unfinished false verdict for a terminal failure',async()=>{
  const {runLabel}=await import('../../plugins/dsh/workbench/src/design-model.mjs');
  const {runLabel:statusLabel}=await load();
  for(const state of ['running','blocked','paused','waiting_for_user','failed','completed']){
    const run={state,verdictPassed:false};
    assert.equal(runLabel(run),statusLabel(run));
  }
  assert.equal(runLabel({state:'running',verdictPassed:false}),'运行中');
  assert.equal(runLabel({state:'blocked',verdictPassed:false}),'运行受阻');
});
