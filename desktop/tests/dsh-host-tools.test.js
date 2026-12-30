// ChipGO host-plugin tests for the official DSH web profile.
//
// These tests load plugins/dsh/agent/src/host.mjs with a stub Cordis context and
// exercise the pure/read-only tools plus the durable run manager. The durable
// supervisor is a real detached child process, but it is pointed at
// ../plugins/dsh/agent/tests/fixtures/fake-bridge.mjs. The tests require no Electron, network
// access, Docker daemon or real EDA flow.
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const desktop = path.resolve(__dirname, '..');
const hostPlugin = require('../../plugins/dsh/agent/package.json');
const fakeBridge = path.join(desktop, '../plugins/dsh/agent/tests/fixtures/fake-bridge.mjs');
const hostModuleUrl = pathToFileURL(path.join(desktop, '../plugins/dsh/agent/src/host.mjs')).href;
const runsModuleUrl = pathToFileURL(path.join(desktop, '../plugins/dsh/agent/src/runs.mjs')).href;
const stateModuleUrl = pathToFileURL(path.join(desktop, '../plugins/dsh/agent/src/state.mjs')).href;
const readModelModuleUrl = pathToFileURL(path.join(desktop, '../plugins/dsh/agent/src/read-model.mjs')).href;

const workspaces = [];
const stores = [];
const environments = {...process.env};

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

test('environment reports coalesce checks, keep session scope and redact credentials', async () => {
  const {createEnvironmentChecks}=await import('../../plugins/dsh/agent/src/environment-report.mjs');
  const workspace=makeWorkspace('environment-report');
  let calls=0;
  const reports=createEnvironmentChecks({workspace,distro:'Example',collect:async options=>{
    calls++;
    assert.equal(options.inspectRuntime,true);
    return {at:'2026-12-02T01:00:00.000Z',checks:[
      {id:'docker-engine',label:'Docker',status:'fail',detail:'Bearer synthetic-value; api_key="fake key value"; https://test:pass@example.test/'},
      {id:'pdk-rules',label:'PDK',status:'skip',detail:'Missing prerequisite'},
    ]};
  }});
  assert.equal(reports.read('session-other'),null);
  const [report,duplicate]=await Promise.all([reports.run('session-check'),reports.run('session-check')]);
  assert.equal(calls,1);
  assert.deepEqual(duplicate,report);
  assert.equal(report.status,'blocked');
  assert.deepEqual(report.counts,{pass:0,fail:1,warn:0,skip:1});
  assert.doesNotMatch(JSON.stringify(report),/synthetic-value|fake key value|test:pass/);
  assert.deepEqual(reports.read('session-check'),report);
  assert.equal(reports.read('session-other'),null);
});

test('environment preflight runs the pinned image and PDK doctor without a flow run', async () => {
  const {collectPreflight,resolvePinnedImage}=await import('../../plugins/dsh/agent/src/preflight.mjs');
  const workspace=path.dirname(desktop);
  const pin=resolvePinnedImage(workspace);
  const commands=[];
  const checked=await collectPreflight({workspace,platform:'linux',deep:true,inspectRuntime:true,
    exec:async(executable,args)=>{
      commands.push([executable,...args]);
      const stdout=args[0]==='info'?'24.0.0':args[0]==='image'?pin.expectedId:
        JSON.stringify({passed:true,platform:'nangate45',image_id:pin.expectedId,
          versions:{openroad:'OpenROAD',yosys:'Yosys',klayout:'KLayout'}});
      return {code:0,stdout};
    },
  });
  assert.deepEqual(checked.checks.map(row=>[row.id,row.status]),[
    ['workspace-files','pass'],['docker-engine','pass'],
    ['docker-image','pass'],['tool-chain','pass'],['pdk-rules','pass'],
  ]);
  assert.ok(commands.some(args=>args[0]==='python3' && args.at(-2).endsWith('doctor.py') && args.at(-1)==='--managed-setup'));
  assert.equal(commands.filter(args=>args[1]==='run').length,0,'doctor already checks all three tools');
});

function makeWorkspace(label) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `dsh-host-tools-${label}-`)));
  workspaces.push(root);
  write(path.join(root, 'README.md'), '# fixture workspace\nhello eda\n');
  write(path.join(root, 'AGENTS.md'), 'fixture agent instructions\n');
  write(path.join(root, '.env'), 'DEEPSEEK_API_KEY=not-a-real-key\n');
  write(path.join(root, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');
  write(path.join(root, 'desktop/eda/engine.py'), '# fixture engine\n');
  write(path.join(root, 'desktop/eda/harness_bridge.py'), '# fixture bridge\n');
  write(path.join(root, 'desktop/eda/verify.py'), '# fixture verifier\n');
  write(path.join(root, 'rtl/demo/config.json'), JSON.stringify({DESIGN_NAME: 'demo_top', CLOCK_PORT: 'clk', CLOCK_PERIOD: 10, VERILOG_FILES: ['dir::demo.v'],CORE_UTILIZATION:30,PLACE_DENSITY:40}, null, 2));
  write(path.join(root,'rtl/demo/constraints/pnr.sdc'),'create_clock -name clk -period 10 [get_ports clk]\n');
  write(path.join(root,'rtl/demo/orfs.json'), JSON.stringify({...JSON.parse(readText(path.join(root,'rtl/demo/config.json'))),
    PNR_SDC_FILE:'dir::constraints/pnr.sdc',SIGNOFF_SDC_FILE:'dir::constraints/pnr.sdc'}));
  const projectDir=path.join(root,'rtl/demo');
  write(path.join(projectDir,'chipgo-input.json'),JSON.stringify({design:{config:'orfs.json'}}));
  write(path.join(projectDir,'chipgo-evaluation-input.json'),JSON.stringify({top:'demo_top',period_ns:10,design:{config:'orfs.json'}}));
  write(path.join(projectDir,'support/provenance.json'),JSON.stringify({kind:'local-snapshot'}));
  fs.mkdirSync(path.join(projectDir,'tests/power'),{recursive:true});
  fs.copyFileSync(path.join(desktop,'../engine/runner/workload-runner.py'),path.join(projectDir,'tests/power/run.py'));
  write(path.join(root, 'rtl/demo/demo.v'), 'module demo_top(input clk, output q);\\n  assign q = clk;\\nendmodule\\n');
  write(path.join(root, 'rtl/demo/tests/power/tb.sv'), [
    '`timescale 1ns/1ps','module tb; reg clk=0; wire q; demo_top dut(.clk(clk),.q(q));',
    'always #(`PERIOD_NS/2.0) clk=~clk;',
    'initial begin $display("VCD_WINDOW_START_NS 0"); $dumpfile("power.vcd"); $dumpvars(0,dut);',
    'repeat(8) @(negedge clk); $display("WORKLOAD_PASS"); $finish; end endmodule',
  ].join('\n'));
  write(path.join(root, 'rtl/demo/tb.v'), 'module tb;\\n  initial begin $display("FUNCTIONAL_PASS"); $finish; end\\nendmodule\\n');
  write(path.join(root, 'docs/notes.md'), 'route notes: timing closure evidence\\n');
  return root;
}

function fakeExec(sessionId, cwd, events = []) {
  const controller = new AbortController();
  return {
    agent: {
      id: sessionId,
      session: {header: {cwd}, snapshotEvents: () => events},
    },
    signal: controller.signal,
    callId: 'call-' + sessionId,
  };
}

function userMessageEvent(text) {
  return [{type: 'user/message', seq: 1, time: 1, data: {content: [{type: 'text', text}], source: {kind: 'user'}}}];
}

const askedQuestions = [];
const workspaceRegistrations = [];

async function applyPlugin(workspace, options = {}) {
  process.env.EDA_WORKSPACE = workspace;
  process.env.EDA_STUDIO_TEST_DATA = path.join(workspace, '.test-data');
  if (options.access) process.env.EDA_STUDIO_ACCESS = options.access;
  else delete process.env.EDA_STUDIO_ACCESS;
  const tools = new Map();
  const ctx = {
    tools: {guard: () => () => {}, register: definition => {
      assert.ok(definition?.name, 'tool definition must have a name');
      assert.ok(!tools.has(definition.name), 'duplicate tool registration: ' + definition.name);
      tools.set(definition.name, definition);
    }},
    workspaceRegistry: {create: directory => {workspaceRegistrations.push(directory);return {}; }},
    userQuestions: {ask: async request => {
      askedQuestions.push(request);
      if (options.answers?.length) return options.answers.shift();
      return {answers: [{selected: ['Confirm and run']}]};
    }},
    effect() {},
  };
  const host = await import(hostModuleUrl);
  host.applyHost(ctx,{admissionWorkload:options.admissionWorkload ?? (async()=>({passed:true,fixture:true})),probeExecutionTarget:options.probeExecutionTarget,drivingPinProbe:async({cell,pin})=>({valid:true,cell,pin,source:'fixture-lef',corrected:false}),acceptancePreflight:options.realAcceptancePreflight ? undefined : async()=>({ready:true,status:'fixture-ready',fixture:true}),probeResources:async(_session,args,signal)=>{
    assert.equal(args.minimum_memory_mib,16384);
    assert.ok(signal instanceof AbortSignal);
    return {admission:{ready:true,status:'fixture-ready',requiredMiB:16384,availableBudgetMiB:32768},fixture:true};
  }});
  return {tools, host, ctx};
}

async function call(tools, name, args, exec) {
  const definition = tools.get(name);
  assert.ok(definition, 'missing tool: ' + name);
  return definition.execute(args, {...exec,callId:require('node:crypto').randomUUID()});
}

test('registered flow prepares constraints and checks inputs without a built-in pin or memory probe',async t=>{
  const workspace=makeWorkspace('registered-inputs');
  const {tools}=await applyPlugin(workspace);
  const previous=process.env.CHIPGO_FLOW_REGISTRY;
  t.after(()=>{
    if(previous===undefined)delete process.env.CHIPGO_FLOW_REGISTRY;
    else process.env.CHIPGO_FLOW_REGISTRY=previous;
  });
  process.env.CHIPGO_FLOW_REGISTRY=path.join(desktop,'examples/flow/registry.json');
  const exec=fakeExec('registered-inputs',workspace);
  await call(tools,'project_prepare',{path:'rtl/demo'},exec);
  await call(tools,'task_propose',{definition:{functionalSpec:'clock mirror',interfaceSpec:'clk/q',period:10,flowProfile:'script-demo'}},exec);
  const sdc=await call(tools,'eda_sdc_prepare',{constraints:{clock:'clk'}},exec);
  assert.equal(sdc.binding.source,'assumed-input-transition');
  assert.ok(sdc.assumptions.includes('input_transition'));
  await assert.rejects(call(tools,'eda_sdc_prepare',{constraints:{clock:'clk',driving_cell:'INV'}},exec),/registered technology/);
  const check=await call(tools,'eda_config_check',{config:'config.json'},exec);
  assert.equal(check.technology,'demo');
  assert.equal(check.scope,'input-admission');
  assert.equal(check.memory.status,'unverified');
  const resources=await call(tools,'eda_resources',{minimum_memory_mib:1},exec);
  assert.equal(resources.admission.status,'host-memory');
});

test('physical run admits its power workload independently of functional verification',async()=>{
  const workspace=makeWorkspace('acceptance-gate');
  const {tools}=await applyPlugin(workspace,{realAcceptancePreflight:true});
  const exec=fakeExec('acceptance-gate',workspace);
  await call(tools,'project_prepare',{path:'rtl/demo'},exec);
  await call(tools,'task_propose',{definition:{functionalSpec:'clock mirror',interfaceSpec:'clk/q',period:10,limits:{},benchmark:{source:'https://example.test/chip',revision:'fixture-1'}}},exec);
  const design={config:'config.json'};
  const diagnostic=await call(tools,'eda_acceptance_preflight',{design},exec);
  assert.equal(diagnostic.status,'not-performed');
  assert.equal((await call(tools,'task_memory',{},exec)).task.requirements,null);
  await assert.rejects(call(tools,'eda_begin',{design:{...design,expected_config:{CLOCK_PERIOD:10}},expected_config:{CLOCK_PERIOD:20}},exec),/design\.expected_config\.CLOCK_PERIOD/);
  const started=await call(tools,'eda_begin',{design:{...design,expected_config:{CLOCK_PERIOD:10},testbench:'absent.v'}},exec);
  assert.deepEqual(started.deprecatedDesignFields,['testbench']);
  assert.equal(started.durable,true);
  assert.equal(started.acceptancePreparation.functional_simulation_required,false);
  assert.equal(started.taskIdentity.verificationPolicy,'physical-signoff');
  assert.equal(started.taskIdentity.benchmark.revision,'fixture-1');
  assert.equal(Object.values(started.taskIdentity.benchmark.rtlHashes)[0].length,64);
  assert.ok((await call(tools,'task_memory',{},exec)).task.requirements);
});

test('task target is probed before confirmation and a rejected workload never creates a run',async()=>{
  const workspace=makeWorkspace('target-and-workload');
  const probes=[];
  const {tools}=await applyPlugin(workspace,{probeExecutionTarget:async({flow})=>{
    probes.push(flow);
    return {passed:flow.sshTarget?.host!=='offline'};
  },admissionWorkload:async()=>({passed:false,error:'WORKLOAD_FAIL'})});
  const exec=fakeExec('task-target',workspace);
  await call(tools,'project_prepare',{path:'rtl/demo'},exec);
  const definition={functionalSpec:'clocked counter',period:10,pdk:'nangate45',acceptance:'physical-signoff'};
  const target={mode:'ssh',host:'offline',root:'/workspace'};
  const blocked=await call(tools,'task_propose',{definition,execution_target:target},exec);
  assert.equal(blocked.confirmed,false);
  target.host='cluster';
  const confirmed=await call(tools,'task_propose',{definition,execution_target:target},exec);
  assert.equal(confirmed.confirmed,true);
  const sessionDir=path.join(workspace,'desktop/eda/.runtime/dsh/task-target');
  assert.equal(JSON.parse(readText(path.join(sessionDir,'task/versions/v1/flow-profile.json'))).sshTarget.host,'cluster');
  const local=fakeExec('task-target-local',workspace);
  await call(tools,'project_prepare',{path:'rtl/demo'},local);
  await call(tools,'task_propose',{definition,execution_target:{mode:'local'}},local);
  assert.equal(probes.length,3);
  assert.equal(probes[2].sshTarget,undefined);
  const admission=await call(tools,'eda_begin',{design:{config:'orfs.json'}},local);
  assert.equal(admission.started,false);
  assert.equal(admission.failure_category,'power_workload_preflight');
  assert.equal((await call(tools,'eda_status',{},local)).current,null);
});

test('run discovery, guessed reports and runtime cache paths stay within the calling session',async()=>{
  const workspace=makeWorkspace('isolation');
  const {tools}=await applyPlugin(workspace);
  const project=path.join(workspace,'rtl/demo');
  const exec=fakeExec('isolated-reader',project);
  write(path.join(workspace,'desktop/eda/.runtime/runs/other-run/manifest.json'),JSON.stringify({benchmark:'OTHER_SESSION_SECRET'}));
  write(path.join(project,'session_projcache/sessions/other.json'),'OTHER_SESSION_SECRET');
  write(path.join(project,'dsh-home/storages/other.json'),'OTHER_SESSION_SECRET');
  const listing=await call(tools,'eda_runs',{},exec);
  assert.deepEqual(listing.evidence,[]);
  await assert.rejects(call(tools,'eda_run_report',{run:'other-run',path:'manifest.json'},exec),/SESSION_ISOLATION_REQUIRED/);
  await assert.rejects(call(tools,'eda_read',{run:'other-run',path:'manifest.json'},exec),/SESSION_ISOLATION_REQUIRED/);
  const tree=await call(tools,'eda_workspace_tree',{},exec);
  assert.equal(tree.root,fs.realpathSync(project));
  assert.ok(!tree.entries.some(e=>['desktop','session_projcache','dsh-home'].includes(e.name)));
  assert.deepEqual((await call(tools,'project_search',{query:'OTHER_SESSION_SECRET'},exec)).results,[]);
  for(const p of ['session_projcache/sessions/other.json','dsh-home/storages/other.json','../other/file'])
    await assert.rejects(call(tools,'project_read',{path:p},exec));
  const prepared=await call(tools,'project_prepare',{},exec);
  assert.ok(!fs.existsSync(path.join(prepared.workFolder,'session_projcache')));
});

let mainWorkspace;
let mainTools;
let mainHost;
let durableWorkspace;
let durableTools;
let sessionA;
let sessionB;

before(async () => {
  if (process.platform === 'win32') {
    // The detached supervisor needs the same fixture as the Host process.
    const fixture = path.join(__dirname, 'fixtures/dsh/native-transport.cjs');
    require(fixture);
    const preload = `--require="${fixture.replaceAll('\\', '/')}"`;
    process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ');
  }
  delete process.env.EDA_STUDIO_BRIDGE_COMMAND;
  delete process.env.EDA_STUDIO_SKIP_STAGE;
  delete process.env.EDA_STUDIO_CANCEL_GRACE_MS;
  mainWorkspace = makeWorkspace('main');
  const applied = await applyPlugin(mainWorkspace);
  mainTools = applied.tools;
  mainHost = applied.host;
  sessionA = fakeExec('session-a', mainWorkspace);
  sessionB = fakeExec('session-b', mainWorkspace);
  durableWorkspace = makeWorkspace('durable');
  process.env.EDA_STUDIO_BRIDGE_COMMAND = JSON.stringify([process.execPath, fakeBridge]);
  process.env.EDA_STUDIO_SKIP_STAGE = '1';
  process.env.EDA_STUDIO_CANCEL_GRACE_MS = '800';
  process.env.EDA_STUDIO_RUN_IDLE_MS = '600000';
  process.env.FAKE_ENGINE_ROOT = path.join(durableWorkspace, 'desktop/eda/.runtime/runs');
  const durable = await applyPlugin(durableWorkspace);
  durableTools = durable.tools;
});

after(() => {
  // Kill any supervisor still alive from a failed assertion, then remove temps.
  const killTree = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      if (process.platform === 'win32') require('node:child_process').spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
      else process.kill(pid, 'SIGKILL');
    } catch {}
  };
  for (const root of workspaces) {
    const runtime = path.join(root, 'desktop/eda/.runtime/dsh');
    if (!fs.existsSync(runtime)) continue;
    for (const session of fs.readdirSync(runtime, {withFileTypes: true})) {
      if (!session.isDirectory()) continue;
      const runsDir = path.join(runtime, session.name, 'runs');
      if (!fs.existsSync(runsDir)) continue;
      for (const run of fs.readdirSync(runsDir, {withFileTypes: true})) {
        if (!run.isDirectory()) continue;
        try {
          const heartbeat = JSON.parse(fs.readFileSync(path.join(runsDir, run.name, 'heartbeat.json'), 'utf8'));
          killTree(heartbeat.pid);
          killTree(heartbeat.bridgePid);
        } catch {}
      }
    }
  }
  for (const store of stores) {
    try { store.dispose(); } catch {}
  }
  for (const [key, value] of Object.entries(environments)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (!Object.hasOwn(environments, 'NODE_OPTIONS')) delete process.env.NODE_OPTIONS;
  for (const root of workspaces) {
    try { fs.rmSync(root, {recursive: true, force: true}); } catch {}
  }
});

// ── Tool inventory / host binding ──────────────────────────────────────────

test('activating engine tools does not recreate a deleted project registration',async()=>{
  assert.deepEqual(workspaceRegistrations,[]);
  const binding=await call(mainTools,'eda_host',{},sessionA);
  assert.equal(binding.workspace,mainWorkspace);
  assert.equal(binding.engine,true);
});

test('host plugin injects the user-question service used by confirmation and permission dialogs', () => {
  // task_propose and the workspace-write permission prompt call ctx.userQuestions.
  // Cordis only exposes declared services, so a missing inject entry breaks them.
  assert.ok(Array.isArray(mainHost.inject));
  assert.ok(mainHost.inject.includes('tools'));
  assert.ok(mainHost.inject.includes('workspaceRegistry'));
  assert.ok(mainHost.inject.includes('userQuestions'), 'ctx.userQuestions must be injected');
});

test('registers the full EDA tool inventory with definitions', () => {
  const required = [
    'eda_hello', 'eda_host', 'eda_runs', 'eda_run_report', 'eda_workspace_tree', 'eda_workspace_info',
    'project_prepare', 'project_list', 'project_read', 'project_search', 'project_write', 'project_edit', 'project_run',
    'eda_environment', 'task_propose', 'task_memory', 'task_note', 'task_revise',
    'eda_begin', 'eda_state', 'eda_plan', 'eda_functional', 'eda_stage', 'eda_inspect', 'eda_read',
    'eda_review', 'eda_restart', 'eda_power', 'eda_verify', 'eda_reverify',
    'eda_status', 'eda_cancel', 'eda_recover', 'run_report', 'run_summary',
    'eda_qor', 'eda_preflight',
  ];
  for (const name of required) assert.ok(mainTools.has(name), 'missing tool ' + name);
  for (const [name, definition] of mainTools) {
    assert.equal(typeof definition.execute, 'function', name + ' has execute');
    assert.ok(definition.description.length > 20, name + ' has an honest description');
    assert.ok(definition.output?.schema, name + ' declares an output schema');
  }
  assert.ok(askedQuestions.length >= 0);
});

test('eda_hello binds the calling DSH Session to an isolated state dir', async () => {
  const hello = await call(mainTools, 'eda_hello', {}, sessionA);
  assert.equal(hello.plugin, 'eda-studio');
  assert.equal(hello.pluginVersion, hostPlugin.version);
  assert.equal(hello.sessionId, 'session-a');
  assert.equal(hello.workspace, fs.realpathSync(mainWorkspace));
  assert.equal(hello.engine, true);
  assert.equal(hello.access, 'workspace');
  assert.equal(hello.sessionStateDir, 'desktop/eda/.runtime/dsh/session-a');
  assert.ok(fs.existsSync(path.join(mainWorkspace, hello.sessionStateDir, 'session.json')));
  assert.ok(hello.tools.includes('eda_begin'));
  const other = await call(mainTools, 'eda_hello', {}, sessionB);
  assert.equal(other.sessionStateDir, 'desktop/eda/.runtime/dsh/session-b');
});

test('host plugin writes a clean activation log without activation warnings', () => {
  const logFile = path.join(mainWorkspace, 'desktop/eda/.runtime/dsh-host-plugin.log');
  const text = readText(logFile);
  assert.match(text, /\[plugin\] activate schema=1/);
  assert.match(text, /EDA tools registered:/);
  assert.doesNotMatch(text, /did not activate|activation failed/i);
});

test('eda_host diagnostics report pinned engine files', async () => {
  const info = await call(mainTools, 'eda_host', {}, sessionA);
  assert.equal(info.plugin, 'eda-studio');
  assert.equal(info.engine, true);
  assert.equal(info.bridge, true);
  assert.equal(info.verifier, true);
  assert.equal(info.toolCount, mainTools.size);
});

// ── Read-only project tools, confinement and per-session isolation ────────

test('project_read returns text + sha256 and rejects unsafe paths', async () => {
  const result = await call(mainTools, 'project_read', {path: 'README.md'}, sessionA);
  assert.equal(result.path, 'README.md');
  assert.match(result.text, /hello eda/);
  assert.equal(result.sha256.length, 64);
  assert.ok(Number.isInteger(result.totalCharacters) && result.totalCharacters > 0);

  const ranged = await call(mainTools, 'project_read', {path: 'README.md', offset: 2, limit: 5}, sessionA);
  assert.equal(ranged.text, 'fixtu');
  assert.equal(ranged.totalCharacters, result.totalCharacters);
  assert.equal(ranged.nextOffset, 7);

  const absolute=await call(mainTools,'project_read',{path:path.join(mainWorkspace,'README.md')},sessionA);
  assert.equal(absolute.sha256,result.sha256);
  for (const unsafe of [path.resolve(mainWorkspace, '..', 'README.md'), '../outside.txt', '.env', 'node_modules/pkg/index.js']) {
    await assert.rejects(call(mainTools, 'project_read', {path: unsafe}, sessionA), /Invalid path|outside the project|credential/);
  }
  for (const args of [{path:''},{}]) {
    const missing=await call(mainTools,'project_read',args,sessionA);
    assert.equal(missing.failure_category,'project_path_required');
    assert.equal(missing.next_action.name,'project_list');
  }
});

test('project_list and project_search exclude credentials/dependencies', async () => {
  const listing = await call(mainTools, 'project_list', {}, sessionA);
  const names = listing.entries.map(entry => entry.name);
  assert.ok(names.includes('README.md'));
  assert.ok(names.includes('rtl'));
  assert.ok(!names.includes('.env'), '.env must be excluded');
  assert.ok(!names.includes('node_modules'), 'node_modules must be excluded');

  const search = await call(mainTools, 'project_search', {query: 'timing closure'}, sessionA);
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].path, 'docs/notes.md');
  const byName = await call(mainTools, 'project_search', {query: 'demo.v', filenames: true}, sessionA);
  assert.ok(byName.results.some(result => result.path === 'rtl/demo/demo.v'));
});

test('project_prepare creates a per-session work copy; work can be written with hash guards', async () => {
  const prepared = await call(mainTools, 'project_prepare', {path: 'rtl/demo'}, sessionA);
  assert.equal(prepared.version, 1);
  assert.equal(prepared.requirementsStatus, 'draft');
  assert.match(prepared.workFolder, /session-a[\\/]+task[\\/]+work-v1$/);
  assert.equal(fs.realpathSync(prepared.workFolder), prepared.projectRoot);

  const read = await call(mainTools, 'project_read', {path: 'demo.v'}, sessionA);
  assert.match(read.text, /module demo_top/);

  await assert.rejects(call(mainTools, 'project_write', {path: 'demo.v', text: 'x'}, sessionA), /TASK_CONFIRMATION_REQUIRED/);
  await call(mainTools, 'task_propose', {definition: {functionalSpec: 'fixture', period: 10, limits: {}}}, sessionA);
  await assert.rejects(call(mainTools, 'project_write', {path: 'demo.v', text: 'broken',expected_sha256:'0'.repeat(64)}, sessionA), /sha256|读取/);
  const written = await call(mainTools, 'project_write', {path: 'demo.v', text: read.text + '\n// touched\n'}, sessionA);
  assert.equal(written.after_sha256.length, 64);
  assert.equal(written.created, false);
  assert.equal(readText(path.join(prepared.workFolder, 'demo.v')).includes('// touched'), true);
  const changes = readText(path.join(mainWorkspace, 'desktop/eda/.runtime/dsh/session-a/trace/changes.jsonl'));
  assert.match(changes, /demo\.v/);

  const reread = await call(mainTools, 'project_read', {path: 'demo.v'}, sessionA);
  const edited = await call(mainTools, 'project_edit', {path: 'demo.v', old_text: '// touched', new_text: '// edited', expected_sha256: reread.sha256}, sessionA);
  assert.equal(edited.after_sha256.length, 64);
  assert.match(reread.text, /module demo_top/);
});

test('SDC generation and preflight evidence are usable before a physical run, with session isolation',async()=>{
  const exec=fakeExec('sdc-api',mainWorkspace);
  const policy=await call(mainTools,'eda_repair_policy',{},exec);assert.equal(policy.taskConfirmed,false);assert.equal(policy.policy.max_attempts,10);
  assert.equal(policy.policy.autopilot_actions,100);
  const layout=await call(mainTools,'eda_repair_policy',{parameters:['MACRO_PLACEMENTS','IO_PIN_GROUPS']},exec);
  assert.equal(layout.parameters.MACRO_PLACEMENTS.stage,'floorplan');
  assert.equal(layout.parameters.IO_PIN_GROUPS.stage,'placement');
  assert.equal(layout.parameters.MACRO_PLACEMENTS.example[0].orientation,'MX');
  assert.deepEqual(layout.parameters.IO_PIN_GROUPS.example[0].pins,['data[0]','data[1]']);
  const prepared=await call(mainTools,'project_prepare',{path:'rtl/demo'},exec);
  await call(mainTools,'task_propose',{definition:{functionalSpec:'logic',interfaceSpec:'clk/q',period:10}},exec);
  const generated=await call(mainTools,'eda_sdc_prepare',{constraints:{clock:'clk',input_max:2}},exec);
  assert.equal(generated.parameters.period,10);assert.equal(generated.files.length,1);
  const sessionDir=path.dirname(path.dirname(prepared.workFolder));
  const receipt=path.join(sessionDir,'admissions','sample','acceptance-preflight','preflight.json');write(receipt,'{"ready":false,"detail":"readable"}');
  const report=await call(mainTools,'eda_read',{path:receipt},exec);
  assert.equal(report.scope,'session-admission');assert.match(report.text,/readable/);
  write(receipt,JSON.stringify({ready:true,details:'x'.repeat(30000)}));const head=await call(mainTools,'eda_read',{path:receipt,offset:0,limit:100},exec);assert.match(head.text,/ready/);assert.equal(head.nextOffset,100);
  const acceptedReport=path.join(sessionDir,'trace/verified-reports/baseline.md');write(acceptedReport,'# PASS report');assert.match((await call(mainTools,'eda_read',{path:'trace/verified-reports/baseline.md'},exec)).text,/PASS/);
  const foreign=fakeExec('sdc-other',mainWorkspace);
  await assert.rejects(call(mainTools,'eda_read',{path:receipt},foreign));
  await assert.rejects(call(mainTools,'eda_read',{path:'admissions/../../task/task.json'},exec));
});

test('two DSH Sessions never share a mutable work copy', async () => {
  const preparedB = await call(mainTools, 'project_prepare', {path: 'rtl/demo'}, sessionB);
  assert.match(preparedB.workFolder, /session-b[\\/]+task[\\/]+work-v1$/);
  const demoA = readText(path.join(mainWorkspace, 'desktop/eda/.runtime/dsh/session-a/task/work-v1/demo.v'));
  const demoB = readText(path.join(mainWorkspace, 'desktop/eda/.runtime/dsh/session-b/task/work-v1/demo.v'));
  assert.ok(demoA.includes('// edited'));
  assert.ok(!demoB.includes('// edited'), 'session B must keep its own untouched work copy');
  // A new Session that never prepared a work copy still browses the source project.
  const sessionC = fakeExec('session-c', mainWorkspace);
  const sourceRead = await call(mainTools, 'project_read', {path: 'rtl/demo/demo.v'}, sessionC);
  assert.match(sourceRead.text, /module demo_top/);
  await assert.rejects(call(mainTools, 'project_write', {path: 'rtl/demo/demo.v', text: 'x', expected_sha256: sourceRead.sha256}, sessionC), /TASK_CONFIRMATION_REQUIRED/);
});

// ── Task vault + requirements confirmation ─────────────────────────────────

test('a repeated project scope and verified local benchmark origin survive proposal validation', async () => {
  const project=path.join(mainWorkspace,'origin-fixture');
  fs.mkdirSync(project,{recursive:true});
  const origin={source:'D:\\benchmark\\original',revision:'sha256:original'};
  fs.writeFileSync(path.join(project,'chipgo-evaluation-input.json'),JSON.stringify({...origin,
    top:'top',verification_policy:'physical-signoff'}));
  fs.writeFileSync(path.join(project,'top.v'),'module top(input clk); endmodule\n');
  const exec=fakeExec('session-origin',project);
  const initial=await call(mainTools,'task_source',{project_path:'.'},exec);
  await call(mainTools,'project_prepare',{intent:'backend',preflight:{
    top:'top',clock:'clk',period:20,sources:['top.v'],support:{'chipgo-evaluation-input.json':'chipgo-evaluation-input.json'},
    workload:{tb:'module tb; reg clk=0; top dut(clk); endmodule',description:'Clock-only fixture'},
  }},exec);
  const definition={period:20,pdk:'nangate45',execution:{mode:'physical-only'},
    acceptance:{policy:'physical-signoff'},benchmark:{...initial.benchmark,...origin}};
  await assert.rejects(call(mainTools,'task_propose',{project_path:'.',definition:{...definition,
    benchmark:{...definition.benchmark,revision:'wrong'}}},exec),/BENCHMARK_ORIGIN_MISMATCH/);
  assert.equal((await call(mainTools,'task_source',{project_path:'.'},exec)).sha256,initial.sha256);
  const result=await call(mainTools,'task_propose',{project_path:'.',definition},exec);
  assert.equal(result.confirmed,true);
  assert.equal(result.task.definition.acceptance,'physical-signoff');
  assert.match(result.task.definition.functionalSpec,/ports of top in the frozen RTL/);
  assert.deepEqual(result.task.definition.benchmark,initial.benchmark);
  assert.equal(result.benchmarkOrigin.revision,origin.revision);
});

test('task_propose confirms requirements, task_note records evidence and task_revise versions them', async () => {
  const sessionD = fakeExec('session-d', mainWorkspace, userMessageEvent('请把时钟周期改为 8ns，其余要求不变'));
  const prepared = await call(mainTools, 'project_prepare', {path: 'rtl/demo'}, sessionD);
  assert.equal(prepared.version, 1);
  const proposed = await call(mainTools, 'task_propose', {
    definition: {functionalSpec: 'demo_top 输出跟随输入时钟', interfaceSpec: 'clk/q', period: 10, limits: {}},
  }, sessionD);
  assert.equal(proposed.confirmed, true);
  assert.equal(proposed.version, 1);
  assert.ok(askedQuestions.some(request => request.questions?.[0]?.header === 'Confirm design requirements'));

  const context = await call(mainTools, 'task_memory', {}, sessionD);
  assert.equal(context.task.version, 1);
  assert.equal(context.task.requirementsStatus, 'confirmed');
  assert.equal(context.task.definition.period, 10);

  const noted = await call(mainTools, 'task_note', {
    kind: 'finding', text: 'demo 模块只做直连，用直连测试台即可覆盖', evidence_refs: ['project:demo.v'],
  }, sessionD);
  assert.equal(noted.saved, true);
  assert.equal(noted.evidence[0].scope, 'project');
  assert.equal(noted.evidence[0].sha256.length, 64);

  const revised = await call(mainTools, 'task_revise', {
    expected_version: 1,
    changes: {period: 8},
    reason: '用户要求把时钟周期改为 8ns',
    user_quote: '请把时钟周期改为 8ns',
  }, sessionD);
  assert.equal(revised.changed, true);
  assert.equal(revised.task.version, 2);
  assert.equal(revised.task.definition.period, 8);
  assert.ok(fs.existsSync(path.join(mainWorkspace, 'desktop/eda/.runtime/dsh/session-d/task/versions/v2/revision.json')));
  const memoryAfter = await call(mainTools, 'task_memory', {offset: 0, limit: 50}, sessionD);
  assert.ok(memoryAfter.records.some(record => record.kind === 'task-revision'));
});

test('read-only access preset denies mutating EDA tools', async () => {
  const readOnlyWorkspace = makeWorkspace('readonly');
  const applied = await applyPlugin(readOnlyWorkspace, {access: 'read-only'});
  try {
    const exec = fakeExec('session-ro', readOnlyWorkspace);
    await assert.rejects(call(applied.tools, 'project_write', {path: 'x.v', text: 'x'}, exec), /READ_ONLY/);
    await assert.rejects(call(applied.tools, 'project_run', {program: 'python3', args: ['-c', 'print(1)']}, exec), /READ_ONLY/);
    await assert.rejects(call(applied.tools, 'eda_reverify', {run_id: 'run-1000-test'}, exec), /READ_ONLY/);
    // Read-only inspection still works.
    const hello = await call(applied.tools, 'eda_hello', {}, exec);
    assert.equal(hello.access, 'read-only');
  } finally {
    delete process.env.EDA_STUDIO_ACCESS;
    process.env.EDA_WORKSPACE = mainWorkspace;
  }
});

// ── Durable run classification / recovery (pure) ───────────────────────────

test('classifyRun distinguishes live, terminal and interrupted runs', async () => {
  const {classifyRun} = await import(runsModuleUrl);
  const now = 1_000_000;
  assert.deepEqual(
    classifyRun({state: {status: 'running'}, heartbeat: {pid: 42, at: now - 100}, now, staleMs: 5000, alive: () => true}),
    {status: 'running', live: true, terminal: false});
  assert.deepEqual(
    classifyRun({state: {status: 'idle'}, heartbeat: {pid: 42, at: now - 60000}, now, staleMs: 5000, alive: () => true}),
    {status: 'interrupted', live: false, terminal: false});
  assert.deepEqual(
    classifyRun({state: {status: 'idle'}, heartbeat: {pid: 42, at: now - 100}, now, staleMs: 5000, alive: () => false}),
    {status: 'interrupted', live: false, terminal: false});
  assert.deepEqual(
    classifyRun({state: {status: 'completed'}, heartbeat: {pid: 42, at: now}, now, staleMs: 5000, alive: () => true}),
    {status: 'completed', live: false, terminal: true});
});

test('recoverRun marks a dead supervisor interrupted exactly once', async () => {
  const {SessionStore} = await import(stateModuleUrl);
  const {recoverRun, runPaths} = await import(runsModuleUrl);
  const workspace = makeWorkspace('recovery');
  const store = new SessionStore({workspace, logFile: path.join(workspace, 'plugin.log')});
  stores.push(store);
  const session = store.forExec(fakeExec('session-r', workspace));
  const runId = 'run-1000-deadbeef';
  const paths = runPaths(session, runId);
  fs.mkdirSync(paths.dir, {recursive: true});
  fs.writeFileSync(paths.runFile, JSON.stringify({runId, tag: 'dsh-dead-1', createdAt: new Date().toISOString()}));
  fs.writeFileSync(paths.stateFile, JSON.stringify({status: 'running', action: 'stage', engineState: {stage_index: 1}}));
  fs.writeFileSync(paths.heartbeatFile, JSON.stringify({pid: 2147483646, at: Date.now() - 60000, status: 'running'}));
  const first = recoverRun(session, runId);
  assert.equal(first.status, 'interrupted');
  assert.equal(first.live, false);
  const second = recoverRun(session, runId);
  assert.equal(second.status, 'interrupted');
  const records = JSON.parse(fs.readFileSync(paths.recoveryFile, 'utf8'));
  assert.equal(records.length, 1, 'recovery must be idempotent');
  assert.equal(records[0].previousStatus, 'running');
  assert.match(records[0].note, /No stage or acceptance success claimed/);

  const listing = await import(runsModuleUrl);
  const rows = listing.listRuns(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'interrupted');
  assert.equal(rows[0].verdictPassed, null);
});

// ── Durable flow through the real tools (fake bridge, detached supervisor) ─

test('readmission-only changes do not prompt for a physical rerun', async () => {
  const exec = fakeExec('session-retry-admission-check', durableWorkspace);
  await call(durableTools, 'project_prepare', {path:'rtl/demo'}, exec);
  await call(durableTools, 'task_propose', {definition:{functionalSpec:'demo clock', interfaceSpec:'clk/q',
    period:10, execution:{confirm_physical_reruns:true}}}, exec);
  const count = askedQuestions.length;
  const result = await call(durableTools, 'eda_restart', {changes:{ADDITIONAL_DONT_USE_CELLS:['INV_X1']}}, exec);
  assert.equal(result.failure_category, 'readmission_required');
  assert.deepEqual(result.next_actions, ['eda_restart(design, reason)']);
  assert.equal(askedQuestions.length, count);
});

test('cancelled run can be re-admitted through eda_restart with persisted timeout and unchanged requirements', async () => {
  const exec = fakeExec('session-cancel-replace', durableWorkspace);
  await call(durableTools, 'project_prepare', {path: 'rtl/demo'}, exec);
  await call(durableTools, 'task_propose', {definition: {functionalSpec: 'demo clock', interfaceSpec: 'clk/q', period: 10, limits: {},
    execution:{max_attempts:8,autopilot_actions:60}}}, exec);
  const design = {config: 'config.json', testbench: 'tb.v'};
  const begun = await call(durableTools, 'eda_begin', {design,timeout:10800}, exec);
  const brokenJob = path.join(durableWorkspace, 'desktop/eda/.runtime/runs', begun.tag);
  const firstRun = JSON.parse(readText(path.join(durableWorkspace,
    'desktop/eda/.runtime/dsh/session-cancel-replace/runs', begun.runId, 'run.json')));
  assert.deepEqual([firstRun.begin.attempts,firstRun.begin.autopilot_actions,firstRun.begin.timeout],[8,60,10800]);
  const frozen = path.join(brokenJob, 'attempt-01/input');
  fs.cpSync(firstRun.designInputDir, frozen, {recursive:true});
  assert.equal(JSON.parse(readText(path.join(frozen, 'task-requirements.json'))).verificationPolicy, 'physical-signoff');
  const originalPowerBench = readText(path.join(frozen, 'tests/power/tb.sv'));
  write(path.join(firstRun.projectFolder, 'tests/power/tb.sv'), 'unrelated edit to the working copy');
  await call(durableTools, 'eda_cancel', {}, exec);
  await assert.rejects(call(durableTools, 'eda_begin', {design}, exec), /recovery_reason/);
  await assert.rejects(call(durableTools, 'eda_configure', {timeout: 0}, exec), /timeout/);
  const configured = await call(durableTools, 'eda_configure', {timeout: 21600}, exec);
  assert.equal(configured.restartRequired, false);
  const relative='attempt-01/verification-01/drc.lyrdb';
  write(path.join(durableWorkspace,'desktop/eda/.runtime/runs',begun.tag,relative),'fixture layout report');
  const {artifactReference}=await import('../../plugins/dsh/agent/src/session-artifacts.mjs');
  const ref=artifactReference(relative,begun.tag);
  const note=await call(durableTools,'task_note',{kind:'finding',text:'Use verifier evidence by ID',evidence_refs:[ref.evidenceId]},exec);
  assert.equal(note.evidence[0].path,relative);
  const hypothesis={cause:'Fixture diagnosis',evidence_ids:[relative],expected:{metric:'setupNs',min_gain:.1},
    side_effects:'None expected',guardrails:[{metric:'holdNs',max_regression:0}],falsify:'Setup is unchanged'};
  const resumed = await call(durableTools, 'eda_restart', {design, hypothesis, reason: 'recover cancelled testbench admission'}, exec);
  assert.equal(resumed.mode, 're-admission');
  assert.notEqual(resumed.runId, begun.runId);
  assert.equal(resumed.taskIdentity.requirementHash, begun.taskIdentity.requirementHash);
  const dir = path.join(durableWorkspace, 'desktop/eda/.runtime/dsh/session-cancel-replace/runs');
  const replacement=JSON.parse(readText(path.join(dir, resumed.runId, 'run.json')));
  const admission=replacement.begin;
  assert.equal(JSON.parse(readText(path.join(replacement.designInputDir, 'power-policy.json'))).method, 'gate_vcd');
  assert.equal(readText(path.join(replacement.designInputDir, 'tests/power/tb.sv')), originalPowerBench);
  assert.equal(admission.timeout, 21600);
  assert.equal(admission.harness.supersedes,begun.tag);
  assert.equal(admission.harness.recovery_hypothesis.evidence[0].evidenceId,ref.evidenceId);
  assert.equal(JSON.parse(readText(path.join(dir, begun.runId, 'state.json'))).status, 'cancelled');
  await call(durableTools, 'eda_cancel', {}, exec);
});

test('SDC recovery re-admits at a new period by default and rejects it for a fixed task', async () => {
  for (const fixed of [false, true]) {
    const exec = fakeExec('session-sdc-retry-' + fixed, durableWorkspace);
    await call(durableTools, 'project_prepare', {path:'rtl/demo'}, exec);
    await call(durableTools, 'task_propose', {definition:{functionalSpec:'clock mirror',interfaceSpec:'clk/q',
      period:10, ...(fixed ? {sdcPolicy:'fixed'} : {})}}, exec);
    const design={sources:['demo.v'],top:'demo_top',clock:'clk',period:10,...(fixed?{sdc:'constraints/pnr.sdc'}:{})};
    const first=await call(durableTools,'eda_begin',{design},exec);
    await call(durableTools,'eda_cancel',{},exec);
    const retry={design:{...design,period:15},reason:'Exercise timing recovery on the same design'};
    if (fixed) {
      await assert.rejects(call(durableTools,'eda_restart',retry,exec),/10 ns|FROZEN_TASK_PARAMETER/);
      continue;
    }
    const next=await call(durableTools,'eda_restart',retry,exec);
    assert.notEqual(next.tag,first.tag);
    assert.equal(first.taskIdentity.requirements.period,10);
    assert.equal(next.taskIdentity.requirements.period,15);
    const record=next.taskIdentity.timingConditions.revision;
    assert.equal(record.beforePeriodNs,10);
    assert.equal(record.afterPeriodNs,15);
    assert.equal(record.evidence.run,first.tag);
    assert.notEqual(record.before.PNR_SDC_FILE,record.after.PNR_SDC_FILE);
    assert.equal(record.after.PNR_SDC_FILE,record.after.SIGNOFF_SDC_FILE);
    await call(durableTools,'eda_cancel',{},exec);
  }
});

test('registered eda_begin enforces persisted RTL handoff and retains the frozen oracle for a changed candidate', async()=>{
  const exec=fakeExec('session-rtl-feedback',durableWorkspace);
  await call(durableTools,'project_prepare',{path:'rtl/demo'},exec);
  await call(durableTools,'task_propose',{definition:{functionalSpec:'demo clock',interfaceSpec:'clk/q',period:10,limits:{}}},exec);
  const design={config:'config.json',testbench:'tb.v'};
  const begun=await call(durableTools,'eda_begin',{design},exec);
  const original=await call(durableTools,'project_read',{path:'demo.v'},exec);
  const note=await call(durableTools,'task_note',{kind:'finding',text:'Cite a work-copy file after a run exists',evidence_refs:['demo.v']},exec);
  assert.equal(note.evidence[0].scope,'project');
  assert.equal(note.evidence[0].sha256,original.sha256);
  await call(durableTools,'eda_cancel',{},exec);
  const runsDir=path.join(durableWorkspace,'desktop/eda/.runtime/dsh/session-rtl-feedback/runs');
  const stateFile=path.join(runsDir,begun.runId,'state.json');
  const state=JSON.parse(readText(stateFile));
  state.engineState={...state.engineState,current_verdict:{passed:false},reviewed:['failure'],
    frontend_feedback:{status:'rtl_revision_required',run:begun.tag,attempt:1,requirement_hash:begun.taskIdentity.requirementHash,
      rtl_hashes:{'demo.v':original.sha256},reason:'persistent_high_fanout_source',evidence:[]}};
  write(stateFile,JSON.stringify(state));
  const args={design:{...design,coverage:{covered:['Document the same regression with new wording'],unverified:['Formal equivalence']}},recovery_reason:'localize broadcast RTL and preserve the frozen oracle'};
  await assert.rejects(call(durableTools,'eda_begin',args,exec),/RTL_REVISION_REQUIRED/);
  assert.equal((await call(durableTools,'eda_status',{},exec)).current.runId,begun.runId);
  await call(durableTools,'project_write',{path:'demo.v',text:'module demo_top(input clk, output q); wire local_clk; assign local_clk = clk; assign q = local_clk; endmodule',expected_sha256:original.sha256},exec);
  const candidate=await call(durableTools,'eda_begin',args,exec);
  assert.equal(candidate.taskIdentity.requirementHash,begun.taskIdentity.requirementHash);
  const manifest=JSON.parse(readText(path.join(runsDir,candidate.runId,'run.json')));
  assert.equal(manifest.begin.harness.rtl_revision.parent_run,begun.tag);
  assert.deepEqual(manifest.begin.harness.rtl_revision.changed_files,['demo.v']);
  assert.equal(JSON.parse(readText(stateFile)).status,'cancelled');
  await call(durableTools,'eda_cancel',{},exec);
});

test('eda_begin starts a durable run; actions, reattach, verify and cancel report only real state', async () => {
  const exec = fakeExec('session-flow', durableWorkspace);
  await call(durableTools, 'project_prepare', {path: 'rtl/demo'}, exec);
  const proposal = await call(durableTools, 'task_propose', {
    definition: {functionalSpec: 'demo_top 时钟直连', interfaceSpec: 'clk/q', period: 10, limits: {}},
  }, exec);
  assert.equal(proposal.confirmed, true);

  const statusBefore = await call(durableTools, 'eda_status', {}, exec);
  assert.equal(statusBefore.current, null);

  const begun = await call(durableTools, 'eda_begin', {
    design: {config: 'config.json', testbench: 'tb.v', testbench_top: 'tb', pass_marker: 'FUNCTIONAL_PASS'},
  }, exec);
  assert.match(begun.runId, /^run-/);
  assert.match(begun.tag, /^dsh-/);
  assert.equal(begun.durable, true);
  assert.equal(begun.attemptBudget.policy.max_attempts,10);
  assert.equal(begun.attemptBudget.policy.autopilot_actions,100);
  assert.equal(begun.attemptBudget.remaining,10);
  assert.equal(begun.attemptBudget.used,0);
  assert.ok(begun.taskIdentity?.requirementHash, 'frozen task requirements identity is returned');
  const runId = begun.runId;
  const {begin}=JSON.parse(readText(path.join(durableWorkspace,'desktop/eda/.runtime/dsh/session-flow/runs',runId,'run.json')));
  assert.deepEqual([begin.attempts,begin.autopilot_actions,begin.timeout],[10,100,7200]);

  const stages=['synthesis','floorplan','placement','route','extracted_sta','signoff','verify'];
  const plan = await call(durableTools, 'eda_plan', {steps: stages}, exec);
  assert.deepEqual(plan.steps, stages);
  const functional = await call(durableTools, 'eda_functional', {}, exec);
  assert.equal(functional.passed, null);
  assert.equal(functional.status,'not-performed');
  const synthesis = await call(durableTools, 'eda_stage', {name: 'synthesis'}, exec);
  assert.equal(synthesis.returncode, 0);
  write(path.join(durableWorkspace,'desktop/eda/.runtime/runs',begun.tag,'attempt-01/input/task-requirements.json'),
    JSON.stringify({verificationPolicy:begun.taskIdentity.verificationPolicy}));
  const replay = await call(durableTools,'eda_functional',{mapped_run:begun.tag,attempt:1,functional_timeout:3600},exec);
  assert.equal(replay.status,'not-performed');
  const state = await call(durableTools, 'eda_state', {}, exec);
  assert.equal(state.live, true);
  assert.equal(state.state.stage_index, 1);
  assert.equal(state.state.functional_pass, null);

  // Simulated host restart: a fresh SessionStore/EdaSession reattaches by disk state.
  const {SessionStore} = await import(stateModuleUrl);
  const restarted = await import(runsModuleUrl);
  const store2 = new SessionStore({workspace: durableWorkspace, logFile: path.join(durableWorkspace, 'plugin-2.log')});
  stores.push(store2);
  const session2 = store2.forExec(fakeExec('session-flow', durableWorkspace));
  // The restored Session record re-binds the live run even before any list scan.
  assert.equal(session2.currentRunId, runId);
  const reattached = restarted.currentRun(session2);
  assert.equal(reattached?.runId, runId);
  assert.equal(reattached?.live, true);
  const reattachedState = await restarted.sendRunRequest(session2, runId, 'state', {});
  assert.equal(reattachedState.stage_index, 1);

  await call(durableTools, 'eda_stage', {name: 'route'}, exec);
  await call(durableTools, 'eda_stage', {name: 'signoff'}, exec);
  const routeEvidence = await call(durableTools, 'eda_read', {path: 'attempt-01/route.log'}, exec);
  assert.match(routeEvidence.evidenceId, /^ev1-/);
  await call(durableTools, 'eda_review', {phase: 'route', findings: 'route 没有违规，保留当前证据', evidence_refs: [routeEvidence.evidenceId]}, exec);
  await call(durableTools, 'eda_review', {phase: 'signoff', findings: '签核检查完成', evidence_refs: ['attempt-01/route.log']}, exec);
  const verified = await call(durableTools, 'eda_verify', {}, exec);
  assert.equal(verified.passed, true);
  await call(durableTools,'eda_review',{phase:'verify',findings:'Reviewed complete acceptance',
    evidence_refs:['attempt-01/verdict.json'],decision:{action:'finish',reason:'Verified acceptance and artifact identity'}},exec);

  const read = await call(durableTools, 'eda_read', {path: 'attempt-01/verdict.json'}, exec);
  assert.equal(read.sha256.length, 64);
  assert.match(read.text, /fake/);
  const report = await call(durableTools, 'run_report', {tag: begun.tag, path: 'attempt-01/verdict.json'}, exec);
  const job=path.join(durableWorkspace,'desktop/eda/.runtime/runs',begun.tag),statusFile=path.join(job,'status.json');write(statusFile,JSON.stringify({...(fs.existsSync(statusFile)?JSON.parse(fs.readFileSync(statusFile,'utf8')):{}),attempt:1}));write(path.join(job,'attempt-01/input/test.gds'),'test');const artifact=await call(durableTools,'eda_artifact',{path:'input/test.gds',mode:'metadata'},exec);assert.equal(artifact.path,'attempt-01/input/test.gds');
  assert.equal(report.sha256, read.sha256);
  for(const run of [runId,begun.tag]){
    const evidence=await call(durableTools,'eda_run_report',{run,path:'attempt-01/verdict.json'},exec);
    assert.equal(evidence.runId,runId);
    assert.equal(evidence.tag,begun.tag);
    assert.equal(evidence.sha256,read.sha256);
    const direct=await call(durableTools,'eda_read',{run,path:'attempt-01/verdict.json'},exec);
    assert.equal(direct.runId,runId);
    assert.equal(direct.tag,begun.tag);
    assert.equal(direct.sha256,read.sha256);
    assert.equal((await call(durableTools,'eda_state',{run},exec)).runId,runId);
  }
  assert.equal((await call(durableTools,'eda_status',{run:begun.tag},exec)).run.runId,runId);

  // The fake bridge intentionally writes no summary.json: the tool must say so.
  const summary = await call(durableTools, 'run_summary', {tag: begun.tag}, exec);
  assert.equal(summary.available, false);
  assert.match(summary.note, /acceptance are unverified/);

  const afterVerify = await call(durableTools, 'eda_status', {}, exec);
  assert.equal(afterVerify.runs.length, 1);
  assert.equal(afterVerify.runs[0].verdictPassed, true);
  // A recorded pass cannot be replaced by a new frozen input.
  await assert.rejects(call(durableTools, 'eda_begin', {
    design: {config: 'config.json', testbench: 'tb.v'},
    recovery_reason: '想再跑一次',
  }, exec), /accepted run cannot be replaced/);
  const cancelAfterVerify = await call(durableTools, 'eda_cancel', {}, exec);
  assert.equal(cancelAfterVerify.cancelled, false);
  assert.equal(cancelAfterVerify.alreadyTerminal, true);
  const oldVerdict=readText(path.join(durableWorkspace,'desktop/eda/.runtime/runs',begun.tag,'attempt-01/verdict.json'));
  const oldState=readText(path.join(durableWorkspace,'desktop/eda/.runtime/dsh/session-flow/runs',runId,'state.json'));
  await assert.rejects(call(durableTools,'eda_begin',{
    design:{config:'missing-config.json'},rerun_reason:'User requested a same-contract repeat',
  },exec));
  assert.equal((await call(durableTools,'eda_status',{},exec)).current.runId,runId);
  const repeated=await call(durableTools,'eda_begin',{
    design:{config:'config.json',testbench:'tb.v',testbench_top:'tb',pass_marker:'FUNCTIONAL_PASS'},
    rerun_reason:'User requested a same-contract repeat with the updated Harness',
  },exec);
  assert.notEqual(repeated.runId,runId);
  assert.equal(repeated.taskIdentity.requirementHash,begun.taskIdentity.requirementHash);
  assert.equal(readText(path.join(durableWorkspace,'desktop/eda/.runtime/runs',begun.tag,'attempt-01/verdict.json')),oldVerdict);
  assert.equal(readText(path.join(durableWorkspace,'desktop/eda/.runtime/dsh/session-flow/runs',runId,'state.json')),oldState);
  const repeatedRun=JSON.parse(readText(path.join(durableWorkspace,'desktop/eda/.runtime/dsh/session-flow/runs',repeated.runId,'run.json')));
  assert.equal(repeatedRun.begin.harness.rerun_of,begun.tag);
  assert.equal(repeatedRun.begin.harness.supersedes,null);
  await call(durableTools,'eda_cancel',{},exec);
});

test('client read-model projection is bounded, atomic and copies real evidence', async () => {
  const {refreshClientState, buildClientState, CLIENT_STATE_RELATIVE, MAX_RUNS} = await import(readModelModuleUrl);
  // A classic historical run with real evidence layout (never written by us).
  const classicRoot = path.join(durableWorkspace, 'desktop/eda/.runtime/runs');
  const classicDir = path.join(classicRoot, 'harness-1700000000000-abcdef');
  write(path.join(classicDir, 'manifest.json'), JSON.stringify({benchmark: 'design_a'}));
  write(path.join(classicDir, 'summary.json'), JSON.stringify({passed: true, attempts: 2, seconds: 12.5}));
  write(path.join(classicDir, 'desktop-status.json'), JSON.stringify({state: 'passed', benchmark: 'design_a'}));
  write(path.join(classicDir, 'status.json'), JSON.stringify({attempt: 2, stage_index: 3, failed: false}));
  write(path.join(classicDir, 'attempt-02/verdict.json'), JSON.stringify({passed: true, artifacts: {gds: {path: 'gds/demo.gds', sha256: 'a'.repeat(64)}}}));
  write(path.join(classicDir, 'attempt-02/input/runs/flow/final/metrics.json'), JSON.stringify({
    design__instance__area: 1234.5, timing__setup__ws: 1.25, timing__hold__ws: 0.35,
    route__drc_errors: 2,
  }));
  const state = await refreshClientState({workspace: durableWorkspace, pluginVersion: 'test'});
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.projection, true);
  assert.equal(state.authoritative, false);
  assert.match(state.note, /run evidence determines/);
  const file = path.join(durableWorkspace, CLIENT_STATE_RELATIVE);
  assert.ok(fs.existsSync(file));
  const parsed = JSON.parse(readText(file));
  assert.equal(parsed.schemaVersion, 1);
  assert.ok(parsed.sessions.some(session => session.id === 'session-flow'));
  const durableRows=parsed.runs.filter(row=>row.source==='dsh-durable'&&row.sessionId==='session-flow');
  assert.equal(durableRows.length,2,'accepted baseline and explicit rerun are both retained');
  assert.ok(durableRows.some(row=>row.verdictPassed!==true),'the unverified rerun never inherits the baseline PASS');
  const durableRow = durableRows.find(row=>row.verdictPassed===true);
  assert.ok(durableRow, 'durable run is projected');
  assert.equal(durableRow.verdictPassed, true);
  assert.equal(durableRow.state, 'completed');
  assert.equal(durableRow.tag.startsWith('dsh-'), true);
  const classicRow = parsed.runs.find(row => row.source === 'classic' && row.id === 'harness-1700000000000-abcdef');
  assert.ok(classicRow, 'classic run is projected');
  assert.equal(classicRow.state, 'passed');
  assert.equal(classicRow.benchmark, 'design_a');
  assert.equal(classicRow.currentStage, 'signoff');
  assert.equal(classicRow.attempts, 2);
  assert.equal(classicRow.verdictPassed, true);
  assert.equal(classicRow.metrics.area, 1234.5);
  assert.equal(classicRow.metrics.setup, 1.25);
  assert.equal(classicRow.metrics.hold, 0.35);
  assert.equal(classicRow.physicalDetails.routeDrc, 2);
  assert.equal(classicRow.physicalDetails.lvs, null);
  assert.equal(classicRow.metrics.violations, null, 'partial checks cannot imply a complete physical count');
  assert.equal(classicRow.gdsPath, 'attempt-02/gds/demo.gds');
  assert.ok(parsed.totals.runs >= 2 && parsed.totals.shown <= MAX_RUNS);
  // Bounded and side-effect free: no temp files left behind.
  const small = buildClientState({workspace: durableWorkspace, maxRuns: 1});
  assert.equal(small.pluginVersion, hostPlugin.version);
  assert.equal(small.runs.length, 1);
  assert.equal(small.totals.shown, 1);
  const leftovers = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('dsh-client-state.json.') && name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('eda_cancel stops a live durable run and never invents a completion', async () => {
  const workspace = makeWorkspace('cancel');
  process.env.EDA_WORKSPACE = workspace;
  process.env.FAKE_ENGINE_ROOT = path.join(workspace, 'desktop/eda/.runtime/runs');
  const {SessionStore} = await import(stateModuleUrl);
  const runs = await import(runsModuleUrl);
  const store = new SessionStore({workspace, logFile: path.join(workspace, 'plugin.log')});
  stores.push(store);
  const exec = fakeExec('session-cancel', workspace);
  const session = store.forExec(exec);
  const started = await runs.startRun(session, {
    tag: 'dsh-cancel-1',
    begin: {tag: 'dsh-cancel-1', benchmark: 'demo_top', attempts: 2, timeout: 60, scenario: 'clean', harness: {package: '@deepseek-ai/dsh'}, provider: {distro: 'Ubuntu'}, sessionId: 'session-cancel'},
    projectFolder: workspace,
    bridgeCommand: [process.execPath, fakeBridge],
    cancelGraceMs: 800,
    idleMs: 600000,
  });
  await runs.sendRunRequest(session, started.runId, 'functional', {});
  const cancelled = await runs.cancelRun(session, started.runId, {waitMs: 15000});
  assert.equal(cancelled.live, false);
  assert.ok(['cancelled', 'interrupted', 'failed'].includes(cancelled.status), 'cancel terminal status: ' + cancelled.status);
  assert.equal(cancelled.verdictPassed, null);
  const summaryFile = path.join(workspace, 'desktop/eda/.runtime/runs', 'dsh-cancel-1', 'summary.json');
  assert.equal(fs.existsSync(summaryFile), false, 'a cancelled run must not acquire a fabricated summary');
  const state = runs.readRun(session, started.runId);
  assert.equal(state.status, cancelled.status);
  process.env.EDA_WORKSPACE = mainWorkspace;
  process.env.FAKE_ENGINE_ROOT = path.join(durableWorkspace, 'desktop/eda/.runtime/runs');
});

test('a killed supervisor is recovered as interrupted and the run is not drivable', async () => {
  const workspace = makeWorkspace('interrupt');
  process.env.EDA_WORKSPACE = workspace;
  process.env.FAKE_ENGINE_ROOT = path.join(workspace, 'desktop/eda/.runtime/runs');
  const {SessionStore} = await import(stateModuleUrl);
  const runs = await import(runsModuleUrl);
  const store = new SessionStore({workspace, logFile: path.join(workspace, 'plugin.log')});
  stores.push(store);
  const session = store.forExec(fakeExec('session-interrupt', workspace));
  const started = await runs.startRun(session, {
    tag: 'dsh-interrupt-1',
    begin: {tag: 'dsh-interrupt-1', benchmark: 'demo_top', attempts: 2, timeout: 60, scenario: 'clean', harness: {package: '@deepseek-ai/dsh'}, provider: {distro: 'Ubuntu'}, sessionId: 'session-interrupt'},
    projectFolder: workspace,
    bridgeCommand: [process.execPath, fakeBridge],
    idleMs: 600000,
  });
  await runs.sendRunRequest(session, started.runId, 'functional', {});
  const live = runs.readRun(session, started.runId);
  assert.equal(live.live, true);
  assert.ok(live.heartbeat?.pid > 0);
  runs.killTree(live.heartbeat.pid);
  const deadline = Date.now() + 15000;
  let recovered = null;
  while (Date.now() < deadline) {
    recovered = runs.readRun(session, started.runId);
    if (recovered.status === 'interrupted') break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.live, false);
  await assert.rejects(runs.sendRunRequest(session, started.runId, 'state', {}), /run unavailable|run inactive/);
  // A recorded functional pass before the crash is still visible, but no verdict exists.
  assert.equal(recovered.state?.engineState?.functional_pass, true);
  assert.equal(recovered.state?.engineState?.current_verdict, null);
  process.env.EDA_WORKSPACE = mainWorkspace;
  process.env.FAKE_ENGINE_ROOT = path.join(durableWorkspace, 'desktop/eda/.runtime/runs');
});

test('closeRun records a real terminal state and the supervisor exits cleanly', async () => {
  const workspace = makeWorkspace('close');
  process.env.EDA_WORKSPACE = workspace;
  process.env.FAKE_ENGINE_ROOT = path.join(workspace, 'desktop/eda/.runtime/runs');
  const {SessionStore} = await import(stateModuleUrl);
  const runs = await import(runsModuleUrl);
  const store = new SessionStore({workspace, logFile: path.join(workspace, 'plugin.log')});
  stores.push(store);
  const session = store.forExec(fakeExec('session-close', workspace));
  const started = await runs.startRun(session, {
    tag: 'dsh-close-1',
    begin: {tag: 'dsh-close-1', benchmark: 'demo_top', attempts: 2, timeout: 60, scenario: 'clean', harness: {package: '@deepseek-ai/dsh'}, provider: {distro: 'Ubuntu'}, sessionId: 'session-close'},
    projectFolder: workspace,
    bridgeCommand: [process.execPath, fakeBridge, '--exit-after-close'],
    idleMs: 600000,
  });
  await runs.sendRunRequest(session, started.runId, 'functional', {});
  const live = runs.readRun(session, started.runId);
  const supervisorPid = live.heartbeat.pid;
  const startedAt = Date.now();
  const closed = await runs.closeRun(session, started.runId, {});
  assert.ok(Date.now() - startedAt < 15000, 'close must settle through a real supervisor response');
  assert.equal(closed.status, 'closed');
  assert.equal(closed.live, false);
  const state = runs.readRun(session, started.runId);
  assert.equal(state.status, 'closed');
  assert.equal(state.live, false);
  // Restart reattachment now reports a terminal run, never a live one.
  const store2 = new SessionStore({workspace, logFile: path.join(workspace, 'plugin-2.log')});
  stores.push(store2);
  const session2 = store2.forExec(fakeExec('session-close', workspace));
  const recovered = runs.readRun(session2, started.runId);
  assert.equal(recovered.status, 'closed');
  assert.equal(recovered.live, false);
  // The detached supervisor must actually exit after `close` (it owns a bridge
  // child and must not leak processes). Liveness = pid present AND heartbeat
  // still advancing, so a recycled Windows pid cannot masquerade as the
  // supervisor; a generous bound tolerates reaping under load.
  const heartbeatFile = path.join(session.dir, 'runs', started.runId, 'heartbeat.json');
  const deadline = Date.now() + 30000;
  let alive = true;
  while (Date.now() < deadline) {
    let beat = null;
    try { beat = JSON.parse(readText(heartbeatFile)); } catch {}
    const fresh = Number(beat?.at) > 0 && Date.now() - Number(beat.at) < 5000;
    let pidPresent = false;
    try { process.kill(supervisorPid, 0); pidPresent = true; } catch {}
    alive = fresh && pidPresent;
    if (!alive) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  if (alive) runs.killTree(supervisorPid);
  assert.equal(alive, false, 'closed supervisor exited');
  process.env.EDA_WORKSPACE = mainWorkspace;
  process.env.FAKE_ENGINE_ROOT = path.join(durableWorkspace, 'desktop/eda/.runtime/runs');
});

test('a bridge crash without a close acknowledgement is not a clean close', async () => {
  const workspace=makeWorkspace('close-crash');
  const {SessionStore}=await import(stateModuleUrl),runs=await import(runsModuleUrl);
  const store=new SessionStore({workspace,logFile:path.join(workspace,'plugin.log')});
  stores.push(store);
  const session=store.forExec(fakeExec('session-close-crash',workspace));
  const start=await runs.startRun(session,{
    tag:'dsh-close-crash',begin:{tag:'dsh-close-crash',benchmark:'demo_top',attempts:2,timeout:60,scenario:'clean',harness:{},provider:{distro:'Ubuntu'}},
    projectFolder:workspace,bridgeCommand:[process.execPath,fakeBridge,'--crash-on-close'],idleMs:600000,
  });
  const result=await runs.closeRun(session,start.runId,{});
  assert.equal(result.status,'failed');
  assert.equal(result.live,false);
});

test('a bounded shutdown lease tolerates bridge exit but never masks supervisor death', async () => {
  const {classifyRun}=await import(runsModuleUrl);
  const now=Date.now(),heartbeat={pid:10,bridgePid:11,at:now},alive=id=>id===10;
  const state={status:'running',action:'close',actionStarted:new Date(now-500).toISOString()};
  assert.equal(classifyRun({state,heartbeat,now,alive}).live,true);
  assert.equal(classifyRun({state,heartbeat,now,alive:()=>false}).status,'interrupted');
  assert.equal(classifyRun({state:{...state,actionStarted:new Date(now-120001).toISOString()},heartbeat,now,alive}).status,'interrupted');
});

test('a cancelling supervisor can finish after its bridge exits, but only while healthy', async () => {
  const {classifyRun}=await import(runsModuleUrl);
  const now=Date.now(), heartbeat={pid:10,bridgePid:11,at:now}, alive=id=>id===10;
  const state={status:'cancelling',action:'verify',cancelRequestedAt:new Date(now-250).toISOString()};
  assert.deepEqual(classifyRun({state,heartbeat,now,alive}),{status:'cancelling',live:true,terminal:false});
  assert.equal(classifyRun({state,heartbeat,now,alive:()=>false}).status,'interrupted');
  assert.equal(classifyRun({state,heartbeat:{...heartbeat,at:now-6000},now,staleMs:5000,alive}).status,'interrupted');
  assert.equal(classifyRun({state:{...state,cancelRequestedAt:new Date(now-120001).toISOString()},heartbeat,now,alive}).status,'interrupted');
});

test('recovery preserves a terminal receipt published during the process check', async () => {
  const {recoverRun,runPaths}=await import(runsModuleUrl);
  const workspace=makeWorkspace('terminal-race');
  const session={workspace,runDir:id=>path.join(workspace,id)};
  const id='run-1000-receipt', paths=runPaths(session,id), now=Date.now();
  fs.mkdirSync(paths.dir,{recursive:true});
  write(paths.runFile,JSON.stringify({runId:id,tag:'race',createdAt:new Date(now).toISOString()}));
  write(paths.stateFile,JSON.stringify({status:'running',action:'verify'}));
  write(paths.heartbeatFile,JSON.stringify({pid:10,at:now}));
  const receipt={status:'cancelled',action:null,completedAt:new Date(now).toISOString()};
  const result=recoverRun(session,id,{now,alive:()=>{write(paths.stateFile,JSON.stringify(receipt));return false;},
    kill:()=>assert.fail('must not kill a process after completion')});
  assert.equal(result.status,'cancelled');
  assert.equal(result.terminal,true);
  assert.deepEqual(JSON.parse(readText(paths.stateFile)),receipt);
  assert.equal(fs.existsSync(paths.recoveryFile),false);
});


test('a timed-out bridge action terminates its worker and releases the durable request',async()=>{
  const workspace=makeWorkspace('action-timeout');process.env.EDA_WORKSPACE=workspace;
  process.env.FAKE_ENGINE_ROOT=path.join(workspace,'desktop/eda/.runtime/runs');
  const {SessionStore}=await import(stateModuleUrl),runs=await import(runsModuleUrl);
  const store=new SessionStore({workspace,logFile:path.join(workspace,'plugin.log')});stores.push(store);
  const session=store.forExec(fakeExec('action-timeout',workspace));
  const started=await runs.startRun(session,{tag:'dsh-timeout-test',begin:{tag:'dsh-timeout-test',benchmark:'demo_top',timeout:60,harness:{},provider:{distro:'Ubuntu'}},projectFolder:workspace,bridgeCommand:[process.execPath,fakeBridge],actionTimeoutMs:150,cancelGraceMs:400,idleMs:600000});
  const worker=runs.readRun(session,started.runId).heartbeat.bridgePid;assert.ok(Number.isInteger(worker)&&worker>0);
  await assert.rejects(runs.sendRunRequest(session,started.runId,'functional',{delayMs:30000}),/timed out|超时|取消|结束/);
  const deadline=Date.now()+10000;let alive=true;
  if(runs.readRun(session,started.runId).state?.status==='cancelling')
    await assert.rejects(runs.sendRunRequest(session,started.runId,'stage',{name:'synthesis'}),/RUN_CANCELLING|不在运行中/);
  while(Date.now()<deadline){
    try{process.kill(worker,0);alive=true;}catch{alive=false;}
    if(!alive&&!runs.readRun(session,started.runId).live)break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(alive,false);assert.equal(runs.readRun(session,started.runId).live,false);
  assert.notEqual(runs.readRun(session,started.runId).state?.verdict?.passed,true);
  process.env.EDA_WORKSPACE=mainWorkspace;process.env.FAKE_ENGINE_ROOT=path.join(durableWorkspace,'desktop/eda/.runtime/runs');
});


test('progress verification detaches, reattaches and only renews the current bridge action', async () => {
  const workspace=makeWorkspace('progress-renewal');
  process.env.FAKE_ENGINE_ROOT=path.join(workspace,'desktop/eda/.runtime/runs');
  const {SessionStore}=await import(stateModuleUrl);
  const runs=await import(runsModuleUrl);
  const store=new SessionStore({workspace,logFile:path.join(workspace,'plugin.log')});
  stores.push(store);
  try {
    for (const renew of ['current','stale']) {
      const session=store.forExec(fakeExec('session-progress-'+renew,workspace));
      const tag='dsh-progress-'+renew;
      const {runId}=await runs.startRun(session,{tag,
        begin:{tag,benchmark:'demo_top',timeout:60,verificationPolicy:'progress-adaptive-pre-pnr',harness:{},provider:{distro:'Ubuntu'}},
        projectFolder:workspace,bridgeCommand:[process.execPath,fakeBridge],actionTimeoutMs:1700,cancelGraceMs:400,idleMs:600000});
      const detached=await runs.sendRunRequest(session,runId,'stage',{name:'synthesis',delayMs:2600,renew},{timeoutMs:1050});
      assert.equal(detached.runId,runId);
      assert.equal(detached.running,true);
      assert.equal((await runs.sendRunRequest(session,runId,'advance')).actionId,detached.actionId);
      const reattached=new SessionStore({workspace,logFile:path.join(workspace,'reattach.log')}).forExec(fakeExec('session-progress-'+renew,workspace));
      const before=runs.readRun(reattached,runId);
      assert.equal(before.state.actionId,detached.actionId);
      const response=path.join(before.paths.responsesDir,detached.actionId+'.json');
      const deadline=Date.now()+7000;
      while(!fs.existsSync(response)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,80));
      assert.equal(JSON.parse(fs.readFileSync(response)).ok,renew==='current');
      if(renew==='current') {
        assert.equal(runs.readRun(reattached,runId).state.engineState.stage_index,1);
        await runs.closeRun(reattached,runId);
      }
    }
  } finally {
    process.env.FAKE_ENGINE_ROOT=path.join(durableWorkspace,'desktop/eda/.runtime/runs');
  }
});

test('project selects a registered ORFS runtime by name and confirmation freezes it for the session',async t=>{
  const workspace=makeWorkspace('selected-runtime');
  const file=path.join(workspace,'registry.json');
  const previous=process.env.CHIPGO_TOOLCHAIN_REGISTRY;
  process.env.CHIPGO_TOOLCHAIN_REGISTRY=file;
  t.after(()=>{
    if(previous===undefined) delete process.env.CHIPGO_TOOLCHAIN_REGISTRY;
    else process.env.CHIPGO_TOOLCHAIN_REGISTRY=previous;
  });
  const lock={...require('../../engine/chipgo_engine/orfs-lock.json'),root:'/opt/orfs',image_id:'sha256:'+'1'.repeat(64),
    image:'local/flow@sha256:'+'2'.repeat(64),tools:{openroad:'/bin/custom-road'}};
  write(file,JSON.stringify({schema:1,profiles:{candidate:lock}}));
  write(path.join(workspace,'rtl/demo/chipgo-flow.json'),JSON.stringify({flowProfile:'orfs',toolchain:'candidate'}));
  const seen=[];
  const {tools}=await applyPlugin(workspace,{probeExecutionTarget:async({flow})=>{
    seen.push(flow);
    return {passed:true};
  }});
  const exec=fakeExec('task-toolchain',workspace);
  await call(tools,'project_prepare',{path:'rtl/demo'},exec);
  const definition={functionalSpec:'clocked counter',period:10,pdk:'nangate45',acceptance:'physical-signoff'};
  const result=await call(tools,'task_propose',{definition},exec);
  assert.equal(result.confirmed,true);
  assert.equal(seen[0].version,lock.image_id);
  const dir=path.join(workspace,'desktop/eda/.runtime/dsh/task-toolchain/task');
  const {confirmedFlow,resolveFlow,orfsCommandArgs}=await import('../../engine/runner/flow-profiles.mjs');
  const task=JSON.parse(readText(path.join(dir,'task.json')));
  fs.unlinkSync(file);
  const frozen=confirmedFlow(dir,task);
  assert.deepEqual(frozen.toolchain,{id:'candidate',lock});
  assert.deepEqual(frozen,seen[0]);
  assert.notEqual(resolveFlow('orfs').version,lock.image_id);
  const argv=orfsCommandArgs(frozen,['python3']);
  assert.deepEqual(JSON.parse(Buffer.from(argv[2].split('=').slice(1).join('='),'base64')),lock);
  assert.throws(()=>resolveFlow('orfs',null,undefined,'candidate'));
  assert.throws(()=>resolveFlow('orfs',null,undefined,{lock}),/name/);
});

test('recovery rechecks the last process probe and never mutates an observed run',async () => {
  const {recoverRun,runPaths,cancelRun}=await import(runsModuleUrl);
  const workspace=makeWorkspace('observe-only');
  const id='run-1000-observed', now=Date.now();
  const session={workspace,runDir:name=>path.join(workspace,name)};
  const paths=runPaths(session,id);
  write(paths.runFile,JSON.stringify({runId:id,tag:'observed'}));
  write(paths.stateFile,JSON.stringify({status:'running'}));
  write(paths.heartbeatFile,JSON.stringify({pid:2147483646,at:now-60000}));
  const observe={...session,observeOnly:true};
  const kill=()=>assert.fail('recovery attempted to kill a process');
  recoverRun(observe,id,{now,alive:()=>false,kill});
  assert.equal(JSON.parse(readText(paths.stateFile)).status,'running');
  assert.ok(!fs.existsSync(paths.recoveryFile));
  await assert.rejects(cancelRun(observe,id,{waitMs:0}),/READ_ONLY/);
  assert.ok(!fs.existsSync(paths.controlFile));
  let probes=0;
  const receipt={status:'cancelled',action:null,completedAt:new Date(now).toISOString()};
  const recovered=recoverRun(session,id,{now,kill,alive:()=>{
    if (++probes===2) write(paths.stateFile,JSON.stringify(receipt));
    return false;
  }});
  assert.equal(recovered.status,'cancelled');
  assert.deepEqual(JSON.parse(readText(paths.stateFile)),receipt);
  assert.ok(!fs.existsSync(paths.recoveryFile));
});

test('a host cancel wait deadline does not interrupt a healthy draining supervisor',async t => {
  const {runPaths,cancelRun}=await import(runsModuleUrl);
  const workspace=makeWorkspace('cancel-drain'), id='run-1000-draining';
  const session={workspace,runDir:name=>path.join(workspace,name)};
  const paths=runPaths(session,id);
  const state={status:'cancelling',cancelRequestedAt:new Date().toISOString()};
  write(paths.runFile,JSON.stringify({runId:id,tag:'draining'}));
  write(paths.stateFile,JSON.stringify(state));
  write(paths.heartbeatFile,JSON.stringify({pid:2147483646,bridgePid:2147483645,at:Date.now()}));
  const kills=[];
  t.mock.method(process,'kill',(pid,signal)=>{
    if (signal!==0) kills.push(pid);
    if (pid!==2147483646) throw Object.assign(Error('exited'),{code:'ESRCH'});
    return true;
  });
  const result=await cancelRun(session,id,{waitMs:0});
  assert.equal(result.status,'cancelling');
  assert.deepEqual(kills,[]);
  assert.deepEqual(JSON.parse(readText(paths.stateFile)),state);
});
