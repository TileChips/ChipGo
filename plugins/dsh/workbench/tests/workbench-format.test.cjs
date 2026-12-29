// Presentation helpers for the design workbench: honest unknown handling,
// attempt/QoR derivation, violation grouping, acceptance gates and status banners.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../src/format.mjs');

test('chart scales keep nice ticks, padding and integer violation counts', async () => {
  const {chartScale,chartStatus} = await import('../src/chart-spec.mjs');
  const area=chartScale([18432,19199],{integer:true});
  assert.deepEqual(area.ticks,[18400,18600,18800,19000,19200]);
  assert.deepEqual([area.low,area.high],[18360,19240]);
  for (const range of [[0,1],[-.241,-.182],[-.2,0],[.1,20.1],[.001,.001]]) {
    const scale=chartScale(range,{integer:range.every(Number.isInteger)});
    assert.ok(scale.ticks.length>=4 && scale.ticks.length<=6);
    assert.ok(scale.low<range[0] && scale.high>range[1]);
  }
  assert.equal(chartStatus(false,'passed'),'fail');
  assert.equal(chartStatus(null,'running'),'pending');
});

test('slack histogram puts zero with nonnegative measurements', async () => {
  const {slackBins} = await import('../src/chart-spec.mjs');
  const {bins}=slackBins([-.2,-.1,0,null]);
  assert.equal(bins.filter(bin=>bin.high<=0).reduce((sum,bin)=>sum+bin.count,0),2);
  assert.equal(bins.find(bin=>bin.low===0).count,1);
});

test('layout focus converts marker microns and centers a bottom-left-origin OpenDB rectangle', async () => {
  const {layoutFocus,focusLayout,layoutScale} = await import('../src/layout-view.mjs');
  const die=[-200,100,1800,1100], size={width:500,height:300}, units=100;
  const model={units, netIndex:new Map(), instanceIndex:new Map()};
  const hit=layoutFocus(model,'marker',{rule:'Spacing',x:2,y:3,bounds:[1,2,3,4]});
  assert.deepEqual(hit.bounds,[100,200,300,400]);
  const {zoom,x,y}=focusLayout(die,hit.bounds,size);
  const scale=layoutScale(die,size)*zoom;
  assert.ok(Math.abs(x + (200-800)*scale) < 1e-9);
  assert.ok(Math.abs(y - (300-600)*scale) < 1e-9);
  assert.equal(layoutFocus(model,'marker',{rule:'Missing location',x:null,y:null}),null);
});

test('density bins split cell area at boundaries and exclude physical filler', async () => {
  const {placementDensity} = await import('../src/layout-view.mjs');
  const values=placementDensity([0,0,100,100],[
    ['u1',25,0,75,50,false], ['fill',0,50,100,100,true],
  ],2);
  assert.deepEqual(values.map(row=>row[4]),[0.5,0.5,0,0]);
});

test('physical timing highlights use the reported launch-to-capture data route', async () => {
  const {parseTimingPaths} = await import('../../agent/src/engineering-reports.mjs');
  const [path] = parseTimingPaths([
    'Startpoint: cpu/launch (flip-flop clocked by clk)',
    'Endpoint: cpu/capture (flip-flop clocked by clk)',
    'Path Type: max',
    '  0.01  0.01 ^ clkbuf/Z (CLKBUF)',
    '              clk_branch (net)',
    '  0.02  0.03 ^ cpu/launch/CK (DFF)',
    '  0.02  0.05 ^ cpu/launch/Q (DFF)',
    '              cpu/data[0] (net)',
    '  0.01  0.06 ^ cpu/capture/D (DFF)',
    '        0.06   data arrival time',
    '              capture_clock (net)',
  ].join('\n'), '6_finish.rpt');
  assert.deepEqual(path.nets,['cpu/data[0]']);
  assert.deepEqual(path.instances,['cpu/launch','cpu/capture']);
});

test('STA columns preserve missing fanout and separate the cell and wire increments', async () => {
  const {timingTrace} = await import('../../agent/src/timing-report.mjs');
  const row=(fields,tail)=>fields.map((v,i)=>String(v??'').padStart(i===0?6:8)).join('')+' '+tail;
  const trace=timingTrace([
    'Fanout     Cap    Slew   Delay    Time   Description',
    row([null,null,null,.00,.00],'  clock root (rise edge)'),
    row([null,null,.01,.12,.12],'^ src/CK (DFF)'),
    row([3,2.5,.03,.05,.17],'^ src/Q (DFF)'),
    row([], '                                        fan (net)'),
    row([null,null,.04,.07,.24],'^ dst/D (DFF)'),
    row([null,null,null,null,.24],'  data arrival time'),
    row([null,null,null,1,1],'  clock root (rise edge)'),
    row([null,null,.01,.18,1.18],'^ dst/CK (DFF)'),
    row([null,null,null,-.05,1.13],'  library setup time'),
  ].join('\n'),'src','dst');
  assert.equal(trace.stages[1].kind,'cell');
  assert.equal(trace.stages[1].delay,.05);
  assert.equal(trace.stages[1].fanout,3);
  assert.equal(trace.stages[1].cap,2.5);
  assert.equal(trace.stages[2].kind,'net');
  assert.equal(trace.stages[2].delay,.07);
  assert.equal(trace.stages[2].net,'fan');
  assert.equal(trace.stages[2].fanout,undefined);
  assert.ok(Math.abs(trace.skew-.06)<1e-9);
});

test('SDC inventory recognizes multiple clocks, generated clocks and timing exceptions', async () => {
  const {lintSdc}=await import('../src/sdc-lint.mjs');
  const text=[
    '# create_clock -name comment',
    'create_clock -name main -period 10 [get_ports main]; create_clock -name io -period 20 [get_ports io]',
    'create_generated_clock -name slow -source [get_ports main] -divide_by 2 [get_pins div/Q]',
    'set_clock_groups -asynchronous -group {main slow} -group io',
    'set_multicycle_path 2 -setup -from [get_clocks io]',
  ].join('\n');
  assert.deepEqual(lintSdc(text).declared,{create_clock:2,create_generated_clock:1,set_clock_groups:1,set_multicycle_path:1});
  assert.deepEqual(lintSdc(text).issues,[]);
  assert.equal(lintSdc(text+'\ncreate_generated_clock -name bad [get_pins div/Q]').issues[0].code,'generated-source');
});

const failedRun = {
  id: 'run-3',
  state: 'failed',
  currentStage: 'signoff',
  verdictPassed: false,
  attempts: 3,
  metrics: {area: 18432, setup: -0.182, hold: 0.045, violations: 7},
  physicalDetails: {routeDrc: 5, antenna: 2, magicDrc: 0, klayoutDrc: 0, lvs: 0, xor: 0},
  power: {totalW: 0.0084, corner: 'tt_25C'},
  summary: {functionalPass: true, physicalPass: false, timingPass: false, rtl2gdsComplete: false, seconds: 2838},
  attemptRows: [
    {n: 1, state: 'failed', verdictPassed: false, seconds: 2910, metrics: {area: 19204, setup: -0.241, hold: 0.018}, violations: 13, physicalDetails: {routeDrc: 9, antenna: 4}},
    {n: 2, state: 'failed', verdictPassed: false, seconds: 2760, metrics: {area: 18540, setup: -0.193, hold: 0.031}, violations: 9, physicalDetails: {routeDrc: 7, antenna: 2}},
    {n: 3, state: 'failed', verdictPassed: false, seconds: 2838, metrics: {area: 18432, setup: -0.182, hold: 0.045}, violations: 7, physicalDetails: {routeDrc: 5, antenna: 2}, power: {totalW: 0.0084, corner: 'tt_25C'}},
  ],
  reportFiles: [{name: '5_route_drc.rpt', relPath: 'attempt-03/5_route_drc.rpt', kind: 'drc', bytes: 1024}],
};

test('a failed run is never labelled accepted', async () => {
  const {runLabel, runTone} = await load();
  assert.equal(runLabel(failedRun), '未通过');
  assert.equal(runTone(failedRun), 'bad');
  assert.equal(runLabel({state: 'completed'}), '流程结束，待验收');
  assert.equal(runLabel({state: 'completed', verdictPassed: true}), '验收通过');
  assert.equal(runLabel({state: 'running', stale: true}), '已中断');
  assert.equal(runTone({state: 'running'}), 'busy');
});

test('overview and flow warn until the remote job confirms its outcome', async () => {
  const {flowPresentation, statusBanner, runBadgeState} = await load();
  for (const [state, text, action] of [
    ['disconnected', '远端状态待确认', 'stop'],
    ['unknown', '缺少终态回执', 'stop'],
    ['cancel_pending', '等待远端确认停止', 'none'],
  ]) {
    const run = {state: 'running', remoteExecution: {state}};
    const flow = flowPresentation(run);
    assert.ok(flow.title.includes(text));
    assert.equal(flow.action, action);
    assert.equal(runBadgeState(run), 'unknown');
    assert.deepEqual(statusBanner(run, null, []), {
      title: flow.title, detail: flow.detail, tone: 'warn', action: 'flow',
    });
  }
});

test('the workbench shows preparation while the retry restores its inputs', async () => {
  const {flowPresentation, pipelineProgress, stageStates} = await load();
  const {setEdaTranslator} = await import('../src/i18n.js');
  const run = {...failedRun, state:'running', live:true, preparingAttempt:'restart', preparationStartedAt:1000};
  assert.equal(flowPresentation(run).title, '正在准备重试');
  assert.equal(pipelineProgress(run).startedAt, 1000);
  assert.ok(stageStates(run).every(stage => stage.state !== 'active'));
  const review = {...run, preparingAttempt:null, reviewing:true};
  assert.equal(flowPresentation(review).title, 'ChipGO 正在审阅');
  assert.ok(stageStates(review).every(stage => stage.state !== 'active'));
  setEdaTranslator(key => key === '__lang' ? 'en' : key);
  try {
    assert.equal(flowPresentation(run).title, 'Preparing retry');
    assert.equal(pipelineProgress({...run, preparingAttempt:'checkpoint'}).label, 'Restoring checkpoint');
    assert.equal(pipelineProgress(review).label, 'ChipGO is reviewing');
  } finally {
    setEdaTranslator(null);
  }
});

test('stage states follow the engine stage and never claim acceptance', async () => {
  const {stageStates} = await load();
  const states = stageStates(failedRun);
  assert.equal(states.length, 5);
  assert.deepEqual(states.map(stage => stage.key), ['functional', 'synthesis', 'route', 'signoff', 'verify']);
  assert.equal(states[3].state, 'failed');
  assert.equal(states[4].state, 'todo');
  assert.ok(stageStates({verdictPassed: true}).every(stage => stage.state === 'done'));
  assert.ok(stageStates(null).every(stage => stage.state === 'todo'));
});

test('blocked and paused runs retain the current phase without claiming it is running', async () => {
  const {stageStates} = await load();
  for (const state of ['blocked', 'paused', 'waiting', 'waiting-for-user', 'waiting_for_user']) {
    assert.deepEqual(stageStates({state, currentStage: 'route'}).map(stage => stage.state), ['done', 'done', 'blocked', 'todo', 'todo']);
    assert.ok(stageStates({state}).every(stage => stage.state === 'unknown'));
  }
});

test('attempt rows normalize host projection and compute deltas from real numbers only', async () => {
  const {attemptList, computeQor} = await load();
  const attempts = attemptList(failedRun);
  assert.deepEqual(attempts.map(row => row.n), [1, 2, 3]);
  assert.equal(attempts[2].area, 18432);
  const qor = computeQor(failedRun);
  assert.equal(qor.baseline.n, 1);
  assert.equal(qor.candidate.n, 3);
  assert.ok(Math.round(qor.delta.areaPct * 100) / 100 === -4.02);
  assert.equal(qor.delta.setupNs, 0.059);
  assert.equal(qor.delta.violations, -6);
  assert.ok(Math.abs(qor.delta.powerPct) < 1e-9 || qor.delta.powerPct === null);
  const single = computeQor({attempts: 1, metrics: {area: 10}});
  assert.equal(single.delta.areaPct, null);
  assert.equal(attemptList({}).length, 0);
});

test('violations are grouped from per-check counts and zero counts stay healthy', async () => {
  const {violationGroups} = await load();
  const groups = violationGroups(failedRun);
  assert.deepEqual(groups.map(group => group.id), ['routeDrc', 'antenna']);
  assert.equal(groups[0].count, 5);
  assert.equal(groups[0].reportPath, 'attempt-03/5_route_drc.rpt');
  assert.deepEqual(violationGroups({physicalDetails: {routeDrc: 0, lvs: 0}}), []);
  assert.deepEqual(violationGroups({physicalDetails: {}}), []);
});

test('issue list separates blocking from pending and keeps unknown evidence visible', async () => {
  const {issueList} = await load();
  const issues = issueList(failedRun);
  const ids = issues.map(issue => issue.id);
  assert.ok(ids.includes('setup'));
  assert.ok(ids.includes('routeDrc'));
  assert.ok(ids.includes('antenna'));
  // Concrete physical issues already explain the failed physical gate: no duplicate.
  assert.ok(!ids.includes('physical-check'));
  assert.ok(!issues.some(issue => issue.id === 'hold'));
  assert.ok(!issues.some(issue => issue.id === 'timing-missing'));
  const physicalOnly = issueList({metrics: {setup: 0.1, hold: 0.1, violations: null}, summary: {physicalPass: false}});
  assert.ok(physicalOnly.some(issue => issue.id === 'physical-check'));
  const unknown = issueList({metrics: {setup: null, hold: null, violations: null}});
  assert.deepEqual(unknown.map(issue => issue.id), ['timing-missing', 'physical-missing', 'power-missing']);
  assert.deepEqual(issueList(null), []);
});

test('physical pipeline separates CTS from routing and waits for the independent verdict after delivery', async () => {
  const {stageStates}=await load();
  const run={verificationPolicy:'physical-signoff',state:'running',currentStage:'route',
    completedStages:['synthesis','floorplan','placement']};
  const states=overrides=>Object.fromEntries(stageStates({...run,...overrides}).map(row=>[row.key,row.state]));
  assert.equal(states({}).cts,'active');
  assert.equal(states({}).route,'todo');
  const routed=states({routingProgress:{current_step:'detailed_route'}});
  assert.equal(routed.cts,'done');
  assert.equal(routed.route,'active');
  assert.equal(states({completedStages:[...run.completedStages,'cts']}).route,'active');
  assert.equal(states({currentStage:'signoff'}).verify,'active');
  assert.equal(states({currentStage:'verify',completedStages:['signoff'],state:'failed'}).verify,'failed');
  assert.equal(states({verdictPassed:true}).verify,'done');
});

test('Nangate45 physical acceptance rows follow the independent verifier order', async () => {
  const {overviewAcceptanceChecks} = await load();
  const run = {
    verificationPolicy: 'physical-signoff',
    implementationPlatform: 'nangate45',
    summary: {rtl2gdsComplete: true},
  };
  const checks = overviewAcceptanceChecks(run);
  assert.deepEqual(checks.map(check => check.id), [
    'complete', 'sta', 'routing-drc', 'drv', 'klayout-drc', 'lvs', 'acceptance',
  ]);
  assert.deepEqual(checks.map(check => check.state), [
    'pass', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown',
  ]);
});

test('LVS scope stays separate from the verdict and follows the current language', async t => {
  const {overviewAcceptanceChecks,violationGroups} = await load();
  const {setEdaTranslator}=await import('../src/i18n.js');
  t.after(()=>setEdaTranslator(null));
  const base={verificationPolicy:'physical-signoff',implementationPlatform:'nangate45'};
  const lvs=fields=>overviewAcceptanceChecks({...base,...fields}).find(row=>row.id==='lvs');
  for (const [locale,full,blackBox,legacy] of [
    ['zh','完整 LVS','宏黑盒 LVS','版图 LVS'],['en','Full LVS','Macro black-box LVS','Layout LVS'],
  ]) {
    setEdaTranslator(key=>key==='__lang'?locale:key);
    const row=lvs({acceptanceMetrics:{lvsMode:'macro_blackbox',lvsPass:true}});
    assert.equal(row.label,blackBox);
    assert.equal(row.state,'pass');
    assert.match(row.detail,/不比对内部电路|internals excluded/);
    assert.equal(lvs({lvsMode:'full'}).label,full);
    assert.equal(lvs({lvsMode:'full'}).state,'unknown');
    assert.equal(lvs({lvsMode:'macro_blackbox',acceptanceMetrics:{lvsPass:false}}).state,'fail');
    assert.equal(lvs({}).label,legacy);
    assert.equal(lvs({lvsMode:'unrecognized'}).label,legacy);
    const skipped=lvs({acceptanceMetrics:{lvsMode:'skipped_non_native',lvsPass:null}});
    assert.equal(skipped.state,'skipped');
    assert.equal(skipped.statusLabel,locale==='zh'?'已跳过（无原生 LVS）':'Skipped (no native LVS)');
    const drc=lvs({lvsMode:'skipped_drc_failed',acceptanceMetrics:{lvsPass:null,layoutDrc:2}});
    assert.equal(drc.state,'skipped');
    assert.equal(drc.statusLabel,locale==='zh'?'已跳过（DRC 未通过）':'Skipped (DRC failed)');
    const [issue]=violationGroups({lvsMode:'macro_blackbox',physicalDetails:{lvs:1}});
    assert.equal(issue.label,blackBox);
    assert.equal(issue.count,1);
  }
});

test('the workspace file projection keeps the verifier scope, verdict and matching attempts',async()=>{
  const {readRunSummary,CLIENT_STATE_PATH}=await import('../src/runs.js');
  const fields={lvsMode:'macro_blackbox',acceptanceMetrics:{lvsMode:'macro_blackbox',lvsPass:true},
    attemptRows:[{n:1,lvsMode:'full'},{n:2,lvsMode:'macro_blackbox'}]};
  const projection={schemaVersion:1,projection:true,runs:[{id:'r',...fields}]};
  const remote={workspaceFiles:{read:async(_,path)=>({ok:true,value:{eof:true,
    text:JSON.stringify(path.endsWith(CLIENT_STATE_PATH)?projection:{r:{title:'Run'}})}})}};
  const {rows:[row]}=await readRunSummary(remote,'session','/workspace');
  assert.equal(row.lvsMode,fields.lvsMode);
  assert.deepEqual(row.acceptanceMetrics,fields.acceptanceMetrics);
  assert.deepEqual(row.attemptRows,fields.attemptRows);
});

test('optimization history preserves the LVS scope of each attempt',async()=>{
  const {optimizationRows}=await import('../src/optimization-model.mjs');
  const runs=[{id:'run',attempts:3,lvsMode:'full',attemptRows:[{n:1},{n:2,lvsMode:'macro_blackbox'},{n:3}]}];
  assert.deepEqual(optimizationRows(runs,'run').map(row=>row.lvsMode),['full','macro_blackbox',null]);
});

const cleanDrv = {passed:true,maxSlew:{status:'passed',count:0},maxCap:{status:'passed',count:0},
  maxFanout:{status:'not_applicable',count:0}};

test('combined physical rows distinguish violations, missing measurements and disabled fanout', async () => {
  const {overviewAcceptanceChecks} = await load();
  const row = (id,acceptanceMetrics) => overviewAcceptanceChecks({
    verificationPolicy:'physical-signoff',implementationPlatform:'nangate45',acceptanceMetrics,
  }).find(item => item.id === id);
  assert.equal(row('sta',{setup:0,hold:0}).state,'pass');
  assert.equal(row('sta',{setup:0}).state,'unknown');
  assert.equal(row('sta',{setup:-0.01}).state,'fail');
  const tiny = row('sta',{setup:0.04,hold:-0.0001});
  assert.equal(tiny.state,'fail');
  assert.deepEqual(tiny.results.map(row=>row.value),['0.040 ns','-0.0001 ns']);
  assert.equal(tiny.detail,row('sta',{setup:0.4,hold:1}).detail);
  assert.equal(row('routing-drc',{routeDrc:0,antenna:'violations'}).state,'fail');
  assert.equal(row('routing-drc',{routeDrc:0,antenna:'unverified'}).state,'unknown');
  const drv = (patch={}) => row('drv',{drv:{...cleanDrv,...patch}});
  assert.equal(drv().state,'pass');
  assert.deepEqual(drv().results.map(row=>row.value),['0 条违例','0 条违例','不适用']);
  assert.equal(drv({maxFanout:{status:'unverified',count:0},passed:false}).state,'unknown');
  assert.equal(drv({maxCap:null}).state,'unknown');
  assert.equal(drv({passed:false}).state,'fail');
  for (const key of ['maxSlew','maxCap','maxFanout']) {
    const failed = drv({[key]:{status:'violations',count:3},passed:false});
    assert.equal(failed.state,'fail');
    assert.equal(failed.detail,drv().detail);
    assert.equal(failed.results.find(row=>row.result===false).value,'3 条违例');
  }
});

test('acceptance gates are pass/fail/unknown, never optimistic', async () => {
  const {gateChecks} = await load();
  const gates = Object.fromEntries(gateChecks(failedRun).map(gate => [gate.id, gate.state]));
  assert.equal(gates.functional, 'pass');
  assert.equal(gates.timing, 'fail');
  assert.equal(gates.physical, 'fail');
  assert.equal(gates.complete, 'fail');
  assert.equal(gates.acceptance, 'unknown');
  assert.equal(gateChecks({...failedRun, verdictRecorded:true}).find(gate => gate.id==='acceptance').state, 'fail');
  assert.ok(gateChecks(null).every(gate => gate.state === 'unknown'));
  assert.ok(gateChecks({summary: {functionalPass: true}}).every(gate => gate.state === 'unknown' || gate.state === 'pass'));
});

test('pipeline and acceptance share the verifier outcome even when lifecycle data is stale', async () => {
  const {stageStates, overviewAcceptanceChecks, statusBanner, runLabel} = await load();
  const cases = [
    [{state:'failed', currentStage:'route', verdictPassed:false}, 'todo', 'unknown', '待执行'],
    [{state:'running', currentStage:'verify', verdictPassed:false}, 'active', 'unknown', '进行中'],
    [{state:'failed', currentStage:'verify'}, 'failed', 'unknown', '验收未完成'],
    [{state:'completed', currentStage:'verify'}, 'blocked', 'unknown', '结论未记录'],
    [{state:'failed', currentStage:'route', resultStatus:'FAIL', verdictPassed:false, verdictRecorded:true}, 'failed', 'fail', '未通过'],
    [{state:'failed', currentStage:'route', resultStatus:'INCOMPLETE', verdictPassed:false}, 'blocked', 'unknown', '验收未完成'],
    [{state:'completed', verdictPassed:true, resultStatus:'PASS_WITH_LIMITATIONS'}, 'done', 'pass', '通过（有限制）'],
    [{state:'failed', verdictPassed:false, verdictRecorded:true, resultStatus:'PASS_WITH_LIMITATIONS'}, 'failed', 'fail', '未通过'],
  ];
  for (const [run, stage, gate, label] of cases) {
    const step = stageStates(run).find(item => item.key === 'verify');
    const verdict = overviewAcceptanceChecks(run).find(item => item.id === 'acceptance');
    assert.deepEqual([step.state, verdict.state, step.statusLabel, verdict.statusLabel], [stage, gate, label, label]);
  }
  const legacy = {state:'completed', verdictPassed:true};
  assert.equal(runLabel(cases.at(-1)[0]), '未通过');
  assert.match(statusBanner(legacy, null, []).title, /验收通过.*明细不全/);
  assert.equal(overviewAcceptanceChecks(legacy).filter(gate => gate.state === 'unknown').length, 4);
  const physical = {verificationPolicy:'physical-signoff', implementationPlatform:'nangate45', flowSchema:2,
    state:'completed', currentStage:'verify', verdictPassed:true, resultStatus:'PASS',
    metrics:{setup:-10}, summary:{rtl2gdsComplete:true},
    acceptanceMetrics:{setup:0, hold:0.02, routeDrc:0, antenna:'passed', drv:cleanDrv, layoutDrc:0, lvsPass:true}};
  assert.ok(overviewAcceptanceChecks(physical).every(gate => gate.state === 'pass'));
  const {acceptanceDetailsMissing,overviewProgress}=await load();
  const nonNative={...physical, acceptanceMetrics:{...physical.acceptanceMetrics,lvsMode:'skipped_non_native',lvsPass:null}};
  assert.equal(acceptanceDetailsMissing(overviewAcceptanceChecks(nonNative)),false);
  assert.equal(overviewProgress(nonNative).acceptance.percent,100);
  assert.doesNotMatch(statusBanner(nonNative,null,[]).title,/明细不全/);
  assert.equal(stageStates(physical).find(item => item.key === 'signoff').statusLabel, '通过');
  assert.equal(overviewAcceptanceChecks({...physical, acceptanceMetrics:null}).find(gate => gate.id === 'sta').state, 'unknown');
});

test('overview rings use stage checkpoints and independently evaluated gates', async () => {
  const {overviewProgress} = await load();
  const running = overviewProgress({
    state:'running', currentStage:'route', live:true,
    stageProgress:{route:{completed:6,total:10}},
    summary:{functionalPass:true},
  });
  assert.equal(running.pipeline.percent, 52);
  assert.equal(running.acceptance.percent, 20);
  assert.equal(running.acceptance.active, false);
  const verifying = overviewProgress({state:'running', currentStage:'verify', live:true, verificationPolicy:'physical-signoff'});
  assert.equal(verifying.pipeline.percent, 85);
  assert.equal(verifying.acceptance.percent, 0);
  assert.equal(verifying.acceptance.active, true);
  const passed = overviewProgress({state:'completed', verdictPassed:true, verificationPolicy:'physical-signoff'});
  assert.equal(passed.pipeline.percent, 100);
  assert.equal(passed.acceptance.percent, 25);
});

test('requirement summary reads frozen task contracts and keeps missing fields null', async () => {
  const {requirementSummary, acceptanceSourceLabel} = await load();
  const task = {status: 'ok', task: {version: 2, requirementsStatus: 'confirmed', requirements: {top: 'mac', clock: 'clk', period: 5, acceptance: {source: 'maintainer'}, definition: {limits: {max_area: 20000}, functionalSpec: 'spec'}}}};
  const summary = requirementSummary(task);
  assert.equal(summary.version, 2);
  assert.equal(summary.confirmed, true);
  assert.equal(summary.top, 'mac');
  assert.equal(summary.period, 5);
  assert.equal(summary.maxArea, 20000);
  assert.equal(acceptanceSourceLabel(summary.acceptanceSource), '维护者固定测试');
  assert.equal(acceptanceSourceLabel('benchmark-assumed'), null);
  assert.equal(acceptanceSourceLabel('unverified'), null);
  assert.equal(requirementSummary({status: 'empty'}), null);
});

test('status banner and suggestions only point at real conditions', async () => {
  const {statusBanner, suggestions} = await load();
  const {issueList} = await load();
  const start = statusBanner(null, null, []);
  assert.equal(start.action, 'start');
  const blocked = statusBanner(failedRun, null, issueList(failedRun));
  assert.equal(blocked.tone, 'bad');
  assert.match(blocked.title, /^需修复 7 条物理违例/);
  const hints = suggestions(failedRun, null);
  assert.ok(hints.some(item => item.id === 'setup'));
  assert.ok(hints.length <= 4);
  const none = suggestions(null, null);
  assert.ok(none.some(item => item.action === 'spec'));
});

test('physical violation totals and issue groups use distinct counts', async () => {
  const {issueList, physicalViolationCount, statusBanner} = await load();
  const run = {state:'failed', metrics:{setup:-0.18, hold:0.04, violations:7},
    physicalDetails:{routeDrc:5, antenna:2}, power:{totalW:0.001}};
  const groups = issueList(run);
  assert.equal(physicalViolationCount(run), 7);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.filter(group => group.violationCount !== undefined).map(group => group.violationCount), [5, 2]);
  assert.equal(statusBanner(run, null, groups).title, '需修复 7 条物理违例，另有 1 组待处理');
  const partial = {...run, metrics:{...run.metrics, violations:null}};
  assert.equal(physicalViolationCount(partial), null);
  assert.equal(issueList(partial).find(group => group.id === 'routeDrc').violationCount, 5);
  assert.equal(statusBanner(partial, null, issueList(partial)).title, '需处理 3 个问题分组');
  assert.equal(physicalViolationCount({metrics:{violations:0}}), 0);
  assert.equal(physicalViolationCount({metrics:{violations:2.5}}), null);
  const aggregateOnly = {...run, physicalDetails:{}};
  assert.equal(issueList(aggregateOnly).find(group => group.id === 'physical').violationCount, 7);
});

test('preflight summary distinguishes ready, attention and blocked', async () => {
  const {preflightSummary} = await load();
  assert.equal(preflightSummary({status: 'missing'}).status, 'unknown');
  const ready = preflightSummary({status: 'ok', data: {passed: true, checks: [{id: 'docker', status: 'pass'}]}});
  assert.equal(ready.status, 'ready');
  assert.equal(ready.passed, true);
  const attention = preflightSummary({status: 'ok', data: {checks: [{id: 'image', status: 'skip'}]}});
  assert.equal(attention.status, 'attention');
  const blocked = preflightSummary({status: 'ok', data: {checks: [{id: 'docker', status: 'fail', remediation: 'start docker'}]}});
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.failed[0].remediation, 'start docker');
});

test('formatting helpers keep unknown values explicit', async () => {
  const {finite, fmt, fmtMetric, fmtNs, fmtPower, fmtBytes, fmtDuration, fmtPct, fmtDate, fmtRelativeTime, stageIndexOf, runBadgeState, violatesMetric} = await load();
  assert.equal(finite(null), false);
  assert.equal(fmt(null), '—');
  assert.equal(fmtNs(-0.182), '-0.182 ns');
  assert.equal(fmtPower(0.0084), '8.40 mW');
  assert.equal(fmtMetric(35.28,'percent'),'35.3%');
  assert.equal(fmtMetric(12345.6,'um2',{withUnit:false}),'12,346');
  assert.equal(fmtNs(-0.2),'-0.200 ns');
  assert.equal(violatesMetric('setup_wns',-0.2),true);
  assert.equal(violatesMetric('violations',2),true);
  assert.equal(violatesMetric('area',null),false);
  assert.equal(runBadgeState({state:'running',verdictPassed:false}),'active');
  assert.equal(runBadgeState({state:'blocked',verdictPassed:false}),'todo');
  assert.equal(runBadgeState({state:'completed',resultStatus:'INCOMPLETE',verdictPassed:false}),'unknown');
  assert.equal(fmtBytes(2048), '2 KB');
  assert.equal(fmtDuration(2838), '47.3 分钟');
  assert.equal(fmtPct(-4.02), '-4%');
  assert.equal(fmtRelativeTime('not-a-date'), 'not-a-date');
  const localMidnight = new Date(2026, 9, 20, 0, 2);
  assert.equal(fmtDate(localMidnight.toISOString(),'zh-CN'), '2026-10-20 00:02');
  assert.equal(fmtDate(localMidnight.getTime(),'en-US'), '2026-10-20 00:02');
  assert.equal(fmtDate('not-a-date'), '—');
  assert.equal(fmtRelativeTime(new Date(Date.now() - 120000).toISOString()), '2 分钟前');
  assert.equal(stageIndexOf({currentStage: 'signoff'}), 3);
  assert.equal(stageIndexOf({currentStage: 'route'}), 2);
  assert.equal(stageIndexOf({}), -1);
});

test('projected evidence keeps shared-workspace runs visible when listing is refused', async () => {
  const {projectedReportEntries} = await load();
  const entries = projectedReportEntries({
    tag: 'run-1',
    reportFiles: [
      {relPath: 'attempt-01/summary.json', kind: 'summary', bytes: 42},
      {relPath: 'attempt-01/input/runs/flow/final/metrics.json', kind: 'metrics', bytes: 128},
      {relPath: '../outside.txt', kind: 'report', bytes: 1},
    ],
    gdsPath: 'attempt-01/input/runs/flow/final/gds/chip.gds',
    layoutPath: 'desktop/eda/.runtime/runs/run-1/attempt-01/layout.png',
  });
  assert.deepEqual(entries.map(entry => entry.name), [
    'attempt-01/summary.json',
    'attempt-01/input/runs/flow/final/metrics.json',
    'attempt-01/input/runs/flow/final/gds/chip.gds',
    'attempt-01/layout.png',
  ]);
  assert.equal(entries[0].size, 42);
});


test('routing plateau, timeout and cancellation messages follow the selected language',async()=>{
  const {executionMessage}=await load();
  const {setEdaTranslator}=await import('../src/i18n.js');
  try{
    setEdaTranslator(key=>key==='__lang'?'en':key);
    assert.equal(executionMessage('EDA 执行器退出：130'),'EDA executor exited: 130');
    assert.match(executionMessage('routing_stagnation'),/plateaued/);
    setEdaTranslator(key=>key==='__lang'?'zh':key);
    assert.match(executionMessage('routing_stagnation'),/布线违例长期停滞/);
  }finally{setEdaTranslator(null);}
});

test('pipeline badge uses the current step and anchors a live verification lease', async () => {
  const {pipelineProgress} = await load();
  const {setEdaTranslator} = await import('../src/i18n.js');
  const run = {
    state: 'running', currentStage: 'verify',
    routingProgress: {current_step: 'OpenROAD.DetailedRouting', last_completed_iteration: {elapsed_seconds: 364}},
    verificationProgress: {
      stage: 'formal_equivalence', lease_id: 'lease', elapsed_seconds: 613.54,
      expires_at_ms: 1794289022095, last_progress_seconds: 574.03, observation_window_seconds: 360,
    },
  };
  try {
    setEdaTranslator(key => key === '__lang' ? 'en' : key);
    assert.equal(pipelineProgress(null),null);
    assert.deepEqual(pipelineProgress(run), {
      id: 'lease', label: 'Formal equivalence', elapsed: 613.54, startedAt: 1794288088065,
    });
    assert.deepEqual(pipelineProgress({...run, verificationProgress: null, stageStartedAt: 1794288000000}), {
      id: 'verify', label: 'Independent acceptance', startedAt: 1794288000000,
    });
    assert.equal(pipelineProgress({...run, verificationProgress: {stage: 'gate_smoke', elapsed_seconds: 3, sampled_at_ms: 1794288005000}}).startedAt, 1794288002000);
    assert.equal(pipelineProgress({...run, state: 'completed'}), null);
    assert.equal(pipelineProgress({...run, stale: true}), null);
    setEdaTranslator(key => key === '__lang' ? 'zh' : key);
    assert.deepEqual(pipelineProgress({...run, currentStage: 'route'}), {
      id: 'detailed-routing', label: '详细布线', elapsed: 364,
    });
    const routingProgress = {current_step: 'OpenROAD.DetailedRouting', last_completed_iteration: null};
    assert.deepEqual(pipelineProgress({...run, currentStage: 'route', routingProgress: {...routingProgress, started_at_ms: 1794288010000}}), {
      id: 'detailed-routing', label: '详细布线', startedAt: 1794288010000,
    });
    assert.deepEqual(pipelineProgress({...run, currentStage: 'route', routingProgress, stageStartedAt: 1794288000000}), {
      id: 'detailed-routing', label: '详细布线', startedAt: 1794288000000,
    });
    const modern = {state:'running', currentStage:'verify', flowSchema:2, verificationPolicy:'physical-signoff', stageStartedAt:1794288000000};
    assert.deepEqual(pipelineProgress(modern), {id:'signoff', label:'独立验收', startedAt:1794288000000});
    assert.deepEqual(pipelineProgress({...modern, verificationProgress:{
      stage:'drc', status:'running', started_at_ms:1794288010000, elapsed_seconds:3,
    }}), {id:'drc', label:'独立版图 DRC', startedAt:1794288010000, elapsed:3});
    assert.equal(pipelineProgress({...modern, currentStage:'route', routingProgress:{
      current_step:'fill', step_started_at_ms:1794288020000,
    }}).startedAt,1794288020000);
  } finally {
    setEdaTranslator(null);
  }
});
