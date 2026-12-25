// Read-only decisions from immutable run evidence, shared by Harness tools.
import fs from 'node:fs';
import flowDefinition from '../eda/flow-stages.json' with {type:'json'};
import path from 'node:path';
import {digest, confined} from './project.mjs';
import {objectiveDecision} from './optimization-objective.mjs';
import {readMetricsJson} from './metrics.mjs';
import {DEFAULT_PDK,PDK_PLATFORMS} from './platforms.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const read = file => {try {return JSON.parse(fs.readFileSync(file, 'utf8'));} catch(e) {if(e.code === 'ENOENT' || e instanceof SyntaxError)return null; throw e;}};
const canonical = value => JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))) : x);
const equal = (a, b) => canonical(a) === canonical(b);
const delta = (a, b) => finite(a) && finite(b) ? b - a : null;
const percent = (a, b) => finite(a) && finite(b) && a !== 0 ? (b - a) / Math.abs(a) * 100 : null;
function worstTimingRecord(metrics,kind) {
  const prefix=`timing__${kind}__ws__corner:`;
  let worst=null;
  for (const [key,value] of Object.entries(metrics)) {
    if (key.startsWith(prefix)&&finite(value)&&(!worst||value<worst.ns)) worst={ns:value,corner:key.slice(prefix.length)};
  }
  return worst;
}
const worstTiming = (metrics,kind) => worstTimingRecord(metrics,kind)?.ns ?? null;

/** An older acceptance can acquire a derived LEF without rewriting its verdict. */
export function verifiedLefArtifact(work, verdict) {
  if (verdict?.passed!==true || !['PASS','PASS_WITH_LIMITATIONS'].includes(verdict.result_status) ||
      (verdict.acceptance_schema===2 && verdict.electrical_pass!==true) ||
      !verdict.artifacts?.odb?.sha256) return null;
  try {
    const receipt=read(path.join(work,'lef-export.json'));
    const artifact=receipt?.artifact;
    if (receipt?.schema!==1 || receipt.odb_sha256!==verdict.artifacts.odb.sha256 ||
        !/^input\/runs\/flow\/final\/lef\/[A-Za-z_][A-Za-z0-9_]*\.lef$/.test(artifact?.path ?? '')) return null;
    if (verdict.artifacts.lef && (verdict.artifacts.lef.path!==artifact.path ||
        verdict.artifacts.lef.sha256!==artifact.sha256)) return null;
    const file=confined(work,artifact.path);
    const stat=fs.statSync(file);
    return stat.isFile() && stat.size>0 && stat.size===artifact.bytes && digest(file)===artifact.sha256
      ? artifact : null;
  } catch { return null; }
}

export function physicalDefinition(value) {
  if (value === undefined) return undefined;
  const box = value?.die_area_um;
  if (!value || Array.isArray(value) || Object.keys(value).some(k => k !== 'die_area_um') ||
      !Array.isArray(box) || box.length !== 4 || !box.every(finite) || box[2] <= box[0] || box[3] <= box[1])
    throw Error('physical.die_area_um must be [x0,y0,x1,y1] in micrometers');
  return {die_area_um: [...box]};
}

export function enforcePhysical(config, definition) {
  const physical = physicalDefinition(definition.physical);
  if (!physical) return;
  const box = Array.isArray(config.DIE_AREA) ? config.DIE_AREA : typeof config.DIE_AREA === 'string' ? config.DIE_AREA.trim().split(/\s+/).map(Number) : null;
  if (!equal(box, physical.die_area_um))
    throw Error('PHYSICAL_BOUNDARY_CHANGED: freeze DIE_AREA matching physical.die_area_um');
}

export function coverageDeclaration(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['covered', 'unverified'].includes(k)))
    throw Error('coverage must contain covered/unverified string arrays');
  for (const list of Object.values(value))
    if (!Array.isArray(list) || list.length > 64 || list.some(s => typeof s !== 'string' || !s.trim() || s.length > 500))
      throw Error('coverage must contain bounded non-empty strings');
  return {covered: value.covered || [], unverified: value.unverified || [], source: 'declaration-not-measured-coverage'};
}

export function physicalOverhead(baseline, candidate) {
  const keys = ['tap_cell', 'antenna_cell', 'clock_buffer', 'clock_inverter', 'timing_repair_buffer', 'sequential_cell', 'multi_input_combinational_cell'];
  return {cellCountDelta: delta(baseline?.design__instance__count, candidate?.design__instance__count),
    cellClassDelta: Object.fromEntries(keys.map(key => [key, delta(baseline?.['design__instance__count__class:' + key], candidate?.['design__instance__count__class:' + key])])),
    wirelengthDeltaUm: delta(baseline?.route__wirelength, candidate?.route__wirelength),
    coreAreaPct: percent(baseline?.design__core__area, candidate?.design__core__area),
    dieAreaPct: percent(baseline?.design__die__area, candidate?.design__die__area),
    note: 'Observed differences, not a causal proof. Attribute power only after matched per-corner component analysis.'};
}

function snapshot(work) {
  const config = read(path.join(work, 'input/config.json')) || {};
  const verdict = read(path.join(work, 'verdict.json'));
  const metricsFile = path.join(work, 'input/runs/flow/final/metrics.json');
  const metrics = readMetricsJson(metricsFile);
  const lock = read(path.join(work,'input-lock.json'));
  let inputsMatch = !!lock && typeof lock === 'object' && Object.keys(lock).length > 0;
  for(const [rel,expected] of Object.entries(lock || {})){
    try{if(digest(confined(path.join(work,'input'),rel))!==expected)inputsMatch=false;}catch{inputsMatch=false;}
  }
  const task = read(path.join(work, 'input/task-requirements.json'));
  const manifest = read(path.join(work, '../manifest.json')) || {};
  const sdc = ['PNR_SDC_FILE', 'SIGNOFF_SDC_FILE'].map(key => {
    const rel = config[key];
    try {return typeof rel === 'string' && rel.startsWith('dir::') ? digest(confined(path.join(work, 'input'), rel.slice(5))) : null;}
    catch {return null;}
  });
  const power = read(path.join(work, 'power-estimate.json'));
  const accepted = !!metrics && inputsMatch && verdict?.passed === true && ['PASS', 'PASS_WITH_LIMITATIONS'].includes(verdict.result_status) &&
    (verdict.verification_policy==='physical-signoff' || verdict.functional_pass===true) &&
    ['physical_pass','timing_pass'].every(k=>verdict[k]===true) &&
    (verdict.acceptance_schema!==2 || verdict.electrical_pass===true) &&
    (verdict.verifier_exit === undefined || verdict.verifier_exit === 0) && !!verdict.metrics_sha256 &&
    fs.existsSync(metricsFile) && digest(metricsFile) === verdict.metrics_sha256;
  const pdk=config.PDK || DEFAULT_PDK;
  return {config, verdict,inputsMatch,controller:manifest.controller, timingConditions:task?.timingConditions, metrics:metrics || {}, power, accepted, lock, objective: task?.requirements?.definition?.optimization, basis: {
    requirementHash: task?.requirementHash, top: config.DESIGN_NAME, clock: config.CLOCK_PORT,
    period: config.CLOCK_PERIOD, sdc, pdk, library:config.STD_CELL_LIBRARY || PDK_PLATFORMS[pdk]?.library,
    timingCorners:Object.keys(metrics||{}).filter(k=>k.startsWith('timing__setup__ws__corner:')).map(k=>k.split('__corner:')[1]).sort(),
    holdCorners:Object.keys(metrics||{}).filter(k=>k.startsWith('timing__hold__ws__corner:')).map(k=>k.split('__corner:')[1]).sort(),
    pins: manifest.pins, toolIdentity: manifest.tool_identity}};
}

export function powerIdentity(p){
 if(!p)return null;
 const {method,measurement_type,activity_assumption,activity,coverage_scope,coverage,period_ns,workload_sha256,window,clock_activity}=p;
 const fields={method,measurement_type,activity_assumption,activity,coverage_scope,coverage,period_ns,workload_sha256,window,clock_activity,
 expected_corners:Array.isArray(p.expected_corners)?[...p.expected_corners].sort():[]};
 return Object.fromEntries(Object.entries(fields).filter(([,value])=>value!==undefined));
}
export function powerMismatch(left,right){
 const a=powerIdentity(left),b=powerIdentity(right),reasons=[];
 for(const k of ['method','measurement_type','activity_assumption','coverage_scope','period_ns','coverage','activity','clock_activity']){
  if(!equal(a?.[k],b?.[k])||(!['activity','coverage','clock_activity'].includes(k)&&!a?.[k]))reasons.push('power-basis-'+k);
 }
 if(a?.measurement_type==='gate_vcd'&&(!/^[a-f0-9]{64}$/i.test(a.workload_sha256??'')||!a.window||!Object.keys(a.window).length||a.workload_sha256!==b?.workload_sha256||!equal(a.window,b?.window)))reasons.push('power-workload-mismatch');
 if(!a?.expected_corners.length||!equal(a.expected_corners,b?.expected_corners))reasons.push('power-basis-corners');
 return reasons;
}
function powerEvidence(work, p) {
  const reasons = [];
  for (const field of ['method', 'measurement_type', 'activity_assumption', 'coverage_scope'])
    if (typeof p?.[field] !== 'string' || !p[field]) reasons.push('missing-power-' + field);
  const corners = Array.isArray(p?.corners) ? p.corners : [];
  const expected = p?.expected_corners;
  if (p?.status !== 'estimated' || p?.unit !== 'W' || !finite(p?.period_ns) || p.period_ns <= 0 || !finite(p?.total_w)) reasons.push('power-unavailable');
  if (!corners.length || !Array.isArray(expected) ||
      new Set(expected).size !== expected.length || !equal([...expected].sort(), (corners || []).map(c => c.corner).sort())) reasons.push('power-corner-coverage');
  for (const c of corners || []) {
    if (!['total_w', 'internal_w', 'switching_w', 'leakage_w'].every(k => finite(c[k]) && c[k] >= 0) ||
        Math.abs(c.internal_w + c.switching_w + c.leakage_w - c.total_w) > Math.max(1e-12, Math.abs(c.total_w) * 1e-5)) reasons.push('invalid-power-components');
    try { if (!c.path || !c.sha256 || digest(confined(work, c.path)) !== c.sha256) reasons.push('power-report-hash-mismatch'); }
    catch { reasons.push('missing-power-report'); }
  }
  const worst = (corners || []).reduce((a, b) => !a || b.total_w > a.total_w ? b : a, null);
  if (!worst || p.corner !== worst.corner || p.total_w !== worst.total_w) reasons.push('power-statistic-not-worst-corner');
  return reasons;
}

function verifiedAdapterPower(work, profile, verdict, report, config) {
  // Only an independently reported, complete set of corner measurements is
  // eligible for a power objective. Stage-level power_w stays exploratory.
  try {
    const value=report.power;
    if (!value || value.period_ns!==config.CLOCK_PERIOD ||
        !equal([...value.expected_corners].sort(),[...profile.technology.corners].sort())) return null;
    const directory=path.dirname(confined(work,verdict.verification_receipt));
    const corners=value.corners.map(row=>({...row,path:path.relative(work,confined(directory,row.path)).split(path.sep).join('/')}));
    const power={...value,corners};
    return powerEvidence(work,power).length || powerMismatch(power,power).length ? null : power;
  } catch { return null; }
}

function scriptDelivery(work,profile) {
  const verdict=read(path.join(work,'verdict.json'));
  const blocked={accepted:false,status:verdict?.result_status??'INCOMPLETE', reasons:['missing-or-changed-independent-evidence']};
  if(profile.testOnly || verdict?.passed!==true || verdict.result_status!=='PASS' || !verdict.acceptance_id ||
      verdict.verifier_exit!==0 || verdict.flowProfile!==profile.id || verdict.verifier!==profile.verifier)return blocked;
  const config=read(path.join(work,'input/config.json'));
  const inputs=read(path.join(work,'input-lock.json'));
  const matches=(root,name,expected)=>typeof expected==='string' && digest(confined(root,name))===expected;
  try {
    if(!matches(work,verdict.verification_receipt,verdict.verification_sha256) ||
        !Object.entries(inputs).every(([name,hash])=>matches(path.join(work,'input'),name,hash)) ||
        !Object.values(verdict.artifacts).every(row=>matches(work,row.path,row.sha256)) ||
        !Object.values(verdict.checks).every(row=>matches(work,row.report,row.sha256)))return blocked;
  }catch{return blocked;}
  const metrics={},checks={};
  const verified=read(confined(work,verdict.verification_receipt));
  if (!verified || !inputs?.['config.json'] || !inputs['task-requirements.json'] ||
      verified.inputManifestSha256!==digest(confined(work,'input-lock.json')) ||
      !['layout','netlist','constraints','parasitics'].every(role=>verdict.artifacts[role]?.sha256) ||
      !Object.entries(verdict.artifacts).every(([role,row])=>verified.artifactHashes?.[role]===row.sha256))
    return blocked;
  for (const key of ['setup','hold','electrical','antenna','drc','lvs']) {
    const row=verdict.checks[key], raw=verified.checks?.[key];
    if (row?.accepted!==true || raw?.passed!==true || raw.sha256!==row.sha256) return blocked;
    if (['setup','hold'].includes(key)) {
      if (!equal(raw.slackNs,row.slackNs) || !profile.technology.corners.every(c=>
        finite(row.slackNs?.[c]) && row.slackNs[c]>=0)) return blocked;
    } else if (raw.violations!==0 || row.violations!==0) return blocked;
  }
  const power=verifiedAdapterPower(work,profile,verdict,verified,config);
  if (finite(verified?.areaUm2) && verified.areaUm2>0) metrics.areaUm2=verified.areaUm2;
  if (finite(verified?.wirelengthUm) && verified.wirelengthUm>=0) metrics.wirelengthUm=verified.wirelengthUm;
  for(const kind of ['setup','hold']){
    const [corner,value]=profile.technology.corners.map(c=>[c,verdict.checks[kind].slackNs[c]]).sort((a,b)=>a[1]-b[1])[0];
    metrics[kind+'Ns']=value;metrics[kind+'Corner']=corner;
  }
  for(const kind of ['electrical','antenna','drc','lvs'])checks[kind]=verdict.checks[kind].violations;
  return {accepted:true,status:verdict.result_status,acceptanceId:verdict.acceptance_id,verificationPolicy:verdict.verification_policy,
    top:config.DESIGN_NAME,periodNs:config.CLOCK_PERIOD,metrics,checks,metricsSha256:verdict.verification_sha256,artifacts:verdict.artifacts,
    stageSeconds:Object.fromEntries(flowDefinition.stages.map(stage=>[stage,read(path.join(work,stage+'-execution.json'))?.seconds??null])),
    rtlHashes:Object.fromEntries(Object.entries(inputs).filter(([name])=>/\.(?:svh?|vh?)$/i.test(name))),
    power:power ? {available:true,totalW:power.total_w,corner:power.corner,method:power.method,
      measurementType:power.measurement_type,activity:power.activity_assumption,record:power}
      : {available:false,reasons:['unreported']},verificationScope:{timing_corners:profile.technology.corners,functional_status:'not-performed'}};
}

// A failed DRC verdict may still have an independently hashed power measurement.
export function exploratoryPower(work){
  const {config,power,verdict,inputsMatch}=snapshot(work);
  if(!inputsMatch || verdict?.passed!==false || !verdict.acceptance_id ||
     !verdict.metrics_sha256 || digest(confined(work,'input/runs/flow/final/metrics.json'))!==verdict.metrics_sha256 ||
     power?.period_ns!==config.CLOCK_PERIOD || powerEvidence(work,power).length || powerMismatch(power,power).length)return null;
  return {available:true,totalW:power.total_w,exploratory:true};
}

export function singleImplementationEvidence(work) {
  const manifest=read(path.join(work,'../manifest.json'));
  if(manifest?.flowProfile?.adapters)return scriptDelivery(work,manifest.flowProfile);
  const {accepted, config, verdict, metrics, power, lock, timingConditions} = snapshot(work);
  if (!accepted) return {accepted:false, status:verdict?.result_status ?? 'INCOMPLETE', reasons:['independent-acceptance-or-metrics-hash-missing']};
  const powerReasons=powerEvidence(work,power);
  if (power?.period_ns !== config.CLOCK_PERIOD) powerReasons.push('power-period-mismatch');
  const setup=worstTimingRecord(metrics,'setup'), hold=worstTimingRecord(metrics,'hold');
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const stageSeconds = Object.fromEntries((manifest?.flowSchema===flowDefinition.schema?flowDefinition.stages:['synthesis','floorplan','placement','route','extracted_sta','signoff']).map(stage=>{
    const receipt=read(path.join(work,stage+'-execution.json'));
    return [stage,receipt?.returncode===0 && finite(receipt.seconds) ? receipt.seconds : null];
  }));
  stageSeconds.verify=verdict.verification_seconds ?? null;
  const rtlHashes=Object.fromEntries(Object.entries(lock).filter(([name])=>/\.(?:svh?|vh?)$/i.test(name)));
  const checks = {
    routingDrc:count(verdict.physical_metrics?.route__drc_errors),
    klayoutDrc:count(verdict.physical_metrics?.klayout__drc_error__count),
    lvsMismatches:count(verdict.physical_metrics?.design__lvs_error__count),
    antennaNets:count(metrics.antenna__violating__nets), antennaPins:count(metrics.antenna__violating__pins),
    maxSlew:count(metrics.timing__drv__max_slew), maxCapacitance:count(metrics.timing__drv__max_cap),
    maxFanout:count(metrics.timing__drv__max_fanout),
  };
  const artifacts={...verdict.artifacts};
  if (!artifacts.lef) {
    const lef=verifiedLefArtifact(work,verdict);
    if (lef) artifacts.lef=lef;
  }
  return {accepted:true, ...(timingConditions ? {timingConditions} : {}), verificationPolicy:verdict.verification_policy ?? null, status:verdict.result_status, top:config.DESIGN_NAME, periodNs:config.CLOCK_PERIOD,
    ...(verdict.verification_policy==='physical-signoff' ? {functional_pass:null} : {}),
    acceptanceId:verdict.acceptance_id ?? null, metricsSha256:verdict.metrics_sha256,
    metrics:{areaUm2:metrics.design__instance__area ?? null, cells:metrics.design__instance__count ?? null,
      wirelengthUm:metrics.route__wirelength ?? null, setupNs:setup?.ns ?? null, holdNs:hold?.ns ?? null,
      setupCorner:setup?.corner ?? null, holdCorner:hold?.corner ?? null},
    power:powerReasons.length ? {available:false,reasons:[...new Set(powerReasons)]} :
      {available:true, corner:power.corner,totalW:power.total_w,method:power.method,measurementType:power.measurement_type,activity:power.activity_assumption},
    verificationScope:verdict.verification_scope ?? null, physicalContract:verdict.physical_contract ?? null,
    artifacts, checks, stageSeconds, rtlHashes};
}

function evaluationLines(evaluation,zh,format){
  if(!evaluation?.totals)return [];
  const {totals,runs,bySource}=evaluation;
  return [
    zh?'## 全任务运行与归因':'## Task-wide runs and attribution','',
    `${zh?'运行数':'Runs'} ${totals.runs} · ${zh?'实现尝试':'Implementation attempts'} ${totals.attempts}`,
    `${zh?'首末运行间隔':'First start to last stop'} ${format(totals.elapsedSeconds)} s · ${zh?'运行时段并集':'Union of run windows'} ${format(totals.runWallSeconds)} s`,
    `${zh?'有回执的执行动作累计耗时':'Sum of recorded executor action durations'} ${format(totals.executorActionSeconds)} s`,
    `${zh?'人工答复':'Human answers'} ${totals.manualAnswers} · ${zh?'自动代答':'Automatic answers'} ${totals.automaticAnswers} · ${zh?'来源待确认的答复':'Answers with unknown origin'} ${totals.unknownAnswers}`,
    ...runs.map(run=>`- \`${run.runId}\` · ${run.outcome} · ${zh?'尝试':'Attempts'} ${run.attempts} · ${format(run.wallSeconds)} s`),
    `${zh?'按来源记录的工具调用':'Tool calls by source'} · ${Object.entries(bySource).filter(([,counts])=>counts['tool-call']).map(([source,counts])=>source+' '+counts['tool-call']).join(', ')||'—'}`,
    `${zh?'规则控制器执行动作':'Rule-controller actions'} ${bySource['rule-controller']?.['executor-action']??0} · ${zh?'其中重试':'Restarts'} ${bySource['rule-controller']?.actions?.restart??0}`,'',
  ];
}

export function renderSingleReport(result, runId, attempt, locale='zh') {
  const zh=locale==='zh', m=result.metrics, p=result.power;
  const format=value=>finite(value)?Number(value.toFixed(8)):'—';
  return [zh?'# 实现基线验收报告':'# Implementation baseline report','',
    `${zh?'运行':'Run'} \`${runId}\` · ${zh?'尝试':'Attempt'} ${attempt} · \`${result.status}\``,
    `${zh?'顶层与周期':'Top and period'} · \`${result.top}\` · ${format(result.periodNs)} ns`,'',
    ...(result.timingConditions?.revision ? [
      `${zh?'初始周期':'Initial period'} · ${format(result.timingConditions.initialPeriodNs)} ns · ${zh?'实际验收周期':'Accepted period'} · ${format(result.periodNs)} ns`,
      `${zh?'SDC 调整原因':'SDC adjustment reason'} · ${result.timingConditions.revision.reason}`, '',
    ] : []),
    zh?'| 指标 | 验收数据 |':'| Metric | Accepted evidence |','|---|---:|',
    `| ${zh?'实例面积':'Instance area'} (µm²) | ${format(m.areaUm2)} |`,
    `| ${zh?'实例数':'Instance count'} | ${format(m.cells)} |`,
    `| ${zh?'布线长度':'Routed wirelength'} (µm) | ${format(m.wirelengthUm)} |`,
    `| ${zh?'最差 Setup':'Worst setup'} (ns) | ${format(m.setupNs)} ${m.setupCorner??''} |`,
    `| ${zh?'最差 Hold':'Worst hold'} (ns) | ${format(m.holdNs)} ${m.holdCorner??''} |`,
    `| ${zh?'最大功耗':'Maximum power'} (mW) | ${p.available?format(p.totalW*1000):'—'} |`,'',
    p.available?`${p.corner} · ${p.method} · ${p.activity}`: `${zh?'功耗证据不可用':'Power evidence unavailable'} · ${p.reasons.join(', ')}`,
    '',
    zh?'## 交付证据':'## Delivery evidence',
    '',
    zh?'缺失计数和耗时用 — 表示。':'Missing counts and durations are shown as —.',
    ...Object.entries(result.checks ?? {}).map(([name,value])=>`- ${name} · ${format(value)}`),
    ...Object.entries(result.stageSeconds ?? {}).map(([name,value])=>`- ${name} · ${format(value)} s`),
    ...Object.entries(result.rtlHashes ?? {}).map(([name,hash])=>`- \`${name}\` · SHA256 \`${hash}\``),
    '',
    ...(result.verificationPolicy==='physical-signoff'
      ? [zh?'物理验收通过':'Physical acceptance passed',
         result.verificationScope?.functional_status==='benchmark-assumed'
           ? (zh?'功能按基准来源采信，未验证。':'Functionality assumed from benchmark provenance. Functional verification was not performed.')
           : (zh?'功能未验证。':'Functional verification was not performed.'),
        ]
      : [`${zh?'验收测试来源':'Acceptance oracle'} · ${result.verificationScope?.oracle_source ?? '—'}`]),
    ...(result.verificationScope?.benchmark ? [
      result.verificationScope.benchmark.kind==='local-snapshot'
        ? (zh?'本地原始输入快照 · SHA256':'Original local input snapshot · SHA256')+' '+result.verificationScope.benchmark.sha256
        : (zh?'用户确认的上游来源':'User-attested upstream source')+' · '+result.verificationScope.benchmark.source+
          ' · '+(result.verificationScope.benchmark.commit??result.verificationScope.benchmark.revision),
    ] : []),
    ...(result.designBoundary ? [
      `${zh?'基准边界':'Benchmark boundary'} · ${result.designBoundary.kind} · ${result.designBoundary.signal_pins??'—'} ${zh?'个信号引脚':'signal pins'}`,
      ...(result.designBoundary.pins_by_role ? [
        `${zh?'计算 / 调试 / 集成引脚':'Compute / debug / integration pins'} · ${['compute','debug','integration'].map(role=>result.designBoundary.pins_by_role[role]).join(' / ')}`
      ] : []),
    ] : []),
    ...(result.verificationScope?.limitations ?? []).map(item=>`- ${item}`),'',
    ...evaluationLines(result.evaluation,zh,format),
    ...(result.taskCost ? [
      zh?'## 任务版本成本':'## Task version cost',
      '',
      `${zh?'墙钟秒数':'Wall seconds'} ${format(result.taskCost.totals.wallSeconds)} · ${zh?'分配核时':'Allocated core-hours'} ${format(result.taskCost.totals.edaCoreHours)} · ${zh?'估算美元费用':'Estimated USD'} ${format(result.taskCost.totals.costUsd)}`,
      `${zh?'模型 Token（未缓存输入 / 缓存读 / 缓存写 / 输出）':'Model tokens (uncached input / cache read / cache write / output)'} · ${['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens'].map(key=>result.taskCost.totals[key]).join(' / ')}`,
      '',
    ] : []),
    `${zh?'验收标识':'Acceptance ID'} · \`${result.acceptanceId ?? '—'}\``,
    `Metrics SHA256 · \`${result.metricsSha256}\``,'',
    ...Object.entries(result.artifacts).filter(([,item])=>item?.path&&item?.sha256).map(([kind,item])=>`- ${kind} · \`${item.path}\` · SHA256 \`${item.sha256}\``),''].join('\n');
}

// Normalize independent verifier evidence before comparing objectives. Stage estimates
// cannot stand in for an absent acceptance metric or a missing power measurement.
function comparisonSnapshot(work) {
  const manifest = read(path.join(work,'../manifest.json'));
  const profile = manifest?.flowProfile;
  if (!profile?.adapters) {
    const result = snapshot(work);
    return {...result, area:result.metrics.design__instance__area,
      setup:worstTiming(result.metrics,'setup'), hold:worstTiming(result.metrics,'hold')};
  }
  const result = scriptDelivery(work,profile);
  const config = read(path.join(work,'input/config.json')) ?? {};
  const task = read(path.join(work,'input/task-requirements.json'));
  const lock = read(path.join(work,'input-lock.json')) ?? {};
  const fixed = {...config};
  delete fixed.adapterParameters;
  const inputs = {...lock};
  delete inputs['config.json'];
  return {
    config, verdict:read(path.join(work,'verdict.json')), accepted:result.accepted,
    objective:task?.requirements?.definition?.optimization, timingConditions:task?.timingConditions,
    controller:manifest.controller, metrics:{}, area:result.metrics?.areaUm2, power:result.power?.record,
    setup:result.metrics?.setupNs, hold:result.metrics?.holdNs, receipt:result.metricsSha256,
    basis:{flow:profile, requirementHash:task?.requirementHash, top:config.DESIGN_NAME,
      clock:config.CLOCK_PORT, period:config.CLOCK_PERIOD, fixed, inputs,
      timingCorners:profile.technology.corners, toolIdentity:manifest.tool_identity},
  };
}

export function compareImplementationEvidence(baselineWork, candidateWork) {
  const a = comparisonSnapshot(baselineWork), b = comparisonSnapshot(candidateWork);
  const reasons = [];
  if ((a.verdict?.verification_policy ?? null)!==(b.verdict?.verification_policy ?? null)) reasons.push('acceptance-policy-mismatch');
  if (a.verdict?.verification_policy==='physical-signoff' && b.verdict?.verification_policy==='physical-signoff') {
    const rtl = work => read(path.join(work,'input/task-requirements.json'))?.rtlHashes;
    const left=rtl(baselineWork), right=rtl(candidateWork);
    if (!left || !right || !Object.keys(left).length || !equal(left,right)) reasons.push('rtl-identity-mismatch');
  }
  if (!a.accepted || !b.accepted) reasons.push('independent-acceptance-or-metrics-hash-missing');
  for (const k of Object.keys(a.basis))
    if (a.basis[k] == null || b.basis[k] == null || !equal(a.basis[k], b.basis[k]) || (k === 'sdc' && a.basis[k].some(v => !v)) || (['timingCorners','holdCorners'].includes(k) && !a.basis[k].length)) reasons.push('analysis-basis-' + k);
  if(!equal(a.controller,b.controller))reasons.push('analysis-basis-controller');
  if(!equal(a.timingConditions,b.timingConditions))reasons.push('analysis-basis-timing-conditions');
  const matched = !reasons.length;
  const powerReasons = [...powerEvidence(baselineWork, a.power), ...powerEvidence(candidateWork, b.power)];
  powerReasons.push(...powerMismatch(a.power,b.power));
  if (a.power?.period_ns !== a.config.CLOCK_PERIOD || b.power?.period_ns !== b.config.CLOCK_PERIOD) powerReasons.push('power-period-mismatch');
  const powerComparable = matched && !powerReasons.length;
  const changes = matched ? {areaPct: percent(a.area, b.area),
    setupNs:delta(a.setup,b.setup),
    holdNs:delta(a.hold,b.hold),
    powerPct: powerComparable ? percent(a.power.total_w, b.power.total_w) : null} : {};
  const decision = objectiveDecision(a.objective, changes, {setup:b.setup,hold:b.hold},a.config.CLOCK_PERIOD);
  const improvement = matched && decision.improvement;
  return {basis: matched ? 'matched' : 'insufficient', reasons, powerComparable, powerReasons: [...new Set(powerReasons)],
    delta: changes, improvement, objectiveDecision: decision, recommendation: improvement ? 'candidate' : 'retain-baseline',
    facts: [a,b].map(x=>({areaUm2:x.area??null,setupNs:x.setup,
      holdNs:x.hold,powerW:powerComparable?x.power.total_w:null,
      powerCorner:powerComparable?x.power.corner:null,powerMethod:powerComparable?x.power.method:null,
      powerActivity:powerComparable?x.power.activity_assumption:null,metricsSha256:x.receipt??x.verdict?.metrics_sha256??null,
      verdict:x.verdict?.result_status??null,acceptanceId:x.verdict?.acceptance_id??null})),
    powerStatistic: 'maximum-total-over-the-same-corner-set',
    perCorner: powerComparable ? a.power.corners.map(x => {const y = b.power.corners.find(c => c.corner === x.corner); return {corner:x.corner, totalPct:percent(x.total_w,y.total_w), internalDeltaW:delta(x.internal_w,y.internal_w), switchingDeltaW:delta(x.switching_w,y.switching_w), leakageDeltaW:delta(x.leakage_w,y.leakage_w)};}) : [],
    overhead: physicalOverhead(a.metrics, b.metrics),
    verificationScope: b.verdict?.verification_scope || {formalEquivalence:false, sdfSignoff:false, coverage:'frozen regression only'},
    physicalContract: b.verdict?.physical_contract || {status:'unspecified'},
    candidateIdentity: read(path.join(candidateWork,'implementation-identity.json')) || {config_sha256:digest(path.join(candidateWork,'input/config.json'))},
    acceptanceIds: [a.verdict?.acceptance_id, b.verdict?.acceptance_id]};
}

export function renderComparisonReport(comparison, runIds, locale='zh') {
  const zh=locale==='zh', [a,b]=comparison.facts, d=comparison.delta;
  const fmt=(v,n=6)=>finite(v)?Number(v.toFixed(n)).toString():'—';
  const pct=v=>finite(v)?fmt(v)+'%':'—';
  const scale=v=>finite(v)?v*1000:null;
  const rows=[['Area (µm²)',a.areaUm2,b.areaUm2,pct(d.areaPct)],['Setup (ns)',a.setupNs,b.setupNs,fmt(d.setupNs)],
    ['Hold (ns)',a.holdNs,b.holdNs,fmt(d.holdNs)],['Power (mW)',scale(a.powerW),scale(b.powerW),pct(d.powerPct)]];
  return [zh?'# PPA 验收对比':'# Accepted PPA comparison', '',
    zh?'由冻结的验收数据生成。':'Generated from frozen acceptance evidence.', '',
    `${zh?'基线':'Baseline'}: \`${runIds[0]}\` (${a.verdict})`,
    `${zh?'候选':'Candidate'}: \`${runIds[1]}\` (${b.verdict})`, '',
    zh?'| 指标 | 基线 | 候选 | 差值 |':'| Metric | Baseline | Candidate | Change |', '|---|---:|---:|---:|',
    ...rows.map(([key,x,y,z])=>`| ${key} | ${fmt(x)} | ${fmt(y)} | ${z} |`),'',
    `${zh?'对比口径':'Comparison basis'}: ${comparison.basis}; ${zh?'决策':'Decision'}: ${comparison.recommendation}.`,
    `${zh?'优化目标':'Objective'}: \`${JSON.stringify(comparison.objectiveDecision.objective)}\`.`,
    `${zh?'功耗统计':'Power statistic'}: ${comparison.powerStatistic}; ${a.powerCorner??'—'} / ${b.powerCorner??'—'}.`,
    `${zh?'功耗方法与活动率':'Power method and activity'}: ${a.powerMethod??'—'}; ${a.powerActivity??'—'}.`,
    `${zh?'参考测试':'Oracle'}: ${comparison.verificationScope.oracle_source??'—'}; ${zh?'实测覆盖':'Measured bins'}: ${comparison.verificationScope.effective_coverage?.covered?.join(', ')||'—'}.`,
    '',...evaluationLines(comparison.evaluation,zh,fmt),
    ...comparison.acceptanceIds.map((id,i)=>`- ${runIds[i]}: acceptance \`${id??'—'}\`, metrics SHA256 \`${comparison.facts[i].metricsSha256??'—'}\`.`),''].join('\n');
}
