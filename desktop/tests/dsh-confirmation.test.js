require('../src/agent-host.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const extraHostTools = ['list_host', 'change_host', 'enter_worktree', 'exit_worktree', 'cua', 'cua_run_code'];

async function fixture(t) {
  const {Context} = await import('@deepseek-ai/cordis');
  const {ToolRuntime, defineTool} = await import('@deepseek-ai/dsh-tools');
  const {SessionStore} = await import('../../plugins/dsh/agent/src/state.mjs');
  const {registerEdaTools} = await import('../../plugins/dsh/agent/src/tools.mjs');
  const {installConfirmationGuard} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-confirmation-'));
  fs.writeFileSync(path.join(root, 'design.v'), 'module design; endmodule');
  const store = new SessionStore({workspace: root, access: 'full-access'});
  const context = new Context();
  context.provide('systemPrompt', {tools() {}});
  const {executeTool} = await import('../../plugins/dsh/agent/tests/fixtures/harness.mjs');
  const runtime = new ToolRuntime(context);
  runtime.setRoot(new (await import('@deepseek-ai/dsh-tool-registry-native')).NativeToolRegistry());

  // An allow from a permission/pre-execute plugin must not bypass our guard.
  context.on('tools/pre-execute', async () => ({kind: 'allow'}));
  const dispose = installConfirmationGuard({tools: runtime}, store);
  let executions = 0, questions = 0;
  let answer = {answers: [{selected: ['Confirm and run']}]};
  const ui = {ask: async request => { questions++; return typeof answer === 'function' ? answer(request) : answer; }};
  registerEdaTools({ctx: {tools: runtime, userQuestions: ui}, store, pluginSha: 'fixture',
    probeResources:async()=>({admission:{ready:true,status:'fixture'}})});
  for (const name of ['pwsh', 'bash', 'write', ...extraHostTools, 'subagent', 'mcp_unknown_execute', 'read', 'job_output']) {
    runtime.register(defineTool({name, description: 'fixture capability', parameters: {},
      output: {schema: {type: 'json'}, render: () => []}, execute: () => {executions++; return {ran:true};}}));
  }
  const agent = {id: 'session-a', session: {header: {cwd: root}}};
  let ordinal=0;
  const call = (name, args = {}, owner = agent, extra = {}) => executeTool(runtime, {name, arguments: args, agent: owner,
    callId: 'fixture-' + name + '-' + ++ordinal, signal: new AbortController().signal, ...extra});
  t.after(async () => { dispose(); store.dispose(); await new Promise(r => setTimeout(r, 200)); fs.rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:100}); });
  return {root, store, agent, call, runtime, executions: () => executions, questions: () => questions, answer: value => {answer = value;}};
}

test('the EDA session follows local directory moves without inheriting host defaults or remote paths', async t => {
  const {executionContext} = await import('../../plugins/dsh/agent/src/state.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-local-session-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const moved = path.join(root, 'moved');
  fs.mkdirSync(moved);
  const agent = {id: 'session', session: {header: {cwd: root}}};
  assert.equal(executionContext({agent}).cwd, fs.realpathSync(root));
  const directory = {get: () => moved, host: () => undefined};
  agent.ctx = {get: (name) => name === 'workingDirectory' ? directory : undefined};
  assert.equal(executionContext({agent}).cwd, fs.realpathSync(moved));
  directory.host = () => ({id: 'other-host', cwd: moved});
  assert.throws(() => executionContext({agent}), /SESSION_ISOLATION_REQUIRED/);
  directory.host = () => undefined;
  delete agent.session.header.cwd;
  assert.throws(() => executionContext({agent}), /SESSION_ISOLATION_REQUIRED/);
});

test('Standard admits the selected backend design before creating a work copy and reuses a complete layout', async t => {
  const f=await fixture(t);
  f.store.agentModeOf=()=> 'standard';
  const native=path.join(f.root,'design');
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native,'core.v'),'module core(input clk); endmodule\n');
  fs.writeFileSync(path.join(native,'design.sdc'),'create_clock -name clk -period 10 [get_ports clk]\n');
  const definition={functionalSpec:'Implement the clocked design',period:10,sdcPolicy:'fixed',
    execution:{mode:'physical-only'},acceptance:{policy:'physical-signoff'}};
  const blocked=await f.call('task_propose',{project_path:'design',definition});
  assert.match(JSON.stringify(blocked.content),/PROJECT_PREFLIGHT_REQUIRED/);
  assert.equal(f.store.forExec({agent:f.agent}).task(),null);
  assert.match(JSON.stringify((await f.call('project_prepare')).content),/PROJECT_PREFLIGHT_REQUIRED/);
  const preflight={top:'core',clock:'clk',period:10,sources:['core.v'],sdc:'design.sdc',
    workload:{description:'Clock the DUT for eight cycles',tb:[
      '`timescale 1ns/1ps','module tb;', '`include "capture.svh"',
      'reg clk=0; core dut(clk); always #(`PERIOD_NS/2.0) clk=~clk;',
      'initial begin @(negedge clk); capture; repeat(8) @(negedge clk); $display("WORKLOAD_PASS"); $finish; end endmodule',
    ].join('\n')}};
  const result=await f.call('project_prepare',{intent:'backend',preflight});
  assert.equal(result.isError,false,JSON.stringify(result.content));
  const work=result.value.workFolder;
  assert.deepEqual(fs.readdirSync(native).sort(),['core.v','design.sdc']);
  for(const name of ['rtl/core.v','constraints/pnr.sdc','tests/power/tb.sv','orfs.json'])
    assert.ok(fs.existsSync(path.join(work,name)),name);
  const confirmed=await f.call('task_propose',{project_path:'design',definition});
  assert.equal(confirmed.value.confirmed,true,JSON.stringify(confirmed.content));
  const session=f.store.forExec({agent:f.agent});
  const {prepareDesign}=await import('../../engine/runner/design.mjs');
  const {enforceRequirements}=await import('../../engine/runner/task.mjs');
  const admitted=prepareDesign({...session.spec(),verificationPolicy:'physical-signoff',requireWorkload:true},{config:'orfs.json'});
  const identity=enforceRequirements(session.taskDir,admitted,{verificationPolicy:'physical-signoff',freeze:false});
  assert.equal(identity.rtlHashes['rtl/core.v'],session.task().sourceHashes['core.v']);
  // A different session can admit those exact prepared inputs directly.
  fs.cpSync(work,path.join(f.root,'prepared'),{recursive:true});
  const other={...f.agent,id:'prepared-session'};
  const ready=await f.call('project_prepare',{path:'prepared',intent:'backend'},other);
  assert.equal(ready.isError,false,JSON.stringify(ready.content));
  assert.deepEqual(fs.readFileSync(path.join(ready.value.workFolder,'orfs.json')),fs.readFileSync(path.join(work,'orfs.json')));
});

test('Standard leaves RTL-only work alone and adapts an existing draft from its edited RTL', async t => {
  const f=await fixture(t);
  f.store.agentModeOf=()=> 'standard';
  const first=await f.call('project_prepare',{intent:'general'});
  const draft=first.value.workFolder;
  assert.ok(!fs.existsSync(path.join(draft,'tests/power/tb.sv')));
  const edited='module design(input clk); endmodule\n';
  fs.writeFileSync(path.join(draft,'design.v'),edited);
  assert.match(JSON.stringify((await f.call('project_prepare',{intent:'backend'})).content),/PROJECT_PREFLIGHT_REQUIRED/);
  const plan={top:'design',clock:'clk',period:10,sources:['design.v'],workload:{description:'Eight cycles'}};
  assert.match(JSON.stringify((await f.call('project_prepare',{preflight:plan})).content),/workload.tb/);
  assert.equal(f.store.forExec({agent:f.agent}).task().workFolder,draft);
  plan.workload.tb='module tb; reg clk=0; design dut(clk); endmodule';
  const adapted=await f.call('project_prepare',{preflight:plan});
  assert.equal(adapted.isError,false,JSON.stringify(adapted.content));
  assert.equal(fs.readFileSync(path.join(adapted.value.workFolder,'rtl/design.v'),'utf8'),edited);
  assert.equal(fs.readFileSync(path.join(draft,'design.v'),'utf8'),edited);
  assert.equal(f.store.forExec({agent:f.agent}).task().requirementsStatus,'draft');
});

test('native ORFS intake preserves the project and all physical inputs with or without a power workload', async t => {
  const {hasNativeOrfs,hasPowerInputs,needsPowerPreflight,projectSnapshot,taskSource} =
    await import('../../engine/runner/api/tasks.mjs');
  const {prepareDesign}=await import('../../engine/runner/design.mjs');
  const f=await fixture(t);
  f.store.agentModeOf=()=> 'standard';
  const source=path.join(f.root,'physical');
  const sdc='create_clock -name clk -period 10 [get_ports clk]\n';
  const config={DESIGN_NAME:'core',CLOCK_PORT:'clk',CLOCK_PERIOD:10,
    VERILOG_FILES:['dir::rtl/*.v','dir::macro/stub.v'],VERILOG_INCLUDE_DIRS:['dir::rtl/include'],
    PNR_SDC_FILE:'dir::constraints/clock.sdc',SIGNOFF_SDC_FILE:'dir::constraints/signoff.sdc',
    ADDITIONAL_LEFS:['dir::macro/unit.lef'],ADDITIONAL_LIBS:['macro/unit.lib'],
    ADDITIONAL_GDS:['dir::macro/unit.gds'],ADDITIONAL_CDL:['dir::macro/unit.cdl'],
    MACRO_PLACEMENT_TCL:'scripts/place.tcl'};
  const physical={'rtl/core.v':[
    '`include "defs.vh"', 'module core(input clk);',
    'initial $readmemh("rom/init.mem",words);', '// $readmemb("unused.mem",words);', 'endmodule',
  ].join('\n'),'rtl/include/defs.vh':'`include "../../shared/width.svh"',
    'shared/width.svh':'// nested include','rom/init.mem':'3f\n','scripts/place.tcl':'# placement',
    'macro/stub.v':'// black box','macro/unit.lef':'LEF','macro/unit.lib':'LIB',
    'macro/unit.gds':Buffer.from([0,255,13,10,7]),'macro/unit.cdl':'CDL',
    'constraints/clock.sdc':sdc,'constraints/signoff.sdc':sdc,'orfs.json':JSON.stringify(config,null,2)};
  const original={...physical,'README.md':'original instructions','rom/unused.mem':'00\n',
    'chipgo-input.json':JSON.stringify({design:{config:'orfs.json'},verification_policy:'physical-signoff'}),
    'chipgo-evaluation-input.json':JSON.stringify({top:'core',provenance:'support/provenance.json'}),
    'support/provenance.json':'{"original":true}','support/integration.json':'{}'};
  for(const [name,value] of Object.entries({...original,'.env':'excluded'})){
    const file=path.join(source,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,value);
  }
  const snapshot=projectSnapshot(source);
  assert.equal(hasNativeOrfs(source),true);
  assert.equal(hasPowerInputs(source),false);
  assert.equal(needsPowerPreflight(source),false);
  assert.equal(needsPowerPreflight(source,{requireWorkload:true}),true);
  for(const power of [false,true]){
    const owner={...f.agent,id:'native-'+power};
    const preflight=power ? {workload:{description:'fixture',tb:'module tb; endmodule'}} : undefined;
    const result=await f.call('project_prepare',{path:'physical',intent:'backend',preflight},owner);
    assert.equal(result.isError,false,JSON.stringify(result.content));
    const work=result.value.workFolder;
    const task=f.store.forExec({agent:owner}).task();
    assert.deepEqual(taskSource(task),{kind:'local-snapshot',...snapshot});
    assert.equal(fs.existsSync(path.join(work,'.env')),false);
    assert.equal(hasPowerInputs(work),power);
    assert.equal(needsPowerPreflight(work),false);
    for(const [name,value] of Object.entries(original))
      assert.deepEqual(fs.readFileSync(path.join(work,name)),Buffer.from(value),name);
    const admitted=prepareDesign({projectFolder:work,traceDir:path.join(f.root,'trace-'+power),
      verificationPolicy:'physical-signoff',requireWorkload:power},{config:'orfs.json'});
    assert.equal(fs.existsSync(path.join(admitted.dir,'power-policy.json')),power);
    assert.equal(fs.existsSync(path.join(admitted.dir,'rom/unused.mem')),false);
    for(const [name,value] of Object.entries(physical))
      assert.deepEqual(fs.readFileSync(path.join(admitted.dir,name)),Buffer.from(value),name);
    fs.writeFileSync(path.join(work,'constraints/clock.sdc'),'work copy edit');
    assert.deepEqual(projectSnapshot(source),snapshot);
  }
  fs.unlinkSync(path.join(source,'macro/unit.gds'));
  assert.throws(()=>needsPowerPreflight(source),/DESIGN_INPUT_MISSING.*unit\.gds/);
});

test('real host guard denies all execution routes before confirmation, including nested dispatch', async t => {
  const f = await fixture(t);
  const {confirmationReason} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  assert.match(confirmationReason(f.store,{name:'run_code',agent:f.agent}),/TASK_CONFIRMATION_REQUIRED/);
  for (const name of ['pwsh', 'bash', 'write', ...extraHostTools, 'subagent', 'mcp_unknown_execute', 'project_run', 'eda_begin']) {
    const result = await f.call(name, {}, f.agent, {parent: Symbol('ptc-parent')});
    assert.equal(result.isError, true, name);
    assert.match(JSON.stringify(result.content), /TASK_CONFIRMATION_REQUIRED/, name);
  }
  assert.equal(f.executions(), 0);
  assert.equal(f.questions(), 0, 'denial directs the model to task_propose; no hidden approval');
  assert.equal((await f.call('read')).isError, true);
  assert.equal((await f.call('job_output')).isError, true);
  await f.call('project_prepare');
  fs.mkdirSync(path.join(f.root, 'evidence'));
  assert.equal((await f.call('eda_register_external', {evidence_dir:'evidence'})).isError, false);
  assert.equal((await f.call('pwsh')).isError, true, 'registration and an existing draft are not confirmation');
});

test('decline, custom answer, empty answer and cancelled confirmation never unlock execution', async t => {
  const f = await fixture(t);
  const definition = {functionalSpec:'preserve RTL, Nangate45, report all open checks', interfaceSpec:'clk', period:2.5};
  for (const answer of [{answers:[]}, {answers:[{selected:['Request changes']}]}, {answers:[{selected:['Confirm and run'],custom:'change clock'}]}]) {
    f.answer(answer);
    const result = await f.call('task_propose', {definition});
    assert.equal(result.value.confirmed, false);
    assert.equal((await f.call('pwsh')).isError, true);
  }
  const cancel = new AbortController();
  f.answer(() => {cancel.abort(); return {answers:[{selected:['Confirm and run']}]};});
  assert.equal((await f.call('task_propose', {definition}, f.agent, {signal:cancel.signal})).isError, true);
  assert.equal(f.store.forExec({agent:f.agent}).task().requirementsStatus, 'draft');
});

test('desktop confirmations follow the active locale and only accept the displayed approval', async t => {
  const f = await fixture(t);
  const previous = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-confirmation-'));
  process.env.DSH_HOME = home;
  t.after(() => {
    fs.rmSync(home, {recursive:true, force:true});
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  const profile = path.join(process.env.DSH_HOME, 'profiles', 'eda-studio');
  fs.mkdirSync(profile, {recursive:true});
  const definition = {functionalSpec:'fixture', period:10};
  for (const [locale, expected, description, other] of [
    ['zh', '确认并执行', '物理检查', 'Confirm and run'],
    ['en', 'Confirm and run', 'Physical checks', '确认并执行'],
  ]) {
    fs.writeFileSync(path.join(profile,'cordis.patch.yml'), JSON.stringify([{id:'locale',config:{preference:locale}}]));
    f.answer(({questions:[question]}) => {
      assert.equal(question.options[0].label, expected);
      assert.ok(question.detail.includes(description));
      return {answers:[{selected:[other]}]};
    });
    const response = await f.call('task_propose', {definition});
    assert.equal(response.isError, false, JSON.stringify(response.content));
    assert.equal(response.value.confirmed, false);
  }
});

test('human confirmation persists per session; parent references cannot transfer execution rights', async t => {
  const f = await fixture(t);
  const result = await f.call('task_propose', {definition:{functionalSpec:'fixture confirmed scope', period:10}});
  assert.equal(result.isError, false);
  assert.equal(result.value.confirmed, true);
  assert.equal((await f.call('pwsh')).isError, true);
  const {confirmationReason: reason} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  assert.match(reason(f.store, {name:'write',agent:f.agent}), /PROJECT_WORK_COPY_REQUIRED/);
  assert.equal(reason(f.store, {name:'project_run',agent:f.agent}), undefined);
  const other = {id:'session-b', session:{header:{cwd:f.root}}};
  assert.equal((await f.call('pwsh', {}, other)).isError, true);
  const child = {...other, parentAgent:f.agent};
  assert.equal((await f.call('pwsh', {}, child)).isError, true);
  assert.match(reason(f.store, {name:'project_run',agent:child}), /ANALYST_SCOPE_EXPIRED/);
  const another = path.join(f.root, 'other'); fs.mkdirSync(another);
  assert.equal((await f.call('pwsh', {}, {id:'child-other-project',parentAgent:f.agent,session:{header:{cwd:another}}})).isError, true);
  const {SessionStore} = await import('../../plugins/dsh/agent/src/state.mjs');
  const {confirmationReason} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const reattached = new SessionStore({workspace:f.root, access:'full-access'});
  try { assert.match(confirmationReason(reattached,{name:'bash',agent:f.agent}), /PROJECT_WORK_COPY_REQUIRED/); }
  finally { reattached.dispose(); }
  const task=f.store.forExec({agent:f.agent}).task();
  assert.equal(task.confirmation.sessionId, 'session-a');
  assert.match(task.confirmation.callId, /^fixture-task_propose-\d+$/);
  assert.equal(f.questions(), 1, 'same confirmed task does not require repeated questions');
});

test('legacy unconfirmed workbench run is visibly pending confirmation, never retroactively approved', async () => {
  const {statusBanner} = await import('../../plugins/dsh/workbench/src/format.mjs');
  const banner=statusBanner({state:'external-reported-pass',verdictPassed:true}, {status:'ok',task:{requirementsStatus:'draft',version:1,definition:{}}}, []);
  assert.equal(banner.title,'设计任务尚未确认');
  assert.equal(banner.action,'confirm');
});

test('malformed nested task fields fail before asking for confirmation', async t => {
  const f = await fixture(t);
  for (const fields of [{interfaceSpec:['clk']}, {limits:[]}, {limits:{max_area:-1}}, {period:'20'}]) {
    const result = await f.call('task_propose', {definition:{functionalSpec:'original RTL behavior',...fields}});
    assert.equal(result.isError, true);
  }
  assert.equal(f.questions(), 0);
  assert.equal(f.store.forExec({agent:f.agent}).task().requirementsStatus, 'draft');
});

test('host reads and unknown executors cannot leak session caches even after full-access confirmation',async t=>{
  const f=await fixture(t);
  await f.call('task_propose',{definition:{functionalSpec:'isolated task',interfaceSpec:'clk',period:10}});
  for(const name of ['read','glob','grep','job_output','job_list','working_directory','mcp_unknown_execute']){
    const {confirmationReason}=await import('../../plugins/dsh/agent/src/confirmation.mjs');
    assert.match(confirmationReason(f.store,{name,agent:f.agent,arguments:{path:'D:/profile/dsh-home/storages/session_projcache',pattern:'SECRET'}}),/SESSION_ISOLATION_REQUIRED/);
  }
  assert.equal((await f.call('project_search',{query:'SECRET'})).isError,false);
  assert.equal(f.executions(),0);
});

test('project_run omits platform selection, accepts saved calls and rejects host execution', async t => {
  const f = await fixture(t);
  const {parameters} = f.runtime.get('project_run', f.agent);
  assert.ok(parameters.properties.program);
  assert.equal(Object.hasOwn(parameters.properties, 'platform'), false);
  const task = await f.call('task_propose', {definition: {functionalSpec: 'isolated task', interfaceSpec: 'clk', period: 10}});
  assert.equal(task.value.confirmed, true);
  const session = f.store.forExec({agent: f.agent});
  const run = t.mock.method(session.projectOrThrow(), 'run', async () => ({code: 0}));
  const args = {program: 'probe', args: ['--version']};
  for (const request of [args, {...args, platform: 'wsl'}]) {
    const result = await f.call('project_run', request);
    assert.equal(result.isError, false, JSON.stringify(result.content));
  }
  const denied = await f.call('project_run', {...args, platform: 'windows'});
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied.content), /PROJECT_WORK_COPY_REQUIRED/);
  assert.equal(run.mock.callCount(), 2);
  for (const {arguments: [forwarded]} of run.mock.calls) {
    assert.equal(forwarded.program, args.program);
    assert.equal(Object.hasOwn(forwarded, 'platform'), false);
  }
});

test('a native batch keeps project access but cannot switch hosts or open an unscoped tool after confirmation', async t => {
  const f = await fixture(t);
  await f.call('task_propose', {definition: {functionalSpec: 'isolated task', interfaceSpec: 'clk', period: 10}});
  const names = ['eda_hello', ...extraHostTools, 'eda_workspace_info'];
  const calls = names.map((name, index) => ({type: 'tool-call', id: 'batch-' + index, name, arguments: '{}'}));
  const {results} = await f.runtime.execute({agent: f.agent, calls, signal: new AbortController().signal});
  assert.equal(results.length, names.length);
  for (const [index, {callId, result}] of results.entries()) {
    const name = names[index];
    assert.equal(callId, calls[index].id);
    assert.equal(result.isError, extraHostTools.includes(name), name);
    if (result.isError) assert.match(JSON.stringify(result.content), /SESSION_ISOLATION_REQUIRED/, name);
  }
  assert.equal(f.executions(), 0);
});

test('automatic skill reads require an owned execution and a bundled catalog entry', async () => {
  const {installConfirmationGuard} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const hooks = new Map();
  const agent = {};
  const cwd = path.resolve('fixture-project');
  let guard;
  let entry = {
    name: 'floorplan-routability', source: 'bundled', invocation: {modelInvocable:true},
    path: path.resolve(__dirname, '../builtin-skills/floorplan-routability/SKILL.md'),
  };
  const context = {
    tools: {guard: callback => { guard = callback; }},
    on: (key, callback) => hooks.set(key, callback),
    get: name => {
      assert.equal(name, 'skills');
      return {list: async options => {
        assert.equal(options.cwd, cwd);
        assert.equal(options.scope, agent);
        return [entry];
      }};
    },
  };
  installConfirmationGuard(context, {forExec: () => ({cwd})});
  const execution = {name:'skill',agent,arguments:{name:entry.name}};
  const pre = hooks.get('tools/pre-execute');
  const allow = async () => ({kind:'allow'});
  assert.match(guard(execution), /Only bundled ChipGO skills/);
  assert.equal((await pre(execution, allow)).kind, 'allow');
  assert.equal(guard(execution), undefined);
  assert.match(guard({...execution}), /Only bundled ChipGO skills/);
  entry = {...entry, source:'project-agents', path:path.join(cwd, 'SKILL.md')};
  assert.equal((await pre({...execution}, allow)).kind, 'deny');
  assert.equal((await pre({...execution,agent:undefined}, allow)).kind, 'deny');
  assert.equal((await pre({...execution,arguments:{name:'../SKILL.md'}}, allow)).kind, 'deny');
});

async function teamFixture(t,admitted=false){
  const f=await fixture(t);
  const {installCollaboration}=await import('../../plugins/dsh/agent/src/collaboration.mjs');
  const {confirmationReason}=await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const hooks=new Map(),agents=new Map();
  const ctx={
    agents,on:(event,fn)=>hooks.set(event,fn),
    subagents:{rootOf:agent=>agents.get(agent.id)===agent?f.agent:null,namesOf:()=>({self:'timing-1'})},
    agentTeams:{isEnabled:()=>ctx.enabled},enabled:true,
  };
  installCollaboration(ctx,f.store);
  const denied=(agent,name)=>confirmationReason(f.store,{agent,name});
  assert.match(denied(f.agent,'subagent'),/TASK_CONFIRMATION_REQUIRED/);
  fs.writeFileSync(path.join(f.root,'report.txt'),'original');
  const result=await f.call('task_propose',{definition:{functionalSpec:'Check scope only',period:10}});
  assert.equal(result.value.confirmed,true);
  const owner=f.store.forExec({agent:f.agent});
  const write=task=>fs.writeFileSync(path.join(owner.taskDir,'task.json'),JSON.stringify(task));
  if(admitted)write({...owner.task(),requirementHash:'design-a'});
  const start=(id='analyst-a',overrides={})=>{
    const agent={id,session:{header:{cwd:f.root,parentSession:f.agent.id,origin:'subagent',delegationDepth:1,...overrides}}};
    agents.set(id,agent);
    hooks.get('subagent/start')({id});
    return agent;
  };
  return {...f,ctx,hooks,owner,start,write,denied};
}

test('only a live, direct DSH analyst may read its confirmed work copy and team board',async t=>{
  const f=await teamFixture(t);
  const {toolAvailability}=await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const {analysisRead}=await import('../../plugins/dsh/agent/src/collaboration.mjs');
  const {agent:lead,owner,start,denied,ctx,store}=f;
  const child=start();
  assert.equal(denied(lead,'subagent_fork'),undefined);
  assert.equal(denied(lead,'team_task_update'),undefined);
  const filter=toolAvailability(store,{agent:child});
  for(const name of ['team_task_get','team_task_list','project_read','project_search','project_list']){
    assert.equal(filter.allows(name),true,name);
    assert.equal(denied(child,name),undefined);
  }
  for(const name of ['project_write','project_edit','project_run','subagent','subagent_fork','send_message',
    'team_task_create','team_task_update','eda_stage','eda_review','eda_verify','eda_recover','eda_cancel','eda_begin',
    'bash','read','skill','run_code','task_propose','design_summary','eda_evidence','mcp_unknown_execute']){
    assert.equal(filter.allows(name),false,name);
    assert.match(denied(child,name),/ANALYST_READ_ONLY/);
  }
  const file=path.join(owner.task().workFolder,'report.txt');
  fs.writeFileSync(file,'work copy');
  assert.equal((await f.call('project_read',{path:'report.txt'},child)).value.text,'work copy');
  assert.equal((await f.call('project_read',{path:'../task.json'},child)).isError,true);
  assert.equal((await f.call('project_write',{path:'report.txt',text:'overwrite'},child)).isError,true);
  assert.equal(fs.readFileSync(file,'utf8'),'work copy');
  assert.equal((await f.call('subagent',{},child)).isError,true);
  assert.equal(f.executions(),0);
  fs.mkdirSync(path.join(f.root,'other'));
  for (const invalid of [{...child},start('other',{cwd:path.join(f.root,'other')}),start('nested',{delegationDepth:2}),start('fake',{parentSession:'bad'})])
    assert.match(denied(invalid,'project_read'),/ANALYST_SCOPE_EXPIRED/);
  ctx.enabled=false;
  assert.match(denied(child,'team_task_list'),/EXPIRED/);
  assert.match(denied(lead,'subagent'),/Enable Agent Team/);
  ctx.enabled=true;
  lead.session.snapshotEvents=()=>[{type:'plan/mode',data:{active:true}}];
  assert.match(denied(child,'project_list'),/EXPIRED/);
  lead.session.snapshotEvents=()=>[];
  await assert.rejects(analysisRead(store,{agent:child},'project_list',{},async()=>{
    f.write({...owner.task(),requirementHash:'admitted'});
    return 'stale';
  }),/ANALYST_SCOPE_EXPIRED/);
  assert.match(denied(start(),'project_list'),/EXPIRED/);
  const fresh=start('fresh');
  assert.equal(denied(fresh,'design_summary'),undefined);
  f.write({...owner.task(),version:2});
  assert.match(denied(fresh,'design_summary'),/EXPIRED/);
});

test('admitted analysts read the lead SDS and owned reports without committing, recovering or changing runs',async t=>{
  const f=await teamFixture(t,true);
  const {runPaths,engineRunDir}=await import('../../plugins/dsh/agent/src/runs.mjs');
  const {coreFor}=await import('../../plugins/dsh/agent/src/core-binding.mjs');
  const {artifactReference}=await import('../../engine/runner/report-index.mjs');
  const {owner,store}=f,child=f.start(),task=owner.task();
  const core=coreFor(store,owner);
  try{
    const view=await core.db.view();
    core.sync=()=>{throw Error('Child must not sync')};
    const summary=await f.call('design_summary',{input:{}},child);
    assert.equal(summary.isError,false,JSON.stringify(summary));
    assert.deepEqual(summary.value.scope,view.scope);
    assert.equal(fs.existsSync(path.join(owner.taskDir,'design-state','v'+task.version,'monitor.json')),false);
    for(const name of ['experiment_fork','baseline_promote','hypothesis_propose','baseline_rollback','experiment_finish']){
      assert.match(f.denied(child,name),/ANALYST_READ_ONLY/);
      await assert.rejects(core.execute(name,{},{analysis:true}),/ANALYST_READ_ONLY/);
    }
    const runId='run-observation',tag='report-a';
    const paths=runPaths(owner,runId);
    const job=engineRunDir(owner.workspace,tag);
    fs.mkdirSync(paths.dir,{recursive:true});
    fs.mkdirSync(job,{recursive:true});
    const run={runId,tag,taskId:task.id,taskVersion:task.version,sessionId:owner.sessionId};
    fs.writeFileSync(paths.runFile,JSON.stringify(run));
    const state=JSON.stringify({status:'running',supervisorPid:0});
    fs.writeFileSync(paths.stateFile,state);
    fs.writeFileSync(path.join(job,'timing.rpt'),'Timing evidence sample');
    const ref=artifactReference('timing.rpt',tag);
    for(const args of [{run:runId,path:'timing.rpt'},{evidence_id:ref.evidenceId}]){
      const read=await f.call('eda_read',args,child);
      assert.equal(read.isError,false,JSON.stringify(read));
      assert.match(JSON.stringify(read.value),/Timing evidence sample/);
    }
    assert.equal((await f.call('eda_inspect',{run:tag},child)).isError,false);
    assert.equal((await f.call('eda_read',{run:tag,path:'../task.json'},child)).isError,true);
    fs.writeFileSync(paths.runFile,JSON.stringify({...run,taskVersion:2}));
    assert.equal((await f.call('eda_read',{run:tag,path:'timing.rpt'},child)).isError,true);
    assert.equal((await f.call('eda_read',{evidence_id:ref.evidenceId},child)).isError,true);
    assert.equal(fs.readFileSync(paths.stateFile,'utf8'),state);
    assert.equal(fs.existsSync(paths.recoveryFile),false);
    assert.equal((await core.db.view()).sequence,view.sequence);
  } finally {await core.db.close();}
});

test('different analysts with equal event sequences charge the lead task and preserve its delivery reserve',async t=>{
  const f=await teamFixture(t);
  const {installTaskCost}=await import('../../plugins/dsh/agent/src/task-cost.mjs');
  const {costBudget}=await import('../../core/src/policy/cost-budget.mjs');
  installTaskCost(f.ctx,f.store);
  const task=f.owner.task();
  task.definition.execution={cost_budget:{limits:{outputTokens:24},reserve:{outputTokens:6}}};
  f.write(task);
  const a=f.start(),b=f.start('analyst-b');
  const request=agent=>f.hooks.get('agent/request')({agent,turn:1,step:1},async()=>({model:'fixture',maxTokens:32}));
  const message=(agent,outputTokens)=>f.hooks.get('session/event')(agent.session,
    {seq:1,time:Date.now(),type:'assistant/message',data:{turn:1,step:1,usage:{outputTokens}}});
  const caps=await Promise.all([request(a),request(b)]);
  assert.deepEqual(caps.map(r=>r.maxTokens),[4,3]);
  assert.equal((await request(f.agent)).maxTokens,11);
  message(a,3);message(b,3);
  assert.equal(f.owner.lastUsageRef,null);
  assert.equal((await request(f.agent)).maxTokens,12);
  message(f.agent,12);
  const budget=costBudget(f.owner.taskDir,task);
  assert.equal(budget.modelCalls,3);
  assert.equal(budget.byPhase.diagnosis.outputTokens,6);
  assert.equal(budget.totals.outputTokens,18);
  await assert.rejects(request(a),/ANALYST_TASK_UNAVAILABLE/);
  assert.equal((await request(f.agent)).maxTokens,6);
});

test('specialist suggestions use actual current verifier failures and keep the lead in control', async()=>{
  const {reviewRoles}=await import('../../plugins/dsh/agent/src/collaboration.mjs');
  const task={requirementHash:'sealed',definition:{}};
  const verdict={passed:false,timing_pass:false,failed_physical:['electrical']};
  const run={status:'failed',engineState:{current_verdict:verdict}};
  assert.deepEqual(reviewRoles(run,task),[]);
  verdict.failed_physical.push('route_or_klayout_drc');
  assert.deepEqual(reviewRoles(run,task),['timing','physical']);
  task.definition.optimization={mode:'pareto'};
  assert.deepEqual(reviewRoles(run,task),['timing','physical','ppa']);
  verdict.functional_pass=false;
  assert.deepEqual(reviewRoles(run,task),['timing','physical','rtl']);
  assert.deepEqual(reviewRoles({...run,status:'running'},task),[]);
  assert.deepEqual(reviewRoles(run,{}),[]);
  verdict.passed=true;
  assert.deepEqual(reviewRoles(run,task),[]);
});

test('a forged fork approval never reaches the runner', async () => {
  const {dispatchFork} = await import('../../core/src/commands.mjs');
  const request = {api: 1, taskId: 'job', version: 1, operationKey: 'k', args: {approved: true}};
  const scope = {task: 'job', version: 1, owner: 'lead', hash: 'confirmed'};
  const runOnce = () => assert.fail('dispatched');
  for (const authorized of [null, {...scope, owner: ''}, {...scope, hash: ''}, {...scope, hash: true},
    {...scope, version: 2}, {...scope, task: 'other'}]) {
    await assert.rejects(dispatchFork(request, {authorizeFork: async () => authorized, runOnce}), /DENIED/);
  }
  for (const operationKey of ['', 'a'.repeat(129), 'bad key', 1]) {
    await assert.rejects(dispatchFork({...request, operationKey}, {
      authorizeFork: () => assert.fail('invalid key reached approval'), runOnce,
    }), /INVALID_REQUEST/);
  }
  const receipt = {started: true};
  assert.equal(await dispatchFork(request, {
    authorizeFork: async () => scope,
    runOnce(bound, operation) {
      assert.deepEqual(bound, scope);
      assert.deepEqual(operation, request);
      return receipt;
    },
  }), receipt);
});
