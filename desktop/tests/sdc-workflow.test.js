const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('registered technology owns the SDC driver even when sharing a built-in PDK name', async () => {
  const {renderSdc}=await import('../../engine/runner/sdc.mjs');
  const options={clock:'clk',period:10};
  const tech={pdk:'nangate45',library:'custom'};
  const assumed=renderSdc(options,tech);
  assert.match(assumed.text,/set_input_transition 0\.15/);
  assert.doesNotMatch(assumed.text,/set_driving_cell/);
  assert.ok(assumed.assumptions.includes('input_transition'));
  const declared=renderSdc(options,{...tech,defaultDriver:['DRV_X2','Q']});
  assert.match(declared.text,/set_driving_cell -lib_cell DRV_X2 -pin Q/);
  assert.doesNotMatch(declared.text,/set_input_transition/);
  assert.match(renderSdc(options).text,/set_driving_cell/);
});

function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'sdc-workflow-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
test('portable SDC labels assumptions, excludes the clock from data driving, and detects stale edits',async t=>{
 const root=fixture(t),{ProjectTools}=await import('../../engine/runner/project.mjs'),{prepareSdc}=await import('../../engine/runner/sdc.mjs');
 const project=new ProjectTools({projectFolder:root,traceDir:path.join(root,'trace'),allowEda:true});
 const result=prepareSdc(project,{period:20,pdk:'nangate45'},{constraints:{clock:'clk',input_max:3}});
 assert.equal(result.parameters.input_max,3);assert.ok(result.assumptions.includes('output_max'));
 const file=path.join(root,'constraints/timing.sdc'),text=fs.readFileSync(file,'utf8');
 assert.match(text,/all_inputs -no_clocks/);assert.doesNotMatch(text,/remove_from_collection|set_false_path/);
 assert.throws(()=>prepareSdc(project,{period:20},{constraints:{clock:'clk',period:40}}),/target/);
 project.read({path:'constraints/timing.sdc'});
 project.edit({path:'constraints/timing.sdc',old_text:'# Reset',new_text:'# Synchronous reset'});
 fs.appendFileSync(file,'\n# concurrent edit');
 assert.throws(()=>project.write({path:'constraints/timing.sdc',text}),/changed/);
 const other=new ProjectTools({projectFolder:root,traceDir:path.join(root,'trace2'),allowEda:true});
 assert.throws(()=>other.write({path:'constraints/timing.sdc',text}),/unread/);
});
test('collection compatibility preserves the original SDC and adapts only admitted copies',async t=>{
 const root=fixture(t),{prepareDesign}=await import('../../engine/runner/design.mjs');
 const original='create_clock -period 20 [get_ports clk]\nset p [remove_from_collection [all_inputs] [get_ports clk]]\n';
 fs.writeFileSync(path.join(root,'x.v'),'module x(input clk); endmodule');fs.writeFileSync(path.join(root,'tb.v'),'module tb; endmodule');fs.writeFileSync(path.join(root,'x.sdc'),original);
 const a=prepareDesign({projectFolder:root,traceDir:path.join(root,'trace')},{sources:['x.v'],top:'x',clock:'clk',period:20,sdc:'x.sdc',testbench:'tb.v'});
 assert.equal(fs.readFileSync(path.join(root,'x.sdc'),'utf8'),original);
 assert.ok(fs.readFileSync(path.join(a.dir,'constraints.sdc'),'utf8').endsWith(original));
 assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir,'sdc-compatibility.json'))).files.length,1);
});
test('a supplied PNR SDC is reused for signoff instead of inventing a second constraint set',async t=>{
 const root=fixture(t),{prepareDesign}=await import('../../engine/runner/design.mjs');
 fs.writeFileSync(path.join(root,'x.v'),'module x(input clk); endmodule');fs.writeFileSync(path.join(root,'tb.v'),'module tb; endmodule');
 fs.writeFileSync(path.join(root,'user.sdc'),'create_clock -period 17 [get_ports clk]\n');
 fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({DESIGN_NAME:'x',VERILOG_FILES:['dir::x.v'],CLOCK_PORT:'clk',CLOCK_PERIOD:17,PNR_SDC_FILE:'dir::user.sdc'}));
 const a=prepareDesign({projectFolder:root,traceDir:path.join(root,'trace')},{config:'config.json',testbench:'tb.v'});
 assert.equal(a.config.SIGNOFF_SDC_FILE,'dir::user.sdc');assert.equal(a.sdc_source_paths.SIGNOFF_SDC_FILE,'user.sdc');
});

test('a confirmed fixed clock revision checks the actual SDC and preserves the other constraints', async t => {
 const root = fixture(t);
 const source = path.join(root, 'source'), vault = path.join(root, 'task');
 fs.mkdirSync(source);
 fs.writeFileSync(path.join(source, 'x.v'), 'module x(input clk); endmodule');
 const original = [
   'create_clock -name clk -period 20 -waveform {0 10} [get_ports {clk}]',
   'set data [remove_from_collection [all_inputs] [get_ports {clk}]]',
   'set_input_delay -clock clk -max 0 $data',
   '',
 ].join('\n');
 fs.writeFileSync(path.join(source, 'timing.sdc'), original);
 const {createVersion, enforceRequirements, reviseRequirements, taskState} = await import('../../engine/runner/task.mjs');
 const {prepareDesign} = await import('../../engine/runner/design.mjs');
 const {PHYSICAL_POLICY} = await import('../../core/src/policy/verification-policy.mjs');
 const old = createVersion(vault, source, {functionalSpec:'clocked logic', period:20, sdcPolicy:'fixed', acceptance:'physical-signoff'});
 let n = 0;
 const admit = (task, period, sdc = 'timing.sdc') => prepareDesign({
   projectFolder:task.workFolder, traceDir:path.join(root, 'admit-' + n++), verificationPolicy:PHYSICAL_POLICY,
 }, {sources:['x.v'], top:'x', clock:'clk', period, sdc});
 const baseline = enforceRequirements(vault, admit(old, 20));
 const legacy = taskState(vault);
 delete legacy.sdcSourcePaths;
 fs.writeFileSync(path.join(vault, 'task.json'), JSON.stringify(legacy));
 const request = '将主时钟周期改为 1 ns';
 const next = reviseRequirements(vault, {expected_version:1, changes:{period:1}, reason:'Update clock period', user_quote:request}, request);
 assert.throws(() => enforceRequirements(vault, admit(next, 1)), /FIXED_SDC_PERIOD.*20 ns.*1 ns/);
 assert.equal(taskState(vault).requirements, null);

 const revised = original.replace('-period 20 -waveform {0 10}', '-period 1 -waveform {0 0.5}');
 const newSdc = path.join(next.workFolder, 'timing-1ns.sdc');
 fs.writeFileSync(newSdc, revised.replace('-max 0', '-max 0.2'));
 assert.throws(() => enforceRequirements(vault, admit(next, 1, 'timing-1ns.sdc')), /FIXED_SDC: change only/);
 fs.writeFileSync(newSdc, revised.replace('{0 0.5}', '{0 0.6}'));
 assert.throws(() => enforceRequirements(vault, admit(next, 1, 'timing-1ns.sdc')), /FIXED_SDC: change only/);

 fs.writeFileSync(newSdc, revised);
 const admitted = enforceRequirements(vault, admit(next, 1, 'timing-1ns.sdc'));
 assert.equal(admitted.requirements.period, 1);
 assert.notEqual(admitted.requirements.sdc.PNR_SDC_FILE, baseline.requirements.sdc.PNR_SDC_FILE);
 assert.equal(admitted.requirements.sdc.PNR_SDC_FILE, admitted.requirements.sdc.SIGNOFF_SDC_FILE);
 assert.equal(fs.readFileSync(path.join(source, 'timing.sdc'), 'utf8'), original);
 assert.equal(fs.readFileSync(path.join(old.workFolder, 'timing.sdc'), 'utf8'), original);
 assert.equal(JSON.parse(fs.readFileSync(path.join(vault, 'versions/v1/requirements.json'), 'utf8')).requirementHash, baseline.requirementHash);

 fs.writeFileSync(newSdc, revised.replace('-max 0', '-max 0.2'));
 assert.throws(() => enforceRequirements(vault, admit(next, 1, 'timing-1ns.sdc')), /Task requirements changed/);
});

test('generated SDC repairs before evaluated admission preserve task goals, oracle and history',async t=>{
 const root=fixture(t),source=path.join(root,'source'),vault=path.join(root,'task');fs.mkdirSync(source);
 fs.writeFileSync(path.join(source,'x.v'),'module x(input clk); endmodule');fs.writeFileSync(path.join(source,'tb.v'),'module tb; endmodule');
 const task=await import('../../engine/runner/task.mjs'),{prepareDesign}=await import('../../engine/runner/design.mjs');
 task.createVersion(vault,source,{period:20,functionalSpec:'clocked logic',interfaceSpec:'clk'});
 const work=task.taskState(vault).workFolder;let n=0;
 const admit=()=>prepareDesign({projectFolder:work,traceDir:path.join(root,'admit-'+n++)},{sources:['x.v'],top:'x',clock:'clk',period:20,testbench:'tb.v'});
 const old=task.enforceRequirements(vault,admit()),changed=admit();fs.appendFileSync(path.join(changed.dir,'constraints.sdc'),'\n# compatible repair\n');
 assert.throws(()=>task.enforceRequirements(vault,changed),/Task requirements changed/);
 const constraintRepair={allowed:true,keys:['PNR_SDC_FILE','SIGNOFF_SDC_FILE'],evidence:['owned failure']};
 assert.throws(()=>task.enforceRequirements(vault,changed,{constraintRepair:{...constraintRepair,keys:['SIGNOFF_SDC_FILE']}}),/Task requirements changed/);
 task.enforceRequirements(vault,changed,{freeze:false,constraintRepair});assert.equal(task.taskState(vault).requirementHash,old.requirementHash);
 const repaired=task.enforceRequirements(vault,changed,{constraintRepair});
 assert.equal(repaired.version,1);assert.deepEqual(repaired.requirements.acceptance,old.requirements.acceptance);assert.equal(repaired.requirements.period,20);
 assert.equal(task.taskState(vault).constraintRevisions.length,1);
 const tampered=admit();fs.appendFileSync(path.join(tampered.dir,'tb.v'),'\n// changed oracle');
 assert.throws(()=>task.enforceRequirements(vault,tampered,{constraintRepair}),/Task requirements changed/);
 const userTask=task.taskState(vault);userTask.sdcUserProvided={PNR_SDC_FILE:true,SIGNOFF_SDC_FILE:true};fs.writeFileSync(path.join(vault,'task.json'),JSON.stringify(userTask));
 assert.throws(()=>task.enforceRequirements(vault,admit(),{constraintRepair}),/Task requirements changed/);
});
test('recovery derives eligible SDC keys from owned evaluated reports, never a model assertion',async t=>{
 const root=fixture(t),{constraintRecovery}=await import('../../engine/runner/constraint-recovery.mjs');
 const task={id:'task',version:1,requirements:{}},state={failed:true,stage_index:0};
 const attempt=path.join(root,'attempt-01'),input=path.join(attempt,'input');fs.mkdirSync(input,{recursive:true});
 fs.writeFileSync(path.join(input,'task-requirements.json'),JSON.stringify({id:'task',version:1}));
 assert.equal(constraintRecovery(task,{...state,stage_index:1},[root]),null);
 assert.equal(constraintRecovery(task,state,[root]).keys.length,2);
 const step=path.join(input,'runs/flow/08-demo-constraintadmission');fs.mkdirSync(step,{recursive:true});fs.writeFileSync(path.join(step,'constraint-admission.json'),' {"passed":true}');
 assert.deepEqual(constraintRecovery(task,state,[root]).keys,['SIGNOFF_SDC_FILE']);
 fs.writeFileSync(path.join(attempt,'synthesis-checkpoint.json'),'{}');assert.equal(constraintRecovery(task,state,[root]),null);
});

test('adaptive recovery also records changed project SDC at the same period and preserves functional checks',async t=>{
 const root=fixture(t),source=path.join(root,'source'),vault=path.join(root,'task');fs.mkdirSync(source);
 fs.writeFileSync(path.join(source,'x.v'),'module x(input clk); endmodule');
 fs.writeFileSync(path.join(source,'tb.v'),'module tb; endmodule');
 const original='create_clock -period 10 [get_ports clk]\nset_clock_uncertainty 0.4 [get_clocks clk]\n';
 fs.writeFileSync(path.join(source,'design.sdc'),original);
 const {createVersion,enforceRequirements,taskState,validateDefinition}=await import('../../engine/runner/task.mjs');
 const {prepareDesign}=await import('../../engine/runner/design.mjs');
 assert.throws(()=>validateDefinition({functionalSpec:'logic',sdcPolicy:'other'}),/sdcPolicy/);
 const task=createVersion(vault,source,{functionalSpec:'logic',interfaceSpec:'clk',period:10});
 let i=0;
 const admit=()=>prepareDesign({projectFolder:task.workFolder,traceDir:path.join(root,'admit-'+i++)},
   {sources:['x.v'],top:'x',clock:'clk',period:10,sdc:'design.sdc',testbench:'tb.v'});
 const baseline=enforceRequirements(vault,admit());
 fs.writeFileSync(path.join(task.workFolder,'design.sdc'),original.replace('0.4','0.3'));
 const options={sdcAdjustment:{run:'failed-run',attempt:1,reason:'Revise assumed clock uncertainty'}};
 const repair=enforceRequirements(vault,admit(),options);
 assert.equal(repair.timingConditions.revision.beforePeriodNs,10);
 assert.equal(repair.timingConditions.revision.afterPeriodNs,10);
 assert.notEqual(repair.requirements.sdc.PNR_SDC_FILE,baseline.requirements.sdc.PNR_SDC_FILE);
 assert.equal(fs.readFileSync(path.join(source,'design.sdc'),'utf8'),original);
 fs.appendFileSync(path.join(task.workFolder,'tb.v'),'\n// change test');
 assert.throws(()=>enforceRequirements(vault,admit(),options),/Frozen acceptance tests/);
 assert.equal(taskState(vault).requirementHash,repair.requirementHash);

 const fixedVault=path.join(root,'fixed');
 const fixed=createVersion(fixedVault,source,{functionalSpec:'logic',period:10,sdcPolicy:'fixed'});
 const fixedFile=path.join(fixed.workFolder,'design.sdc');
 const fixedAdmission=()=>prepareDesign({projectFolder:fixed.workFolder,traceDir:path.join(root,'fixed-'+i++)},
   {sources:['x.v'],top:'x',clock:'clk',period:10,sdc:'design.sdc',testbench:'tb.v'});
 fs.writeFileSync(fixedFile,original.replace('0.4','0.3'));
 assert.throws(()=>enforceRequirements(fixedVault,fixedAdmission()),/FIXED_SDC/);
 fs.writeFileSync(fixedFile,original);
 enforceRequirements(fixedVault,fixedAdmission());
 fs.writeFileSync(fixedFile,original.replace('0.4','0.3'));
 assert.throws(()=>enforceRequirements(fixedVault,fixedAdmission(),options),/Task requirements changed/);
});
