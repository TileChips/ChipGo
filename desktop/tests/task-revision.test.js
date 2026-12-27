const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');const workspace=path.resolve(__dirname,'../..');
async function fixture(){fs.mkdirSync(path.join(workspace,'desktop/.runtime'),{recursive:true});const task=await import('../../engine/runner/task.mjs'),{prepareDesign}=await import('../../engine/runner/design.mjs'),root=fs.mkdtempSync(path.join(workspace,'desktop/.runtime/revise-')),source=path.join(root,'source'),vault=path.join(root,'task');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'core.sv'),'module core(input clock,output reg [7:0] count=0);always @(posedge clock)count<=count+1;endmodule');fs.writeFileSync(path.join(source,'tb.sv'),'module tb;reg clock=0;wire[7:0] count;core u(clock,count);always #5 clock=~clock;initial begin @(posedge clock);#1;if(count!==1)$fatal(1,"count");$display("FUNCTIONAL_PASS");$finish;end endmodule');const old=task.createVersion(vault,source,{functionalSpec:'8 bit incrementing counter',interfaceSpec:'clock/count',period:20,limits:{max_area:1000}});const design={sources:['core.sv'],top:'core',clock:'clock',period:20,testbench:'tb.sv'};let n=0;const admit=(d=design)=>prepareDesign({projectFolder:task.taskState(vault).workFolder,traceDir:path.join(root,'admit-'+n++)},d);const identity=task.enforceRequirements(vault,admit());return {task,root,source,vault,old,design,admit,identity};}
test('explicit follow-up revisions preserve old identity, unrelated requirements and acceptance',async()=>{const f=await fixture(),request='把时钟周期改为 10 ns，其他要求不变。',args={expected_version:1,changes:{period:10},reason:'User changed clock',user_quote:request};assert.throws(()=>f.task.reviseRequirements(f.vault,args,'20 ns 是什么？'),/current user/);const t=f.task.reviseRequirements(f.vault,args,request);assert.equal(t.version,2);assert.equal(t.definition.period,10);assert.equal(t.definition.limits.max_area,1000);assert.equal(t.definition.interfaceSpec,'clock/count');assert.notEqual(t.workFolder,f.old.workFolder);assert.equal(JSON.parse(fs.readFileSync(path.join(f.vault,'versions/v1/requirements.json'))).requirementHash,f.identity.requirementHash);assert.throws(()=>f.task.reviseRequirements(f.vault,args,request),/version/);const next=f.task.enforceRequirements(f.vault,f.admit({...f.design,period:10}));assert.notEqual(next.requirementHash,f.identity.requirementHash);assert.throws(()=>f.task.enforceRequirements(f.vault,f.admit({...f.design,period:50})),/10 ns/);assert.equal(f.task.reviseRequirements(f.vault,{...args,expected_version:2},request).version,2);fs.appendFileSync(path.join(t.workFolder,'tb.sv'),'// changed assertions');assert.throws(()=>f.task.enforceRequirements(f.vault,f.admit({...f.design,period:10})),/fixed acceptance/);});
test('revision respects read-only and confirm access levels',async()=>{const {authorize}=await import('../../engine/runner/access.mjs');await assert.rejects(()=>authorize('read-only','task_revise',{},()=>{},{}),/Read-only/);await assert.rejects(()=>authorize('confirm','task_revise',{},async()=>({answers:[{selected:['拒绝']}]}),{}),/did not authorize/);});

test('permission guard denies read-only writes and requires exact real approval', async () => {
  const {authorize} = await import('../../engine/runner/access.mjs');
  let asked = 0;
  const ask = async () => {
    asked++;
    return {answers: [{selected: ['Allow once']}]};
  };
  await authorize('read-only', 'project_read', {}, ask, {});
  assert.equal(asked, 0);
  for (const name of [
    'project_write',
    'project_run',
    'eda_begin',
    'project_prepare',
    'task_propose',
  ])
    await assert.rejects(() => authorize('read-only', name, {}, ask, {}), /Read-only/);
  await authorize('confirm', 'project_run', {program: 'echo'}, ask, {});
  assert.equal(asked, 1);
  await assert.rejects(
    () =>
      authorize(
        'confirm',
        'project_write',
        {},
        async () => ({answers: [{selected: ['拒绝']}]}),
        {},
      ),
    /did not authorize/,
  );
  await assert.rejects(() =>
    authorize(
      'confirm',
      'project_write',
      {},
      async () => ({answers: [{selected: ['Allow once'], custom: 'wait'}]}),
      {},
    ),
  );
  await assert.rejects(() => authorize('invalid', 'project_read', {}, ask, {}));
  await authorize('workspace', 'eda_begin', {}, ask, {});
  assert.equal(asked, 1);
});
