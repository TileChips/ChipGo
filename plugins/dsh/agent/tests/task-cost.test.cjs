const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-cost-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

test('task ledger deduplicates model events, preserves separate cache buckets and reserves delivery', async t => {
  const {costBudget,costDirectory,recordCost,validateCostBudget} = await import('../../../../core/src/policy/cost-budget.mjs');
  const root = temporary(t);
  const task = {version:1,created:new Date(2000).toISOString(),definition:{execution:{
    cost_budget:validateCostBudget({
      limits:{wallSeconds:60,edaCoreHours:2,outputTokens:100,costUsd:1},
      reserve:{wallSeconds:10,edaCoreHours:.5,outputTokens:20},
      usdPerMillionTokens:{inputTokens:2,cacheReadTokens:.2,cacheWriteTokens:3,outputTokens:8},
    }),
  }}};
  const dir = costDirectory(root,task);
  const event = {kind:'model',phase:'preparation',startedAt:1000,endedAt:3000,
    usage:{inputTokens:100,cacheReadTokens:10000,cacheWriteTokens:20,outputTokens:50,totalTokens:10170}};
  recordCost(dir,event,'model-1');
  recordCost(dir,event,'model-1');
  recordCost(dir,{kind:'tool',phase:'preparation',startedAt:2000,endedAt:4000});
  recordCost(dir,{kind:'eda',phase:'recovery',startedAt:5000,endedAt:7000,edaCoreHours:1},'eda-'+'a'.repeat(32));
  recordCost(dir,{kind:'eda',phase:'implementation',startedAt:9000,reservedSeconds:5,edaCoreHours:.25},'eda-'+'b'.repeat(32));
  const budget = costBudget(root,task,11000);
  assert.equal(budget.modelCalls,1);
  assert.deepEqual(budget.tokenUsage,{total:10170,partial:false});
  assert.equal(budget.totals.wallSeconds,10);
  assert.equal(budget.byPhase.preparation.wallSeconds,3);
  assert.equal(budget.byPhase.recovery.edaCoreHours,1);
  assert.equal(budget.totals.inputTokens,100);
  assert.equal(budget.totals.cacheReadTokens,10000);
  assert.equal(budget.totals.cacheWriteTokens,20);
  assert.ok(Math.abs(budget.totals.costUsd-.00266)<1e-10);
  assert.equal(budget.workRemaining.edaCoreHours,.25);
  assert.equal(budget.remaining.edaCoreHours,.75);
  assert.equal(budget.workRemaining.outputTokens,30);
  assert.equal(costBudget(root,{...task,version:2},11000).modelCalls,0);
  assert.equal(costBudget(root,{...task,version:2},11000).tokenUsage,null);
  recordCost(dir,{...event,usage:null},'model-2');
  recordCost(dir,{...event,usage:{inputTokens:2,outputTokens:4}},'model-3');
  assert.deepEqual(costBudget(root,task,11000).tokenUsage,{total:10176,partial:true});
});

test('model request caps work output and makes the remaining reserve available for delivery', async t => {
  const {installTaskCost} = await import('../src/task-cost.mjs');
  const {costBudget} = await import('../../../../core/src/policy/cost-budget.mjs');
  const root = temporary(t), hooks = new Map();
  const task = {version:1,requirementsStatus:'confirmed',definition:{execution:{
    cost_budget:{limits:{outputTokens:10},reserve:{outputTokens:4}},
  }}};
  const session = {taskDir:root,task:()=>task};
  const agent = {session:{}};
  installTaskCost({on:(name,fn)=>hooks.set(name,fn)},{forExec:()=>session});
  const config = {provider:'fixture',model:'fixture',maxTokens:20};
  const request = step => hooks.get('agent/request')({agent,turn:1,step},async()=>config);
  const message = (step,outputTokens) => hooks.get('session/event')(agent.session,
    {seq:step,time:Date.now(),type:'assistant/message',data:{turn:1,step,usage:{inputTokens:1,outputTokens}}});
  assert.equal((await request(1)).maxTokens,6);
  message(1,6);
  assert.equal((await request(2)).maxTokens,4);
  message(2,4);
  assert.equal(costBudget(root,task).byPhase.delivery.outputTokens,4);
  await assert.rejects(request(3),/TASK_COST_BUDGET_EXHAUSTED/);
});

test('scoped schemas and shell guidance follow the same task guard before and after confirmation', async t => {
  const {installConfirmationGuard} = await import('../src/confirmation.mjs');
  const hooks = new Map();
  let task = null;
  const agent = {session:{}};
  const store = {access:'confirm',scopedTools:new Set(['task_source','task_propose','eda_begin']),
    forExec:()=>({cwd:temporaryPath,task:()=>task})};
  const temporaryPath=temporary(t);
  installConfirmationGuard({on:(name,fn)=>hooks.set(name,fn),tools:{guard(){}}},store);
  const assemble = () => hooks.get('system-prompt/assemble')(null,{scope:agent},async()=>({
    tools:['pwsh','eda_begin','task_source','task_propose'].map(name=>({name})),
    sections:[{name:'tool:pwsh'}],contexts:[],
  }));
  const draft = await assemble();
  assert.deepEqual(draft.tools.map(tool=>tool.name),['task_source','task_propose']);
  assert.doesNotMatch(draft.sections.map(section=>section.name).join(' '),/pwsh/);
  task={version:1,requirementsStatus:'confirmed',definition:{functionalSpec:'test',acceptance:'functional-and-physical'}};
  assert.ok((await assemble()).tools.some(tool=>tool.name==='eda_begin'));
  store.access='read-only';
  assert.deepEqual((await assemble()).tools.map(tool=>tool.name),['task_source']);
});

test('local snapshot hash is checked against original bytes and acceptance policy is frozen', async t => {
  const {ensureTask,confirmRequirements,projectSnapshot,taskSource} = await import('../../../../engine/runner/task.mjs');
  const {runVerificationPolicy,FINAL_POLICY} = await import('../../../../core/src/policy/verification-policy.mjs');
  const root = temporary(t), source=path.join(root,'source'), vault=path.join(root,'task');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'design.v'),'module design; endmodule');
  const snapshot=projectSnapshot(source);
  const draft=ensureTask(vault,source,'');
  assert.equal(taskSource(draft).sha256,snapshot.sha256);
  const definition={functionalSpec:'spec',acceptance:'functional-and-physical',benchmark:{kind:'local-snapshot',sha256:snapshot.sha256}};
  assert.throws(()=>confirmRequirements(vault,{...definition,benchmark:{...definition.benchmark,sha256:'a'.repeat(64)}}),/SNAPSHOT_HASH_MISMATCH/);
  const task=confirmRequirements(vault,definition);
  assert.equal(runVerificationPolicy(task),FINAL_POLICY);
  assert.throws(()=>runVerificationPolicy(task,'physical-signoff'),/VERIFICATION_POLICY_FROZEN/);
});

test('task-specific prompt schemas do not remove fields from other sessions', async t => {
  const {installConfirmationGuard}=await import('../src/confirmation.mjs');
  const root=temporary(t),hooks=new Map(),agent={session:{}};
  let task={version:1,requirementsStatus:'confirmed',definition:{functionalSpec:'fixed design',acceptance:'physical-signoff'}};
  const shared={name:'eda_begin',parameters:{properties:{verification_policy:{type:'string'},functional_timeout:{type:'integer'}}}};
  const store={access:'workspace',scopedTools:new Set(['eda_begin']),forExec:()=>({cwd:root,taskDir:root,task:()=>task})};
  installConfirmationGuard({on:(name,fn)=>hooks.set(name,fn),tools:{guard(){}}},store);
  const assemble=()=>hooks.get('system-prompt/assemble')(null,{scope:agent},async()=>({tools:[shared],sections:[]}));
  assert.equal((await assemble()).tools[0].parameters.properties.functional_timeout,undefined);
  assert.ok(shared.parameters.properties.functional_timeout);
  task={...task,definition:{...task.definition,acceptance:'functional-and-physical'}};
  assert.ok((await assemble()).tools[0].parameters.properties.functional_timeout);
});

test('delivery reserve keeps controlled advancement available but blocks new work', async()=>{
  const {consumesWork,deliveryOnly}=await import('../src/task-cost.mjs');
  assert.equal(deliveryOnly({workRemaining:{edaCoreHours:0,outputTokens:100}}),true);
  assert.equal(consumesWork('eda_advance'),false);
  assert.equal(consumesWork('eda_autopilot'),false);
  assert.equal(consumesWork('eda_restart'),true);
  assert.equal(consumesWork('project_run'),true);
  const {executionOutcome}=await import('../src/execution-outcome.mjs');
  assert.equal(executionOutcome({error:'parameter outside admitted space',next_action:{name:'eda_state'}}),'failed');
  assert.equal(executionOutcome({result:{blocked:true,reason:'budget exhausted'}}),'blocked');
  assert.equal(executionOutcome({blocked:true,state:{current_verdict:{passed:false}}}),'blocked');
  assert.equal(executionOutcome({executed:{action:'review'},result:{phase:'failure'},
    state:{current_verdict:{passed:false,result_status:'FAIL'}}}),'succeeded');
});

test('ChipGO guidance follows the deliverable, actual stage, acceptance and comparison conditions',async()=>{
  const {taskGuidance}=await import('../src/task-prompt.mjs');
  const base={mode:'standard',canLoadSkill:true};
  const draft=taskGuidance(base);
  assert.match(draft,/explanation or status question/);
  assert.match(draft,/RTL or testbench edit/);
  assert.match(draft,/project_prepare\(intent="backend"\)/);
  assert.match(draft,/execution\.max_attempts and execution\.autopilot_actions/);
  assert.match(draft,/per-stage time limit to seconds/);
  assert.doesNotMatch(draft,/eda_resources|eda_route_probe|eda_begin/);
  assert.match(taskGuidance({...base,pendingIntake:true}),/PROJECT_PREFLIGHT_REQUIRED/);
  const confirmed={...base,confirmed:true,task:{definition:{sdcPolicy:'fixed'}}};
  const at=(phase,state={})=>({...confirmed,run:{status:'idle',engineState:{phase,...state}}});
  assert.match(taskGuidance(at('synthesis')),/unresolved cells/);
  assert.doesNotMatch(taskGuidance(at('synthesis')),/routing-congestion|eda_route_probe/);
  const congestion={failed:true,stage_failure:{stage:'route',category:'global_route_congestion'}};
  const congestionAdvice=taskGuidance(at('route',congestion));
  assert.match(congestionAdvice,/eda_route_probe/);
  assert.match(congestionAdvice,/MACRO_PLACEMENTS or IO_PIN_GROUPS/);
  assert.match(congestionAdvice,/repair_changes.*eda_restart/);
  const olderEngine={repair_parameters:{parameters:{implementation:{ROUTING_LAYER_ADJUSTMENT:{}}}}};
  assert.doesNotMatch(taskGuidance(at('route',{...congestion,...olderEngine})),/MACRO_PLACEMENTS|IO_PIN_GROUPS/);
  assert.doesNotMatch(taskGuidance(at('route',{failed:true,stage_failure:{stage:'route',category:'max_slew'}})),/eda_route_probe/);
  assert.match(taskGuidance(at('signoff')),/VCD annotation/);
  assert.match(taskGuidance(at('verify',{current_verdict:{passed:true,lvs_mode:'skipped_non_native'}})),/no native LVS/);
  assert.match(taskGuidance(at('verify',{current_verdict:{passed:false,lvs_mode:'skipped_drc_failed'}})),/Fix KLayout DRC/);
  const pass=taskGuidance({...at('verify',{current_verdict:{passed:true}}),mode:'chipgo-closure'});
  assert.match(pass,/first PASS/);assert.match(pass,/powerComparable/);assert.match(pass,/omit an improvement percentage/);
  assert.match(taskGuidance({...at('verify'),readOnly:true}),/Read-only/);
  assert.doesNotMatch(taskGuidance({...at('verify'),limited:true}),/eda_restart|eda_begin/);
  assert.doesNotMatch(taskGuidance({...at('route',congestion),task:{definition:{flowProfile:'custom-script'}}}),
    /eda_route_probe|routing-congestion|MACRO_PLACEMENTS|IO_PIN_GROUPS/);
});
