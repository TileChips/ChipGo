import {orfsReports} from './orfs-reports.mjs';
import {adapterStepDirs} from './adapter-projection.mjs';
import {recordedOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import fs from 'node:fs';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {readMetricsJson} from './state.mjs';

const stages = {
  synthesis: ['01-synthesis', '1_synth.json'],
  floorplan: ['02-floorplan-pdn', '2_4_floorplan_pdn.json', '2_1_floorplan.json'],
  placement: ['03-placement', '3_5_place_dp.json', '3_4_place_resized.json'],
  cts: ['04-clock-tree', '4_1_cts.json'],
  route: ['05-routing', '5_2_route.json', '5_1_grt.json'],
  extracted_sta: ['06-extraction-sta-gds', '6_report.json'],
  signoff: ['07-delivery-acceptance'],
};

const physical = {
  area: ['design__instance__area__stdcell', 'um2'],
  cells: ['design__instance__count__stdcell', 'count'],
  utilization: ['design__instance__utilization__stdcell', 'ratio'],
};
const timing = {
  setup_wns: ['timing__setup__ws', 'ns'], setup_tns: ['timing__setup__tns', 'ns'],
  hold_wns: ['timing__hold__ws', 'ns'], hold_tns: ['timing__hold__tns', 'ns'],
  setup_endpoints: ['timing__setup__violating__endpoints', 'count'],
  hold_endpoints: ['timing__hold__violating__endpoints', 'count'],
  fmax: ['timing__fmax', 'Hz'],
};
const metricsByStage = {
  synthesis: physical, floorplan: {...physical, ...timing}, placement: {...physical, ...timing},
  cts: {...physical, ...timing, clock_skew_setup: ['clock__skew__setup', 'ns'], clock_skew_hold: ['clock__skew__hold', 'ns']},
  route: {...physical, ...timing, wirelength: ['route__wirelength', 'um'], routing_drc_errors: ['route__drc_errors', 'count'],
    antenna_violating_nets: ['antenna__violating__nets', 'count'], antenna_violating_pins: ['antenna__violating__pins', 'count']},
  extracted_sta: {...physical, ...timing}, signoff: {...physical, ...timing, total_power: ['power__total', 'W']},
};

const validAttempt = attempt => /^attempt-\d{2,8}$/.test(attempt);
const measured = value => Number.isFinite(value) || typeof value === 'boolean';
const fileAt = (root, relative) => {
  if (typeof relative !== 'string' || !relative || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relative)) return null;
  try {
    const file = confined(root, relative);
    return fs.statSync(file).isFile() ? file : null;
  } catch { return null; }
};
const normalize = value => value.replaceAll('\\', '/');
function read(root, relative, native = false) {
  const file = fileAt(root, relative);
  try {
    if (!file || fs.statSync(file).size > 2 * 1024 * 1024) return null;
    return native ? readMetricsJson(file, null) : JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

function nativeMetric(report, field, clock) {
  if (!report) return null;
  const entries = Object.entries(report).filter(([, value]) => Number.isFinite(value));
  const matches = suffix => entries.filter(([key]) => key === suffix || key.endsWith(`__${suffix}`));
  const byClock = field === 'timing__fmax' && clock ? matches(`${field}__clock:${clock}`)[0] : null;
  const aggregate = byClock || matches(field)[0];
  if (aggregate) return {field: aggregate[0], value: aggregate[1], corner: null};
  const corners = entries.filter(([key]) => {
    const suffix = key.split('__corner:')[0];
    return suffix !== key && (suffix === field || suffix.endsWith(`__${field}`));
  });
  if (corners.length !== 1) return null;
  return {field: corners[0][0], value: corners[0][1], corner: corners[0][0].split('__corner:')[1]};
}

const fieldAliases = {
  timing__setup__violating__endpoints: 'timing__drv__setup_violation_count',
  timing__hold__violating__endpoints: 'timing__drv__hold_violation_count',
  clock__skew__setup: 'clock__skew__worst_setup',
  clock__skew__hold: 'clock__skew__worst_hold',
};

export function optimizationResults(root, attempt, config = null, verdict = null, power = null, adapterStages = null) {
  if (!validAttempt(attempt)) return null;
  const changePath = `${attempt}/attempt-change.json`;
  const change = read(root, changePath) ?? (read(root, 'repair-attempts.json') ?? [])?.find?.(row => row.attempt === Number(attempt.slice(8)));
  const reusePath = `${attempt}/checkpoint-reuse.json`;
  const reuse = read(root, reusePath);
  const result = adapterStages ?? orfsStageResults(root, attempt, config, verdict, power);
  const changeSource = fileAt(root, changePath) ? changePath : 'repair-attempts.json';
  const reportRefs = Array.isArray(change?.evidence_refs) ? change.evidence_refs.filter(row => fileAt(root, row?.path)).slice(0, 20).map(row => normalize(row.path)) : [];
  return {
    stages: result,
    change: change ? {reason: typeof change.reason === 'string' ? change.reason.slice(0, 2400) : null,
      params: change.diff ?? change.changes ?? {}, source: changeSource, evidence: reportRefs} : null,
    reuse: reuse ? {stage: reuse.stage, completed: reuse.completed, sourceRun: reuse.source_run ?? null,
      sourceAttempt: reuse.source_attempt ?? reuse.baseline_attempt ?? null, source: reusePath} : null,
  };
}

function orfsStageResults(root, attempt, config, verdict, power) {
  const design = /^[a-zA-Z0-9_.-]+$/.test(config?.DESIGN_NAME ?? '') ? config.DESIGN_NAME : null;
  const result = {};
  const platform=recordedOrfsPdk(config?.PDK);
  const binding=orfsReports(read(root,'manifest.json')?.flowProfile);
  for (const [stage, [folder, ...logs]] of Object.entries(stages)) {
    const stageRoot = `${attempt}/stages/${folder}`;
    const snapshotPath = `${stageRoot}/metrics.json`;
    const snapshot = read(root, snapshotPath);
    const values = {};
    const vectorPower = Boolean(fileAt(root,attempt+'/input/power-policy.json')) || power?.measurement_type==='gate_vcd';
    if (snapshot?.stage === stage && Array.isArray(snapshot.metrics)) {
      for (const metric of snapshot.metrics) {
        if (metric?.status !== 'measured' || !measured(metric.value) || typeof metric.key !== 'string' || !Object.hasOwn({...metricsByStage[stage], elapsed: 1, klayout_drc_violations: 1, klayout_lvs_match: 1}, metric.key)) continue;
        if (vectorPower && metric.key==='total_power') continue;
        const original = typeof metric.source?.path === 'string' ? `${metric.key === 'elapsed' ? stageRoot : attempt}/${normalize(metric.source.path)}` : null;
        const source = original && typeof metric.source.field === 'string' && fileAt(root, original)
          ? {path: original, field: metric.source.field.slice(0,240)}
          : {path: snapshotPath, field: `metrics[${snapshot.metrics.indexOf(metric)}].value`};
        values[metric.key] = {value: metric.value, unit: metric.unit, corner: metric.corner ?? null, source};
      }
    }
    const candidates = design && platform ? logs.map(log => `${attempt}/implementation/logs/${platform}/${design}/base/${binding.file(log)}`) : [];
    if (stage === 'signoff') candidates.push(`${attempt}/input/runs/flow/final/metrics.json`);
    for (const reportPath of candidates) {
      const raw = read(root, reportPath, true);
      const report = stage==='signoff' ? raw : binding.decode(raw);
      if (!report) continue;
      for (const [key, [field, unit]] of Object.entries(metricsByStage[stage])) {
        if (values[key] || vectorPower && key==='total_power') continue;
        const entry = nativeMetric(report, field, config?.CLOCK_PORT) ?? (fieldAliases[field] && nativeMetric(report,fieldAliases[field],config?.CLOCK_PORT));
        if (!entry) continue;
        values[key] = {value: entry.value, unit, corner: entry.corner, source: {path: reportPath, field: stage==='signoff' ? entry.field : binding.native(entry.field)}};
      }
    }
    if (stage === 'signoff') {
      for (const [key, value, unit, source] of [
        ['total_power', power?.status === 'estimated' ? power.total_w : null, 'W', {path: `${attempt}/power-estimate.json`, field: 'total_w'}],
        ['klayout_drc_violations', verdict?.layout_verification?.violations, 'count', {path: `${attempt}/verdict.json`, field: 'layout_verification.violations'}],
        ['klayout_lvs_match', verdict?.lvs_verification?.passed, 'boolean', {path: `${attempt}/verdict.json`, field: 'lvs_verification.passed'}],
      ]) {
        if (!values[key] && measured(value)) values[key] = {value, unit, corner: key === 'total_power' ? power.corner ?? null : null, source};
      }
    }
    if (Object.keys(values).length || snapshot?.status) result[stage] = {status: snapshot?.status ?? null, metrics: values};
  }
  return result;
}

export function optimizationStageFiles(root, attempt, stage) {
  if (!validAttempt(attempt) || !Object.hasOwn(stages, stage)) throw Error('Invalid optimization stage');
  const profile=read(root,'manifest.json')?.flowProfile;
  if (profile?.adapters) {
    const receipt=`${attempt}/${stage}-execution.json`;
    const entries=[['execution',receipt],['review',`${attempt}/harness-review-${stage}.json`]];
    if (stage==='signoff') entries.push(['review',`${attempt}/verdict.json`]);
    const metrics=read(root,receipt)?.metrics;
    for (const step of adapterStepDirs(profile,stage)) {
      for (const file of ['tool.log','postprocess.log','result.json'])
        entries.push([file==='result.json'?'report':'log',`${attempt}/${step}/${file}`]);
      for (const row of Array.isArray(metrics)?metrics:[]) {
        if (typeof row?.report==='string' && row.report.startsWith(step+'/') &&
            !row.report.includes('\\') && !row.report.split('/').includes('..'))
          entries.push(['report',attempt+'/'+row.report]);
      }
    }
    const files=new Map(entries.filter(([,file])=>fileAt(root,file)).map(([kind,path])=>[path,{kind,path}]));
    return [...files.values()].slice(0,80);
  }
  const [folder] = stages[stage];
  const prefix = `${attempt}/stages/${folder}`;
  const commandStage = stage === 'cts' ? 'route' : stage;
  const index = read(root, `${prefix}/manifest.json`);
  const entries = [
    ['summary', `${prefix}/metrics.json`], ['execution', `${prefix}/execution.json`],
    ['log', `${attempt}/${commandStage}.log`], ['command', `${attempt}/${commandStage}-commands.jsonl`],
    ['review', `${attempt}/harness-review-${stage}.json`],
    ...(index?.status === 'failed' ? [['review', `${attempt}/harness-review-failure.json`]] : []),
    ...(stage === 'cts' ? [['review', `${attempt}/harness-review-route.json`]] : []),
    ...(stage === 'signoff' ? [['review', `${attempt}/verdict.json`]] : []),
  ];
  for (const relative of Object.keys(index?.files ?? {}).sort()) {
    if (relative.startsWith('scripts/') || /^outputs\/(?:reports|logs)\//.test(relative)) {
      if (!relative.endsWith('.ref.json')) entries.push([relative.startsWith('scripts/') ? 'script' : 'report', `${prefix}/${relative}`]);
      else if (typeof index.files[relative]?.source === 'string') entries.push(['report',`${attempt}/${normalize(index.files[relative].source)}`]);
    }
  }
  const files = new Map(entries.filter(([, relative]) => fileAt(root, relative)).map(([kind, relative]) => [relative, {kind, path:relative}]));
  return [...files.values()].slice(0,80);
}

export function optimizationStageDirectories(root, attempt, stage) {
  if (!validAttempt(attempt) || !Object.hasOwn(stages, stage)) return [];
  const prefix=`${attempt}/stages/${stages[stage][0]}`;
  return [['scripts',`${prefix}/scripts`],['reports',`${prefix}/outputs/reports`]].flatMap(([kind,relative]) => {
    try {
      const directory = confined(root,relative);
      return fs.statSync(directory).isDirectory() && fs.readdirSync(directory).length ? [{kind,path:relative}] : [];
    } catch {return [];}
  });
}

export function optimizationCommands(root, relative) {
  const file = fileAt(root,relative);
  if (!file) return [];
  try {
    if (fs.statSync(file).size > 512 * 1024) return [];
    return fs.readFileSync(file,'utf8').split(/\r?\n/).flatMap(line => {
      try {
        const {argv,cwd} = JSON.parse(line);
        return Array.isArray(argv) && argv.length > 0 && argv.length <= 200 && argv.every(arg => typeof arg === 'string' && arg.length <= 3000)
          ? [{argv,cwd:typeof cwd === 'string' ? cwd : null}] : [];
      } catch {return [];}
    }).slice(0,30);
  } catch {return [];}
}

// Kept for callers of the original Desktop adapter.
export {optimizationResults as optimizationEvidence};
