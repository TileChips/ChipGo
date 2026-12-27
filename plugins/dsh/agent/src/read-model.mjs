import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
import {sessionIdentity} from '../../shared/session-id.cjs';
import {orfsReports} from './orfs-reports.mjs';
// Versioned client read-model projection for the EDA client plugin.
//
// The official Web client can read workspace files, but parsing run evidence on
// every render is hostile to the UI. This module writes ONE bounded, atomically
// replaced JSON projection at
//   <workspace>/desktop/eda/.runtime/dsh-client-state.json
// that the client panel may read for cheap structured task/run state.
//
// It is a PROJECTION only:
//   * `projection: true` and `authoritative: false` state that plainly;
//   * acceptance/verdict values are copied from on-disk evidence (summary.json /
//     verdict.json / durable state.json), never computed here;
//   * classic run evidence is read, never rewritten.
import {isOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import {isBuiltinOrfs} from '../../../../engine/runner/api/execution.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createWorkbenchProjection} from './workbench-projection.cjs';
import {atomicJsonWrite, readJson, readMetricsJson, dshRuntimeRoot, PLUGIN_VERSION} from './state.mjs';
import {pidAlive, HEARTBEAT_STALE_MS} from './runs.mjs';
import {acceptanceSummary, authoritativePassed, executionError, isIdleNotice, IDLE_NOTE} from '../../shared/result-state.mjs';
import {externalBindings, externalProjectRow} from './external.mjs';
import {adapterMeasurements, adapterStepDirs, applyStageMetrics} from './adapter-projection.mjs';
import {engineeringEvidence} from './engineering-evidence.mjs';
import {optimizationEvidence} from './optimization-evidence.mjs';
import {projectExecutionTimeline} from './execution-timeline.mjs';
import {readRoutingConvergence} from './routing-convergence.mjs';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {verifiedLefArtifact} from '../../../../engine/runner/api/evidence.mjs';
import {PHYSICAL_CHECK_RECEIPT, PHYSICAL_CHECK_LOGS} from '../../shared/verification-log.mjs';

export const CLIENT_STATE_SCHEMA = 1;
export const CLIENT_STATE_RELATIVE = `${EDA_RUNTIME_RELATIVE}/dsh-client-state.json`;
export const MAX_RUNS = 100;
const STAGES = ['functional', 'synthesis', 'route', 'signoff'];
import flowDefinition from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};
const PHYSICAL_STAGES = ['synthesis','floorplan','placement','route','extracted_sta','signoff'];
const PROGRESS_STAGES = [...new Set([...STAGES, ...flowDefinition.stages, 'verify'])];
// Files emitted by the pinned ORFS targets. The coordinator's final stage
// receipt is a separate checkpoint following the tool outputs.
const ORFS_STAGE_OUTPUTS = {
  synthesis: ['1_1_yosys_canonicalize.rtlil', '1_2_yosys.v', '1_synth.odb'],
  floorplan: ['2_1_floorplan.odb', '2_2_floorplan_macro.odb', '2_3_floorplan_tapcell.odb', '2_4_floorplan_pdn.odb'],
  placement: ['3_1_place_gp_skip_io.odb', '3_2_place_iop.odb', '3_3_place_gp.odb', '3_4_place_resized.odb', '3_5_place_dp.odb'],
  cts: ['4_1_cts.odb', '4_cts.odb'],
  route: ['5_1_grt.odb', '5_2_route.odb', '5_3_fillcell.odb'],
  extracted_sta: ['6_1_fill.odb', '6_final.spef', '6_final.gds'],
};
const PHYSICAL_CHECKS = ['sta','openroad_drc','antenna','electrical','stream','drc','lvs_reference','lvs_compare','lvs_report'];
const EVALUATED_CHECKS = new Set(['completed','passed','violations','mismatch','unverified']);
const STAGE_DIRECTORIES = {
  synthesis:'01-synthesis', floorplan:'02-floorplan-pdn', placement:'03-placement',
  cts:'04-clock-tree', route:'05-routing', extracted_sta:'06-extraction-sta-gds',
  verify:'07-delivery-acceptance',
};

function stageDirectories(engineDir, attempt, project, runId, tag) {
  if (!/^attempt-\d+$/.test(attempt || '') || !/^[A-Za-z0-9_-]{1,60}$/.test(tag)) return {};
  let projectStages = null;
  if (project && path.isAbsolute(project) && /^run-[A-Za-z0-9-]{1,80}$/.test(runId || '')) {
    for (const directory of ['.chipgo', '.chipmind']) {
      const root = path.join(project, directory, 'runs', runId);
      const record = readJson(path.join(root, 'run.json'), null);
      if (record?.run_id===runId && record.backend_run===tag) {
        projectStages=path.join(root,attempt);
        break;
      }
    }
  }
  const roots = [projectStages,path.join(engineDir,attempt,'stages')].filter(Boolean);
  const directories = {};
  for (const root of roots) {
    const anchor = root===projectStages ? project : engineDir;
    let expectedRoot;
    try {
      expectedRoot = path.join(fs.realpathSync(anchor),path.relative(anchor,root));
      if (path.relative(expectedRoot,fs.realpathSync(root))) continue;
    } catch { continue; }
    for (const [stage, name] of Object.entries(STAGE_DIRECTORIES)) {
      if (directories[stage]) continue;
      try {
        const folder = path.join(expectedRoot,name);
        if (fs.lstatSync(folder).isDirectory()) directories[stage]=folder;
      } catch { /* Older or incomplete runs may have no directory for this stage. */ }
    }
  }
  const steps=path.join(engineDir,attempt,'steps');
  for(const stage of flowDefinition.stages){
    const key=stage==='signoff'?'verify':stage, folder=path.join(steps,stage);
    try{
      if(!directories[key] && fs.realpathSync(folder)===folder && fs.statSync(folder).isDirectory())directories[key]=folder;
    }catch{ /* Stage has no script outputs yet. */ }
  }
  return directories;
}

function readStageProgress(dir, attempt, {activeStage, stageStartedAt, verification, combinedSignoff, scripted} = {}) {
  const progress = {};
  if (!attempt) return progress;
  const root = path.join(dir, attempt);
  for (const stage of PROGRESS_STAGES) {
    const file = path.join(root, `${stage}-progress.json`);
    if (stage === activeStage && Number.isFinite(stageStartedAt) && regularFileStat(file)?.mtimeMs < stageStartedAt) continue;
    const report = readEvidenceJson(file);
    if (!Number.isInteger(report?.total) || report.total < 1 || report.total > 256) continue;
    if (!Number.isInteger(report.completed) || report.completed < 0 || report.completed > report.total) continue;
    // The engine's phase result is a separate checkpoint after the tool steps.
    progress[stage] = {completed: report.completed, total: report.total + 1};
  }
  if (!activeStage) return progress;
  if (activeStage === 'verify' && (combinedSignoff || verification?.receipt)) {
    const file = verification?.receipt;
    const receipt = typeof file === 'string' && PHYSICAL_CHECK_RECEIPT.test(file)
      ? readEvidenceJson(path.join(root, file)) : null;
    const checks = scripted ? [] : PHYSICAL_CHECKS;
    const evaluated = checks.filter(key => EVALUATED_CHECKS.has(receipt?.checks?.[key]?.status)).length;
    const toolReceipts = scripted ? progress.signoff?.total ?? 1 : 1;
    const deliveryTotal = combinedSignoff ? toolReceipts : 0;
    const delivered = combinedSignoff && readEvidenceJson(path.join(root, 'signoff-execution.json'))?.passed === true
      ? deliveryTotal : 0;
    progress[combinedSignoff ? 'signoff' : 'verify'] = {completed: delivered + evaluated, total: deliveryTotal + checks.length + 1};
    return progress;
  }
  if (activeStage === 'signoff' && combinedSignoff && scripted && progress.signoff) {
    progress.signoff.total++;
  }
  if (progress[activeStage]) return progress;
  const outputs = ORFS_STAGE_OUTPUTS[activeStage];
  const orfs = outputs && !scripted && Number.isFinite(stageStartedAt) ? orfsLogs(root) : null;
  if (orfs) {
    const folder = path.join(root, 'implementation','results',orfs.config.PDK,orfs.config.DESIGN_NAME,'base');
    const remoteOutputs = readEvidenceJson(path.join(root,'ssh-stage-outputs.json'));
    const completed = outputs.filter(name => {
      if (Number.isFinite(remoteOutputs?.[name]) && remoteOutputs[name] >= stageStartedAt) return true;
      const stat = regularFileStat(path.join(folder, name));
      return stat?.size > 0 && stat.mtimeMs >= stageStartedAt;
    }).length;
    progress[activeStage] = {completed, total: outputs.length + 1};
  } else if (activeStage === 'signoff' && combinedSignoff && !scripted) {
    const delivery = readEvidenceJson(path.join(root, 'physical-evidence.json'));
    const {mtimeMs} = regularFileStat(path.join(root, 'physical-evidence.json')) ?? {};
    progress.signoff = {
      completed: delivery?.artifacts && mtimeMs >= stageStartedAt ? 1 : 0,
      total: PHYSICAL_CHECKS.length + 2,
    };
  }
  return progress;
}

function runningStageReceipt(dir, attempt, notBefore) {
  if (!attempt || !Number.isFinite(notBefore)) return null;
  return flowDefinition.stages.map(stage => {
    const receipt = readEvidenceJson(path.join(dir, attempt, stage + '-execution.json'));
    return receipt?.stage === stage && receipt.status === 'running' &&
      Number.isFinite(receipt.started_at_ms) && receipt.started_at_ms >= notBefore && receipt.started_at_ms <= Date.now()
      ? {stage, startedAt: receipt.started_at_ms} : null;
  }).filter(Boolean).sort((a,b) => b.startedAt - a.startedAt)[0] ?? null;
}

function logStartedAt(file, notBefore = null) {
  const startedAt = regularFileStat(file)?.birthtimeMs;
  return Number.isFinite(startedAt) && startedAt > 0 && startedAt <= Date.now()
    && (notBefore === null || startedAt >= notBefore) ? startedAt : null;
}

function readRoutingProgress(dir, attempt, stageStartedAt = null) {
  if (!attempt) return null;
  const root = path.join(dir, attempt);
  const report = readEvidenceJson(path.join(root, 'routing-progress.json'));
  if (!report || (stageStartedAt !== null && report.checked_at * 1000 < stageStartedAt)) return null;
  // ORFS creates this log when it enters detailed routing, before any
  // iteration completes. Keep the creation time separate from iteration time.
  const source = report.source;
  if (typeof source !== 'string' || !/^input\/runs\/flow\/\d+-openroad-detailedrouting\/[\w.-]+\.log$/.test(source)) return report;
  return {...report, started_at_ms: logStartedAt(path.join(root, source), stageStartedAt)};
}

function readVerificationProgress(dir, attempt, stageStartedAt = null) {
  if (!attempt) return null;
  const file = path.join(dir, attempt, 'verification-progress.json');
  const stat = regularFileStat(file);
  if (!stat || stat.size > MAX_EVIDENCE_JSON_BYTES || (stageStartedAt !== null && stat.mtimeMs < stageStartedAt)) return null;
  const report = readJson(file, null);
  return report ? {...report, sampled_at_ms: stat.mtimeMs} : null;
}

function completedPipelineStages(engineState, attempt, dir) {
  if (!attempt || engineState?.attempt !== Number(attempt.slice(8))) return [];
  if (engineState.verificationPolicy==='physical-signoff') {
    if(engineState.flowSchema===flowDefinition.schema){
      const root=path.join(dir,attempt);
      return flowDefinition.stages.filter(stage=>{
        if(readEvidenceJson(path.join(root,stage+'-execution.json'))?.passed!==true)return false;
        if(stage!=='signoff')return true;
        const verdict=readEvidenceJson(path.join(root,'verdict.json'));
        return verdict?.passed===true || verdict?.result_status==='TEST_ONLY';
      });
    }
    const completed = PHYSICAL_STAGES.slice(0,engineState.physical_stage_index ?? 0);
    if (completed.includes('route')) completed.splice(completed.indexOf('route'), 0, 'cts');
    else if (completed.includes('placement')) {
      const root = path.join(dir, attempt);
      const source = orfsLogs(root);
      if (source) {
        const results = path.join(root,'implementation','results',source.config.PDK,source.config.DESIGN_NAME,'base');
        if (['4_cts.odb','4_cts.sdc'].every(name => regularFileStat(path.join(results,name))?.size > 0)) completed.push('cts');
      }
    }
    return completed;
  }
  const completed = engineState.functional_pass === true ? ['functional'] : [];
  if (Number.isInteger(engineState.stage_index) && engineState.stage_index > 0) {
    completed.push(...STAGES.slice(1, engineState.stage_index + 1));
  }
  return completed;
}

// Execution failure is independent of the supervisor's idle/closed lifecycle.
export function executionProjection(engineState, dir, attempt) {
  if (!engineState?.failed) return {};
  const stage = engineState.verificationPolicy==='physical-signoff' ? engineState.phase : ['synthesis', 'route', 'signoff'][engineState.stage_index];
  const record = stage && attempt ? readJson(path.join(dir, attempt, `${stage}-execution.json`), {}) : {};
  if(record.failure_category==='routing_stagnation')return {state:'failed',currentStage:stage,lastError:'routing_stagnation',recovery:record};
  const timeout = record.termination_reason === 'timeout' || record.returncode === 124;
  return {state: timeout ? 'timed-out' : 'failed', currentStage: stage || 'functional',
    lastError: timeout ? `${stage} timed out. Review failure evidence before increasing eda_begin(timeout, recovery_reason) and recovering without restarting the app.` : `${stage || 'functional'} failed. Inspect the reports.`};
}
// A run whose status file says "running" but has not been touched for longer
// than this is almost certainly an abandoned classic run; the projection marks
// it stale instead of presenting live work.
const STALE_AFTER_MS = 10 * 60 * 1000;

// Bounded evidence-projection caps (v2 additive fields). Every field below is
// derived from existing on-disk evidence and capped so one projection rebuild
// stays cheap even for a workspace with a long run history.
export const MAX_ATTEMPT_ROWS = 8;
export const MAX_ACTIONS = 20;
export const MAX_ACTION_TEXT = 400;
export const MAX_REPORT_FILES = 48;
export const MAX_LOG_TAIL_ROWS = 3;
export const MAX_LOG_TAIL_LINES = 60;
export const MAX_LOG_TAIL_CHARS = 12000;
const LOG_TAIL_READ_BYTES = 96 * 1024;
const MAX_EVIDENCE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_REPORT_LOG_BYTES = 2 * 1024 * 1024;
const STAGE_LOG_NAMES = ['signoff','extracted_sta','route','placement','floorplan','synthesis','functional','verifier'];
const ATTEMPT_EXECUTION_STAGES = ['synthesis','floorplan','placement','route','extracted_sta','signoff','power','verify'];
const REPORT_EXTENSIONS = new Set(['.rpt', '.log', '.json', '.jsonl', '.txt', '.csv', '.lyrdb', '.lvsdb']);
// Kinds are matched against the evidence-relative path, first rule wins.
const REPORT_KIND_RULES = [
  ['route_drc', /route.?drc/i],
  ['drc', /drc/i],
  ['lvs', /lvs/i],
  ['antenna', /antenna/i],
  ['xor', /xor/i],
  ['timing', /timing|(?:^|[\\/_-])sta/i],
  ['power', /power/i],
  ['metrics', /metrics/i],
  ['verdict', /verdict/i],
  ['review', /review/i],
  ['summary', /summary/i],
  ['report', /report/i],
  ['manifest', /manifest/i],
];
// Step directories whose reports the workbench links from the violation list.
const REPORT_STEP_RE = /(drc|lvs|antenna|xor|sta|timing|report)/i;
// Higher-priority report steps keep their files when the cap is reached.
const REPORT_STEP_PRIORITY = [/drc/i, /lvs/i, /antenna/i, /xor/i, /(?:sta|timing)/i, /report|manufactur/i];

/** True for a file worth surfacing as a run report (skip bulk state/config noise). */
function isReportFile(relPath, name) {
  if (!REPORT_EXTENSIONS.has(path.extname(name).toLowerCase())) return false;
  if (/^(?:state_(?:in|out)|config)\.json$/i.test(name)) return false;
  if (/process_stats\.json$/i.test(name)) return false;
  // ORFS runtime/plugin breadcrumbs carry no design evidence.
  if (/^(?:runtime|version)\.txt$/i.test(name)) return false;
  if (/^xml_drc_report_to_json\.log$/i.test(name)) return false;
  return true;
}
const ACTIVE_ROW_STATES = new Set(['running', 'starting', 'paused', 'pausing', 'cancelling']);
const PHYSICAL_KEYS = ['routeDrc', 'magicDrc', 'klayoutDrc', 'lvs', 'antenna', 'xor'];
const METRIC_KEYS = ['area', 'setup', 'hold', 'clockPeriod'];

const finiteNumber = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const recordedBoolean = value => typeof value === 'boolean' ? value : null;

function projectAcceptanceSummary(summary) {
  return summary ? {
    passed: summary.passed,
    resultStatus: summary.result_status || null,
    rtl2gdsComplete: recordedBoolean(summary.rtl2gds_complete),
    functionalPass: recordedBoolean(summary.functional_pass),
    physicalPass: recordedBoolean(summary.physical_pass),
    timingPass: recordedBoolean(summary.timing_pass),
    seconds: finiteNumber(summary.seconds),
    attempts: Number.isInteger(summary.attempts) ? summary.attempts : null,
    error: summary.error || null,
  } : null;
}

function projectAcceptanceMetrics(verdict, profile) {
  if (!verdict) return null;
  // Read only the independent verifier's checks. Flow KPIs can be from an earlier stage.
  if (profile?.adapters) {
    if (profile.testOnly || verdict.test_only || verdict.result_status==='TEST_ONLY') return null;
    const checks = {};
    for (const key of ['setup','hold','electrical','antenna','drc','lvs']) {
      const row=verdict.checks?.[key];
      const accepted=recordedBoolean(row?.accepted);
      if (accepted===null) continue;
      if (key==='setup'||key==='hold') {
        const corners=profile.technology?.corners ?? [];
        if (!corners.length || corners.some(c=>!Number.isFinite(row.slackNs?.[c]))) continue;
        const slack=Math.min(...corners.map(c=>row.slackNs[c]));
        checks[key]={passed:accepted && slack>=0,slack};
      } else if (Number.isSafeInteger(row.violations) && row.violations>=0) {
        checks[key]={passed:accepted && row.violations===0,count:row.violations};
      }
    }
    return {checks};
  }
  const checks = verdict.electrical_checks ?? verdict.physical_checks?.electrical?.checks;
  const drv = key => {
    const row = checks?.[key];
    if (!row) return null;
    const count = Number.isSafeInteger(row.count) && row.count >= 0 ? row.count : null;
    return {status:row.status, count};
  };
  const review = verdict.layout_verification?.well_review;
  const antenna = verdict.antenna_check ?? verdict.physical_checks?.antenna;
  return {
    setup: finiteNumber(verdict.metrics?.timing__setup__ws),
    hold: finiteNumber(verdict.metrics?.timing__hold__ws),
    routeDrc: finiteNumber(verdict.physical_metrics?.route__drc_errors ?? verdict.metrics?.route__drc_errors),
    antenna: antenna?.status ?? null,
    drv: {
      passed: recordedBoolean(verdict.electrical_pass),
      maxSlew: drv('max_slew'),
      maxCap: drv('max_cap'),
      maxFanout: drv('max_fanout'),
    },
    ...(review ? {wellReview:{status:review.status,native:finiteNumber(review.native_markers),
      unsplit:finiteNumber(review.unsplit_markers),width:finiteNumber(review.geometry?.width),
      separation:finiteNumber(review.geometry?.separation)}} : {}),
    layoutDrc: finiteNumber(verdict.layout_verification?.violations ?? verdict.physical_metrics?.klayout__drc_error__count),
    lvsPass: recordedBoolean(verdict.lvs_pass),
  };
}

function hasVerifierVerdict(verdict) {
  return typeof verdict?.passed === 'boolean' || typeof verdict?.result_status === 'string';
}

export function clientStateFile(workspace) {
  return path.join(workspace, CLIENT_STATE_RELATIVE);
}

function engineRunsRoot(workspace) {
  return path.join(workspace, `${EDA_RUNTIME_RELATIVE}/runs`);
}

function safeStat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

// Read only the pinned ORFS reports for this attempt. Detailed routing does
// not emit STA, so use the latest available timing report until extraction.
const ORFS_KPI_REPORTS = [
  ['6_report.json', 'finish'],
  ['5_2_route.json', 'detailedroute'],
  ['5_1_grt.json', 'globalroute'],
  ['4_1_cts.json', 'cts'],
  ['3_5_place_dp.json', 'detailedplace'],
  ['3_4_place_resized.json', 'placeopt'],
  ['3_3_place_gp.json', 'globalplace'],
  ['2_1_floorplan.json', 'floorplan'],
  ['1_synth.json', 'synth'],
];

function orfsLogs(attemptRoot) {
  const config = readEvidenceJson(path.join(attemptRoot, 'input', 'config.json'));
  if (!isOrfsPdk(config?.PDK) || typeof config.DESIGN_NAME !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.DESIGN_NAME)) return null;
  const binding=orfsReports(readEvidenceJson(path.join(attemptRoot,'..','manifest.json'))?.flowProfile);
  return {config, binding, logs:path.join(attemptRoot, 'implementation', 'logs', config.PDK, config.DESIGN_NAME, 'base')};
}

function readOrfsStageMetrics(attemptRoot) {
  const source = orfsLogs(attemptRoot);
  if (!source) return null;
  const {config, logs, binding} = source;
  const fields = ['design__instance__area', 'timing__setup__ws', 'timing__hold__ws'];
  const metrics = {};
  for (const [file, prefix] of ORFS_KPI_REPORTS) {
    const report = binding.decode(readEvidenceJson(path.join(logs, binding.file(file))));
    if (!report) continue;
    for (const key of fields) {
      if (metrics[key] !== undefined) continue;
      const value = finiteNumber(report[prefix + '__' + key + (key === fields[0] ? '__stdcell' : '')]);
      if (value !== null) metrics[key] = value;
    }
    if (Object.keys(metrics).length === fields.length) break;
  }
  if (!Object.keys(metrics).length) return null;
  return {...metrics, timing__clock_period: finiteNumber(config.CLOCK_PERIOD)};
}

function readOrfsMetricLog(file, fromEnd = false) {
  const stat = regularFileStat(file);
  if (!stat?.size) return '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, 256 * 1024));
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, fromEnd ? stat.size - buffer.length : 0);
      return buffer.toString('utf8', 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readOrfsOverviewMetrics(attemptRoot) {
  const source = orfsLogs(attemptRoot);
  if (!source) return null;
  const {config, logs, binding} = source;
  const final = binding.decode(readEvidenceJson(path.join(logs, binding.file('6_report.json'))));
  let standardCellCount = null;
  let coreAreaUm2 = null;
  let coreUtilization = null;
  let routedWirelengthUm = null;
  for (const [file, prefix] of ORFS_KPI_REPORTS) {
    const report = prefix === 'finish' ? final : binding.decode(readEvidenceJson(path.join(logs, binding.file(file))));
    if (!report) continue;
    const count = report[prefix + '__design__instance__count__stdcell'];
    if (Number.isSafeInteger(count) && count >= 0) standardCellCount ??= count;
    if (prefix !== 'synth') {
      const area = finiteNumber(report[prefix + '__design__core__area']);
      if (area > 0) coreAreaUm2 ??= area;
      coreUtilization ??= finiteNumber(report[prefix + '__design__instance__utilization__stdcell']);
    }
    if (prefix === 'detailedroute') {
      const length = finiteNumber(report.detailedroute__route__wirelength);
      if (length !== null && length >= 0) routedWirelengthUm = length;
    }
    if (prefix !== 'finish' && standardCellCount !== null && coreAreaUm2 !== null && coreUtilization !== null) break;
  }
  const compact = readEvidenceJson(path.join(attemptRoot,'workbench-evidence.json'));
  const hpwl = compact?.hpwlLine || readOrfsMetricLog(path.join(logs, '3_5_place_dp.log'), true);
  const hpwlUm = [...hpwl.matchAll(/^.*?\bHPWL after\s+([\d.]+)\s+u\s*$/gim)].at(-1)?.[1]
    ?? hpwl.match(/^\s*Final HPWL\s+([\d.]+)\s+u\b/im)?.[1];
  const globalRoute = compact?.routingTotal ? 'Final congestion report:\n'+compact.routingTotal : readOrfsMetricLog(path.join(logs, '5_1_grt.log'),true);
  const congestion = globalRoute.split('Final congestion report:').slice(1).at(-1)
    ?.match(/^Total\s+\d+\s+\d+\s+([\d.]+)%\s+\d+\s*\/\s*\d+\s*\/\s*(\d+)\s*$/m);
  return {
    standardCellCount,
    coreAreaUm2,
    coreUtilization,
    hpwlUm: finiteNumber(Number(hpwlUm)),
    routingUsagePct: finiteNumber(Number(congestion?.[1])),
    routingOverflow: finiteNumber(Number(congestion?.[2])),
    routedWirelengthUm,
    fmaxHz: finiteNumber(final?.[`finish__timing__fmax__clock:${config.CLOCK_PORT}`] ?? final?.finish__timing__fmax),
  };
}

function readMetricsFromAttempt(jobDir, attemptDir, profile) {
  const attemptRoot = path.join(jobDir, attemptDir);
  if (profile?.adapters)
    return adapterMeasurements(attemptDir, file => readEvidenceJson(path.join(attemptRoot, file)));
  const metricsPath = path.join(attemptRoot, 'input/runs/flow/final/metrics.json');
  const fallbackMetricsPath = path.join(attemptRoot, 'metrics.json');
  const recordedMetrics = readMetricsJson(metricsPath, null) || readMetricsJson(fallbackMetricsPath, null);
  const metrics = recordedMetrics || readOrfsStageMetrics(attemptRoot);
  if (!metrics || typeof metrics !== 'object') return {metrics: {}, violations: null, physicalDetails: {}};
  const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const extracted = recordedMetrics && readJson(path.join(attemptRoot,'signoff-execution.json'),null)?.returncode===0;
  const timing = kind => {
    const key=`timing__${kind}__ws`;
    if (!extracted) return num(metrics[key]);
    const corners=Object.entries(metrics).filter(([name,value])=>name.startsWith(`${key}__corner:`)&&num(value)!==null);
    return corners.length ? Math.min(...corners.map(([,value])=>value)) : null;
  };
  const verified=readJson(path.join(jobDir,attemptDir,'verdict.json'),{});
  const layoutCount=verified?.layout_verification?.violations;
  const builtinOrfs=isOrfsPdk(readJson(path.join(jobDir, 'manifest.json'),{})?.tool_identity?.platform);
  if (builtinOrfs && num(layoutCount)!==null) metrics.klayout__drc_error__count=layoutCount;
  const lvsCount=verified?.physical_metrics?.design__lvs_error__count;
  if (builtinOrfs && num(lvsCount)!==null) metrics.design__lvs_error__count=lvsCount;
  const violations = ['route__drc_errors', 'magic__drc_error__count', 'klayout__drc_error__count', 'design__lvs_error__count', 'route__antenna_violation__count', 'design__xor_difference__count'].map(key => num(metrics[key]));
  return {
    physicalDetails:Object.fromEntries(['routeDrc','magicDrc','klayoutDrc','lvs','antenna','xor'].map((key,i)=>[key,violations[i]])),
    metrics: {
      area: num(metrics.design__instance__area),
      setup: timing('setup'),
      hold: timing('hold'),
      clockPeriod: num(metrics.timing__clock_period),
    },
    violations: (builtinOrfs ? violations[0]!==null && violations[2]!==null : violations.every(value => value !== null)) ? violations.reduce((sum, value) => sum + value, 0) : null,
  };
}

function newestAttempt(dir) {
  try {
    const attempts = fs.readdirSync(dir, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && /^attempt-\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a,b) => Number(a.slice(8))-Number(b.slice(8)));
    return attempts.at(-1) || null;
  } catch {
    return null;
  }
}

function titleFor(workspace, tag) {
  const index = readJson(path.join(workspace, `${EDA_RUNTIME_RELATIVE}/desktop-index.json`), null);
  const title = index && typeof index === 'object' ? index[tag]?.title : null;
  return typeof title === 'string' && title.trim() ? title : tag;
}

/** Regular-file stat or null; directories, symlinks and unreadable paths are skipped. */
function regularFileStat(file) {
  const stat = safeStat(file);
  return stat && stat.isFile() ? stat : null;
}

/** Bounded JSON read for attempt evidence; oversized files are reported as missing. */
function readEvidenceJson(file, fallback = null) {
  const stat = regularFileStat(file);
  if (!stat || stat.size > MAX_EVIDENCE_JSON_BYTES) return fallback;
  return readJson(file, fallback);
}

/** Attempt directories of one run tag, newest first, bounded by MAX_ATTEMPT_ROWS. */
function attemptDirsNewestFirst(jobDir, limit = MAX_ATTEMPT_ROWS) {
  let entries;
  try {
    entries = fs.readdirSync(jobDir, {withFileTypes: true});
  } catch {
    return [];
  }
  const attempts = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^attempt-(\d+)$/.exec(entry.name);
    if (match) attempts.push({name: entry.name, n: Number(match[1])});
  }
  attempts.sort((a, b) => b.n - a.n);
  return attempts.slice(0, limit);
}

/**
 * Sum of measured tool seconds recorded for one attempt. Only real
 * `<stage>-execution.json` files contribute; a run without stage executions has
 * an unknown attempt duration (null) rather than a guessed number.
 */
function attemptToolSeconds(jobDir, attempt) {
  let total = 0;
  let found = false;
  const reused=readEvidenceJson(path.join(jobDir,attempt,'checkpoint-reuse.json'),null)?.completed??0;
  const stages=readEvidenceJson(path.join(jobDir,'manifest.json'))?.flowSchema===flowDefinition.schema
    ?[...flowDefinition.stages,'power','verify']:ATTEMPT_EXECUTION_STAGES;
  for (const stage of stages.slice(Math.min(stages.length-2,reused))) {
    const execution = readEvidenceJson(path.join(jobDir, attempt, `${stage}-execution.json`), null);
    const seconds = finiteNumber(execution?.seconds);
    if (Number.isFinite(seconds) && seconds >= 0) {
      total += seconds;
      found = true;
    }
  }
  return found ? Math.round(total * 1000) / 1000 : null;
}

function normalizeAttemptMetrics(metrics) {
  const source = metrics && typeof metrics === 'object' ? metrics : {};
  return Object.fromEntries(METRIC_KEYS.map(key => [key, finiteNumber(source[key])]));
}

function normalizePhysicalDetails(details) {
  const source = details && typeof details === 'object' ? details : {};
  return Object.fromEntries(PHYSICAL_KEYS.map(key => [key, finiteNumber(source[key])]));
}

/** One engine attempt as a bounded projection row (newest-first order kept by caller). */
function attemptRow(jobDir, attempt, includeOptimization) {
  const attemptDir = path.join(jobDir, attempt.name);
  const manifest=readEvidenceJson(path.join(jobDir,'manifest.json'),null);
  const profile=manifest?.flowProfile;
  const technology=profile?.adapters ? profile.technology : null;
  const {metrics, violations, physicalDetails, power:adapterPower, stages:adapterStages} =
    readMetricsFromAttempt(jobDir, attempt.name, profile);
  const verdict = readEvidenceJson(path.join(attemptDir, 'verdict.json'), null);
  const power = profile?.adapters ? adapterPower : readEvidenceJson(path.join(attemptDir, 'power-estimate.json'), null);
  const config = readEvidenceJson(path.join(attemptDir,'input/config.json'), null);
  const identity = readEvidenceJson(path.join(attemptDir,'input/task-requirements.json'), null);
  const actualMetrics=profile?.adapters ? null : readMetricsJson(path.join(attemptDir,'input/runs/flow/final/metrics.json'),{});
  const actualCorners=[...new Set(Object.keys(actualMetrics||{}).filter(key=>key.startsWith('timing__') && key.includes('__corner:')).map(key=>key.split('__corner:')[1]))].sort();
  const pinnedOrfs = manifest?.flowProfile?.id && isBuiltinOrfs(manifest.flowProfile.id) ? manifest.pins : null;
  const powerRow = {
    totalW: finiteNumber(power?.total_w),
    corner: typeof power?.corner === 'string' ? power.corner : null,
  };
  if (Object.prototype.hasOwnProperty.call(power || {}, 'measurement_type')) {
    powerRow.measurement_type = power?.measurement_type === 'vectorless' ? 'vectorless' : power?.measurement_type || null;
  }
  if (Object.prototype.hasOwnProperty.call(power || {}, 'activity_assumption')) {
    powerRow.activity_assumption = typeof power?.activity_assumption === 'string' ? power.activity_assumption : null;
  }
  if (Object.prototype.hasOwnProperty.call(power || {}, 'coverage_scope')) {
    powerRow.coverage_scope = typeof power?.coverage_scope === 'string' ? power.coverage_scope : null;
  }
  const verdictPassed = authoritativePassed(verdict, null);
  const limits=(identity?.requirements?.definition ?? identity?.definition)?.limits;
  const updatedAtMs = Math.max(
    safeStat(attemptDir)?.mtimeMs || 0,
    regularFileStat(path.join(attemptDir, 'verdict.json'))?.mtimeMs || 0,
    regularFileStat(path.join(attemptDir, 'power-estimate.json'))?.mtimeMs || 0,
  );
  return {
    n: attempt.n,
    ...(includeOptimization ? {optimization:optimizationEvidence(jobDir, attempt.name, config, verdict, power, adapterStages),
      targets:{maxArea:finiteNumber(limits?.max_area),maxPowerMw:finiteNumber(limits?.max_power)}} : {}),
    analysis: {requirementHash:identity?.requirementHash || null,period:finiteNumber(config?.CLOCK_PERIOD),
      ...(config?.CLOCK_PORT ? {clock:config.CLOCK_PORT} : {}),
      corners:actualCorners.length ? actualCorners : technology?.corners ?? config?.STA_CORNERS ?? profile?.technology?.corners ?? null,
      activity:power?.measurement_type==='gate_vcd' ? [power.activity_assumption,power.workload_sha256,power.window?.capture_start_ns,power.window?.duration_ns].join(' · ') : typeof power?.activity_assumption==='string'?power.activity_assumption:null,powerMethod:power?.method||null,powerCorner:power?.corner||null,coverage:power?.coverage_scope||null,
      image:manifest?.tool_identity?.image_id||manifest?.image||null,pdk:technology?.pdk||manifest?.pins?.PDK||pinnedOrfs?.platform||null,
      pdkRevision:manifest?.pins?.OPEN_PDKS_REV||pinnedOrfs?.image_id||null,library:technology?.library||manifest?.pins?.STD_CELL_LIBRARY||pinnedOrfs?.library||null},
    state: verdictPassed === null ? null : verdictPassed ? 'passed' : 'failed',
    verdictPassed,
    resultStatus: typeof verdict?.result_status === 'string' ? verdict.result_status : null,
    seconds: attemptToolSeconds(jobDir, attempt.name),
    updatedAt: new Date(updatedAtMs).toISOString(),
    metrics: normalizeAttemptMetrics(metrics),
    violations: finiteNumber(violations),
    physicalDetails: normalizePhysicalDetails(physicalDetails),
    power: powerRow,
  };
}

/** Attempt rows for one run tag, newest first; shared with the eda_qor tool. */
export function attemptRowsForTag(workspace, tag, includeOptimization = false) {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(tag || ''))) return [];
  const jobDir = path.join(engineRunsRoot(workspace), tag);
  return attemptDirsNewestFirst(jobDir,includeOptimization ? 1000 : MAX_ATTEMPT_ROWS).map(attempt => attemptRow(jobDir, attempt, includeOptimization));
}

/** Compact real verifier verdict for one attempt (null when no verdict file exists). */
export function attemptVerdictForTag(workspace, tag, n) {
  if (!Number.isInteger(n) || n < 1 || !/^[A-Za-z0-9_-]{1,60}$/.test(String(tag || ''))) return null;
  const attemptDir = `attempt-${String(n).padStart(2, '0')}`;
  const verdict = readEvidenceJson(path.join(engineRunsRoot(workspace), tag, attemptDir, 'verdict.json'), null);
  if (!verdict || typeof verdict !== 'object') return null;
  const asBool = value => (typeof value === 'boolean' ? value : null);
  const problems = Array.isArray(verdict.problems)
    ? verdict.problems.filter(item => typeof item === 'string')
    : null;
  return {
    attempt: n,
    passed: authoritativePassed(verdict, null),
    resultStatus: typeof verdict.result_status === 'string' ? verdict.result_status : null,
    rtl2gdsComplete: asBool(verdict.rtl2gds_complete),
    functionalPass: asBool(verdict.functional_pass),
    physicalPass: asBool(verdict.physical_pass),
    timingPass: asBool(verdict.timing_pass),
    delivery_completeness: verdict.delivery_completeness || null,
    agent_process_quality: verdict.agent_process_quality || null,
    metrics: verdict.metrics || null,
    verifierExit: finiteNumber(verdict.verifier_exit),
    problems: problems ? problems.slice(0, 24) : null,
    problemsTruncated: problems ? problems.length > 24 : false,
  };
}

/** Last durable supervisor actions, bounded and string-truncated for the UI. */
function durableActions(state) {
  const entries = Array.isArray(state?.actions) ? state.actions.slice(-MAX_ACTIONS) : [];
  const rows = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const action = typeof entry.action === 'string' ? entry.action.slice(0, MAX_ACTION_TEXT) : null;
    if (!action) continue;
    const row = {
      action,
      ...(typeof entry.stage==='string'?{stage:entry.stage}:{}),
      ...(typeof entry.source==='string'?{source:entry.source}:{}),
      ...(typeof entry.modelStep==='string'?{modelStep:entry.modelStep}:{}),
      at: typeof entry.at === 'string' ? entry.at : null,
      ok: entry.ok === true,
      seconds: finiteNumber(entry.seconds),
    };
    if (typeof entry.error === 'string' && entry.error) row.error = entry.error.slice(0, MAX_ACTION_TEXT);
    rows.push(row);
  }
  return rows;
}

function reportKindFor(relPath) {
  for (const [kind, rule] of REPORT_KIND_RULES) if (rule.test(relPath)) return kind;
  return 'other';
}

/**
 * Bounded metadata-only listing of report files for the newest attempt, ordered by
 * evidence value: final design metrics, signoff/route step reports (DRC/LVS/antenna/
 * XOR/STA/manufacturability), attempt logs and verdict, then power analysis.
 *
 * The old single depth-first scan filled the cap with power-analysis files before it
 * ever reached `input/runs/flow/`, so DRC/LVS/timing reports were invisible in the
 * workbench. Priority roots + per-root caps keep the actionable evidence present.
 */
function collectReportFiles(jobDir, attempt) {
  const attemptDir = path.join(jobDir, attempt);
  const files = [];
  const seen = new Set();
  const add = (abs, relFromAttempt) => {
    if (files.length >= MAX_REPORT_FILES) return false;
    const name = path.basename(abs);
    if (!isReportFile(relFromAttempt, name)) return false;
    const stat = regularFileStat(abs);
    if (!stat) return false;
    if (/\.log$/i.test(name) && stat.size > MAX_REPORT_LOG_BYTES) return false;
    const relPath = `${attempt}/${relFromAttempt.replaceAll('\\', '/')}`;
    if (seen.has(relPath)) return false;
    seen.add(relPath);
    files.push({name, relPath, kind: reportKindFor(relPath), bytes: stat.size});
    return true;
  };
  const addDir = (dir, relBase, depth, limit) => {
    let added = 0;
    const visit = (current, rel, level) => {
      if (files.length >= MAX_REPORT_FILES || added >= limit || level > depth) return;
      let entries;
      try {
        entries = fs.readdirSync(current, {withFileTypes: true});
      } catch {
        return;
      }
      const rank = name => (/\.rpt$/i.test(name) ? 0 : /\.log$/i.test(name) ? 1 : /\.txt$/i.test(name) ? 2 : 3);
      const readable = entries.filter(entry => !entry.isSymbolicLink());
      const plainFiles = readable.filter(entry => entry.isFile()).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
      for (const entry of plainFiles) {
        if (files.length >= MAX_REPORT_FILES || added >= limit) return;
        if (add(path.join(current, entry.name), rel + entry.name)) added += 1;
      }
      for (const entry of readable.filter(item => item.isDirectory())) {
        if (files.length >= MAX_REPORT_FILES || added >= limit) return;
        visit(path.join(current, entry.name), `${rel}${entry.name}/`, level + 1);
      }
    };
    visit(dir, relBase, 0);
  };
  const flowDir = path.join(attemptDir, 'input/runs/flow');
  const verdict = readJson(path.join(attemptDir,'verdict.json'));
  if (/^verification-\d+\/constraint-coverage\.rpt$/.test(verdict?.constraint_report || ''))
    add(path.join(attemptDir,verdict.constraint_report),verdict.constraint_report);
  const layout = verdict?.layout_verification;
  if (typeof layout?.report==='string' && /^verification-\d+\/drc(?:-reviewed)?\.lyrdb$/.test(layout.report)) {
    add(path.join(attemptDir,layout.report),layout.report);
    const folder=path.posix.dirname(layout.report);
    if (layout.well_review) {
      for (const name of ['drc.lyrdb','well-unsplit.lyrdb','well-geometry.json','well-review.json','well-review.log'])
        if (folder+'/'+name !== layout.report) add(path.join(attemptDir,folder,name),folder+'/'+name);
    }
    for (const name of ['klayout-drc.log','stream.json']) add(path.join(attemptDir,folder,name),folder+'/'+name);
  }
  const lvs = verdict?.lvs_verification;
  if (typeof lvs?.report==='string' && /^verification-\d+\/layout\.lvsdb$/.test(lvs.report)) {
    add(path.join(attemptDir,lvs.report),lvs.report);
    const folder=path.posix.dirname(lvs.report);
    for (const name of ['lvs.json','klayout-lvs.log']) add(path.join(attemptDir,folder,name),folder+'/'+name);
  }
  // 1. Final design metrics are the single most useful summary artifact.
  for (const name of ['metrics.json', 'metrics.csv']) {
    add(path.join(flowDir, 'final', name), `input/runs/flow/final/${name}`);
  }
  // 1b. Flow-final report tree (newer ORFS layouts keep reports under final/).
  addDir(path.join(flowDir, 'final', 'reports'), 'input/runs/flow/final/reports/', 2, 6);
  // 2. Signoff/route step reports, most valuable step families first.
  let steps = [];
  try {
    steps = fs.readdirSync(flowDir, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && entry.name !== 'final' && REPORT_STEP_RE.test(entry.name))
      .map(entry => entry.name);
  } catch {}
  const stepRank = name => {
    const index = REPORT_STEP_PRIORITY.findIndex(rule => rule.test(name));
    return index === -1 ? REPORT_STEP_PRIORITY.length : index;
  };
  // One representative step per evidence family (prefer the real tool step over a
  // *checker* companion) keeps DRC, LVS, antenna, XOR, STA and manufacturability all
  // inside the cap instead of letting several DRC steps exhaust it.
  const stepScore = name => (/checker/i.test(name) ? 1 : 0);
  steps.sort((left, right) => stepRank(left) - stepRank(right) || stepScore(left) - stepScore(right) || right.localeCompare(left));
  const families = new Set();
  const picked = [];
  for (const step of steps) {
    const rank = stepRank(step);
    if (families.has(rank)) continue;
    families.add(rank);
    picked.push(step);
    if (picked.length >= 6) break;
  }
  for (const step of picked) {
    if (files.length >= MAX_REPORT_FILES) break;
    addDir(path.join(flowDir, step), `input/runs/flow/${step}/`, 2, 4);
  }
  // 3. Attempt-level execution logs, verdict and reviews.
  addDir(attemptDir, '', 0, 8);
  // 4. Power-analysis summary reports (one or two corners is enough for drill-down).
  const powerDir = path.join(attemptDir, 'power-analysis');
  if (fs.existsSync(powerDir)) {
    let corners = [];
    try {
      corners = fs.readdirSync(powerDir, {withFileTypes: true})
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => entry.name)
        .sort();
    } catch {}
    for (const corner of corners.slice(0, 2)) {
      for (const name of ['checks.rpt', 'power.rpt', 'summary.rpt']) {
        add(path.join(powerDir, corner, name), `power-analysis/${corner}/${name}`);
      }
    }
  }
  // 5. Bounded fallback that only fills remaining capacity.
  if (files.length < MAX_REPORT_FILES) addDir(attemptDir, '', 2, MAX_REPORT_FILES - files.length);
  return files;
}

/** Newest existing implementation log of the attempt, relative to the run dir. */
function latestStageLog(jobDir, attempt, profile) {
  const stageLogs = [];
  if (profile?.adapters) {
    for (const stage of flowDefinition.stages) {
      for (const directory of adapterStepDirs(profile, stage)) {
        for (const log of ['tool.log','postprocess.log']) {
          const rel = `${attempt}/${directory}/${log}`;
          const file = path.join(jobDir, rel);
          const stat = regularFileStat(file);
          if (!stat?.size) continue;
          try {
            if (!path.relative(path.join(fs.realpathSync(jobDir),rel), fs.realpathSync(file)))
              stageLogs.push({rel,mtimeMs:stat.mtimeMs});
          } catch { /* File disappeared between stat and read. */ }
        }
      }
    }
    return stageLogs.sort((a,b)=>b.mtimeMs-a.mtimeMs)[0]?.rel ?? null;
  }
  for (const stage of STAGE_LOG_NAMES) {
    const rel = `${attempt}/${stage}.log`;
    const stat = regularFileStat(path.join(jobDir, rel));
    if (stat) stageLogs.push({rel, mtimeMs: stat.mtimeMs});
  }
  if (stageLogs.length) {
    stageLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return stageLogs[0].rel;
  }
  // Fallback: newest `.log` directly inside the newest attempt directory.
  let best = null;
  try {
    for (const entry of fs.readdirSync(path.join(jobDir, attempt), {withFileTypes: true})) {
      if (!entry.isFile() || !/\.log$/i.test(entry.name)) continue;
      const stat = regularFileStat(path.join(jobDir, attempt, entry.name));
      if (stat && (!best || stat.mtimeMs > best.mtimeMs)) best = {rel: `${attempt}/${entry.name}`, mtimeMs: stat.mtimeMs};
    }
  } catch {}
  return best ? best.rel : null;
}

function acceptanceLog(jobDir, attempt, progress, since, scripted) {
  const root = path.join(jobDir, attempt);
  const log = (relative, after = since) => {
    const file = path.join(root, relative);
    const stat = regularFileStat(file);
    if (!stat || (after !== null && stat.mtimeMs < after)) return null;
    try {
      const expected = path.join(fs.realpathSync(jobDir), attempt, relative);
      if (path.relative(expected, fs.realpathSync(file))) return null;
    } catch { return null; }
    return {path: `${attempt}/${relative}`, mtime: stat.mtimeMs, size: stat.size};
  };
  if (scripted) {
    const folder = 'steps/verify';
    let entries;
    try { entries = fs.readdirSync(path.join(root, folder), {withFileTypes:true}); } catch { return null; }
    return entries.filter(entry => entry.isDirectory() && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}-[\w.-]+$/i.test(entry.name))
      .map(entry => log(`${folder}/${entry.name}/tool.log`)).filter(Boolean)
      .sort((a,b) => b.mtime - a.mtime)[0] ?? null;
  }
  const verifier = log('verifier.log');
  if (typeof progress?.receipt !== 'string' || !PHYSICAL_CHECK_RECEIPT.test(progress.receipt)) return verifier;
  // The progress marker scopes all files to this verification generation.
  // Cached checks can retain old log mtimes when copied into that directory.
  const folder = path.posix.dirname(progress.receipt);
  const currentName = PHYSICAL_CHECK_LOGS.get(progress.stage);
  const current = currentName ? log(`${folder}/${currentName}`, null) : null;
  const latest = [...PHYSICAL_CHECK_LOGS.values()].map(name => log(`${folder}/${name}`, null))
    .filter(item => item?.size).sort((a,b) => b.mtime - a.mtime)[0];
  const chosen = (current?.size && current) || latest || (verifier?.size && verifier) || current || verifier;
  return chosen ? {...chosen, mtime: Math.max(chosen.mtime, progress.sampled_at_ms)} : null;
}

function flowLogPath(jobDir, attempt, {progress, since = null, accepting = false, profile} = {}) {
  if (regularFileStat(path.join(jobDir,attempt,'ssh-live.log'))) return attempt+'/ssh-live.log';
  const verification = acceptanceLog(jobDir, attempt, progress, since, !!profile?.adapters);
  if (accepting) return verification?.path ?? null;
  const stage = latestStageLog(jobDir, attempt, profile);
  if (verification && (stage === `${attempt}/verifier.log` || verification.mtime >= (stage ? regularFileStat(path.join(jobDir, stage))?.mtimeMs ?? 0 : 0))) {
    return verification.path;
  }
  return stage;
}

/** Tail of one log file: last MAX_LOG_TAIL_LINES lines and MAX_LOG_TAIL_CHARS chars. */
function readLogTail(file) {
  const stat = regularFileStat(file);
  if (!stat) return null;
  if (stat.size === 0) return {text: '', bytes: 0};
  const length = Math.min(LOG_TAIL_READ_BYTES, stat.size);
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  // A byte window may start mid-line or mid-codepoint; drop the partial first line.
  if (stat.size > length) {
    const newline = text.indexOf('\n');
    text = newline === -1 ? '' : text.slice(newline + 1);
  }
  text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll('\0', '');
  const lines = text.split('\n');
  while (lines.length && lines.at(-1) === '') lines.pop();
  let tail = lines.slice(-MAX_LOG_TAIL_LINES).join('\n');
  if (tail.length > MAX_LOG_TAIL_CHARS) tail = tail.slice(tail.length - MAX_LOG_TAIL_CHARS);
  return {text: tail, bytes: stat.size};
}

/**
 * Attach a bounded log tail only where it matters for the live workbench:
 * the newest rows plus any active/stale row. All other rows keep the path.
 */
function attachLogTails(workspace, rows, selected) {
  rows.forEach((row, index) => {
    const relPath = typeof row.logTail?.path === 'string' ? row.logTail.path : null;
    if (!relPath) {
      row.logTail = {path: null, text: '', bytes: null};
      return;
    }
    const eligible = row === selected || index < MAX_LOG_TAIL_ROWS || ACTIVE_ROW_STATES.has(row.state) || row.stale === true;
    if (!eligible) {
      row.logTail = {path: relPath, text: '', bytes: null};
      return;
    }
    const file = path.join(workspace, row.evidenceDir || '', relPath);
    const tail = readLogTail(file);
    row.logTail = tail ? {path: relPath, text: tail.text, bytes: tail.bytes} : {path: relPath, text: '', bytes: null};
    if (row === selected && row.currentStage === 'route' && /^attempt-\d+\/route\.log$/.test(relPath)) {
      const root = path.dirname(file);
      const source = orfsLogs(root);
      const convergence = readRoutingConvergence(root, {
        progress: row.routingProgress,
        since: row.live ? row.stageStartedAt : null,
        orfsLogs: source?.logs,
        reports: source && path.join(root, 'implementation', 'reports', source.config.PDK, source.config.DESIGN_NAME, 'base'),
      });
      if (convergence) row.logTail.convergence = convergence;
    }
  });
}

/** One classic evidence run as a bounded projection row. */
function classicRunRow(workspace, tag, source = 'classic', includeOptimization = false) {
  const dir = path.join(engineRunsRoot(workspace), tag);
  const manifest = readJson(path.join(dir, 'manifest.json'), null);
  if (!manifest) return null;
  const rawSummary = readJson(path.join(dir, 'summary.json'), null);
  const status = readJson(path.join(dir, 'desktop-status.json'), null);
  const attempt = newestAttempt(dir);
  const verdict = attempt ? readJson(path.join(dir, attempt, 'verdict.json'), null) : null;
  const summary = acceptanceSummary(rawSummary, verdict);
  const progress = readJson(path.join(dir, 'status.json'), null);
  const scripted=Boolean(manifest.flowProfile?.adapters);
  const {metrics, violations,physicalDetails, power:adapterPower} = attempt ? readMetricsFromAttempt(dir, attempt, manifest.flowProfile) : {metrics: {}, violations: null,physicalDetails:{}};
  const gds = verdict?.artifacts?.gds;
  const stamps = ['manifest.json', 'summary.json', 'status.json', 'desktop-status.json'].map(name => safeStat(path.join(dir, name))?.mtimeMs || 0);
  if (attempt) stamps.push(safeStat(path.join(dir, attempt, 'verdict.json'))?.mtimeMs || 0);
  const verdictPassed = authoritativePassed(verdict, summary?.passed ?? null);
  const states = new Set(['passed', 'failed', 'running', 'paused', 'pausing', 'cancelling', 'cancelled', 'starting']);
  let state = typeof status?.state === 'string' && states.has(status.state) ? status.state : null;
  // A terminal display state from an older summary/status must not override a
  // newer verifier result.  Keep live lifecycle states, but derive terminal
  // acceptance state from verdict.json whenever it carries a result.
  const hasAuthoritativeVerdict = hasVerifierVerdict(verdict);
  if (hasAuthoritativeVerdict && !['running', 'paused', 'pausing', 'cancelling', 'starting'].includes(state)) {
    state = verdictPassed === true ? 'passed' : 'failed';
  }
  if (!state) state = verdictPassed === null ? 'historical-incomplete' : verdictPassed ? 'passed' : 'failed';
  if (rawSummary?.error === 'Agent turn finished without complete independent acceptance' && verdictPassed === null) state = 'closed';
  const stageIndex = Number.isInteger(progress?.stage_index) ? progress.stage_index : null;
  const updatedAtMs = Math.max(...stamps, 1);
  const verificationProgress = readVerificationProgress(dir, attempt);
  const logTailPath = attempt ? flowLogPath(dir, attempt, {progress: verificationProgress, profile:manifest.flowProfile}) : null;
  return {
    id: tag,
    source,
    title: titleFor(workspace, tag),
    state,
    stale: ['running', 'paused', 'pausing', 'cancelling'].includes(state) && Date.now() - updatedAtMs > STALE_AFTER_MS,
    benchmark: manifest.benchmark || null,
    currentStage: stageIndex === null ? null : (STAGES[stageIndex] || 'signoff'),
    routingProgress: scripted ? null : readRoutingProgress(dir, attempt),
    verificationProgress,
    stageProgress: verdictPassed === true ? {} : readStageProgress(dir, attempt, {scripted}),
    completedStages: completedPipelineStages(progress, attempt, dir),
    attempts: Number.isInteger(progress?.attempt) ? progress.attempt : (attempt ? Number(attempt.slice(8)) : null),
    verdictPassed,
    verdictRecorded: hasAuthoritativeVerdict,
    acceptanceMetrics: projectAcceptanceMetrics(verdict,manifest.flowProfile),
    summary: projectAcceptanceSummary(summary),
    resultStatus: typeof verdict?.result_status === 'string' ? verdict.result_status : (typeof summary?.result_status === 'string' ? summary.result_status : null),
    metrics: {...metrics, violations},
    ...(scripted ? {flowProfile:manifest.flowProfile.id,stageTools:manifest.flowProfile.stages,
      flowCorners:manifest.flowProfile.technology?.corners,verificationPolicy:manifest.verificationPolicy,
      acceptanceProtocol:'registered',implementationPlatform:manifest.flowProfile.technology?.pdk,
      power:adapterPower ? {totalW:adapterPower.total_w,corner:adapterPower.corner,measurementType:'adapter'} : null} : {}),
    overviewMetrics: !scripted && attempt ? readOrfsOverviewMetrics(path.join(dir, attempt)) : null,
    physicalDetails,
    gdsPath: gds?.path ? `${attempt}/${gds.path}` : null,
    lastError: executionError(summary?.error || (status?.error === rawSummary?.error ? summary?.error : status?.error)),
    updatedAt: new Date(updatedAtMs).toISOString(),
    evidenceDir: `${EDA_RUNTIME_RELATIVE}/runs/${tag}`,
    stageDirectories: stageDirectories(dir,attempt,null,null,tag),
    // Additive projection fields (schemaVersion 1). A classic evidence run has no
    // durable supervisor record, so action/time fields stay explicitly null.
    attemptRows: attemptRowsForTag(workspace, tag, includeOptimization),
    actions: [],
    startedAt: null,
    completedAt: null,
    reportFiles: attempt ? collectReportFiles(dir, attempt) : [],
    logTailPath,
    latestLogPath: logTailPath,
    logTail: {path: logTailPath, text: '', bytes: null},
    ...executionProjection(progress, dir, attempt),
  };
}



function durableRunRows(workspace, sessionIds = null, detailRunId, progressOnly = false, optimizationSessionId = null) {
  const rows = [];
  const runtime = dshRuntimeRoot(workspace);
  if (!fs.existsSync(runtime)) return rows;
  for (const sessionEntry of fs.readdirSync(runtime, {withFileTypes: true})) {
    if (!sessionEntry.isDirectory()) continue;
    const sessionDir = path.join(runtime, sessionEntry.name);
    const session = readJson(path.join(sessionDir, 'session.json'), null);
    if (sessionIds && !sessionIds.has(sessionIdentity(session?.sessionId || sessionEntry.name))) continue;
    const runsDir = path.join(sessionDir, 'runs');
    if (!fs.existsSync(runsDir)) continue;
    const agentMetricsByVersion = new Map();
    const directories = [runsDir, path.join(runsDir, '_archived-cancelled-runs')].filter(dir => fs.existsSync(dir));
    for (const parent of directories) for (const runEntry of fs.readdirSync(parent, {withFileTypes: true})) {
      if (!runEntry.isDirectory() || !/^run-[A-Za-z0-9-]{1,80}$/.test(runEntry.name)) continue;
      const dir = path.join(parent, runEntry.name);
      const run = readJson(path.join(dir, 'run.json'), null);
      const state = readJson(path.join(dir, 'state.json'), null);
      const heartbeat = readJson(path.join(dir, 'heartbeat.json'), null);
      if (!run) continue;
      if (progressOnly && detailRunId && runEntry.name !== detailRunId) continue;
      const includeDetails = !progressOnly && (detailRunId==null || runEntry.name===detailRunId);
      const tag = run.tag || state?.tag || runEntry.name;
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(tag)) continue;
      const engineState = state?.engineState || {};
      const engineDir = path.join(engineRunsRoot(workspace), tag);
      const attempt = newestAttempt(engineDir);
      const version = Number(String(run.begin?.taskCost?.directory ?? '').match(/[/\\]v([1-9]\d*)$/)?.[1]);
      if (!progressOnly && Number.isSafeInteger(version) && !agentMetricsByVersion.has(version)) {
        let usage = null;
        try {
          const {tokenUsage, modelCalls} = costBudget(path.join(sessionDir,'task'), {version});
          usage = {tokenUsage, modelCalls: modelCalls || null};
        } catch { /* Keep the other evidence visible. */ }
        agentMetricsByVersion.set(version, usage);
      }
      const manifest=readJson(path.join(engineDir,'manifest.json'), {});
      const profile=run.begin?.flowProfile ?? manifest?.flowProfile;
      const scripted=Boolean(profile?.adapters);
      const {metrics, violations,physicalDetails, power:adapterPower} = attempt && !progressOnly ? readMetricsFromAttempt(engineDir, attempt, profile) : {metrics: {}, violations: null,physicalDetails:{}};
      if(!scripted && attempt && !progressOnly && run.begin?.flowSchema===flowDefinition.schema){
        for(const stage of flowDefinition.stages)
          applyStageMetrics(metrics,readEvidenceJson(path.join(engineDir,attempt,stage+'-execution.json')));
      }
      if (!scripted && !Number.isFinite(metrics.area) && Number.isFinite(engineState.metrics?.design__instance__area)) metrics.area = engineState.metrics.design__instance__area;
      // The detached supervisor drives the classic engine, so the real acceptance
      // evidence for a durable run lives in the classic runs/<tag> directory. Read it
      // read-only here so GDS/layout/verdict facts are real, never inferred.
      const rawSummary = progressOnly ? null : readJson(path.join(engineDir, 'summary.json'), null);
      const evidenceVerdict = attempt ? readJson(path.join(engineDir, attempt, 'verdict.json'), null) : null;
      const evidencePower = scripted ? adapterPower : attempt && !progressOnly ? readJson(path.join(engineDir, attempt, 'power-estimate.json'), null) : null;
      const verdict = evidenceVerdict || engineState.current_verdict || state?.verdict || null;
      const artifacts=!progressOnly && verdict?.artifacts ? {...verdict.artifacts} : null;
      if (!scripted && artifacts && !artifacts.lef && attempt) {
        const lef=verifiedLefArtifact(path.join(engineDir,attempt),verdict);
        if (lef) artifacts.lef=lef;
      }
      const evidenceSummary = acceptanceSummary(rawSummary, verdict);
      const layoutStat = !progressOnly && attempt ? safeStat(path.join(engineDir, attempt, 'layout.png')) : null;
      const layoutRel = layoutStat?.isFile()
        ? `${EDA_RUNTIME_RELATIVE}/runs/${tag}/${attempt}/layout.png`
        : null;
      const layoutMetadata = layoutRel ? readJson(path.join(engineDir,attempt,'layout-preview.json'),null) : null;
      const layout=artifacts?.gds ?? (artifacts?.layout?.format==='gds'?artifacts.layout:null);
      const gdsRel = layout?.path ? `${attempt}/${layout.path}` : null;
      const gdsStat = gdsRel && !progressOnly ? safeStat(path.join(engineDir,gdsRel)) : null;
      const heartbeatAt = Number(heartbeat?.at) || Date.parse(state?.updatedAt || '') || Date.parse(run.createdAt || '') || 0;
      const terminal = new Set(['completed', 'failed', 'cancelled', 'closed', 'interrupted']);
      const recordedStatus = state?.status || 'starting';
      const authoritativeVerdict = hasVerifierVerdict(verdict);
      const runStatus = authoritativeVerdict && terminal.has(recordedStatus)
        ? (authoritativePassed(verdict, null) === true ? 'completed' : 'failed')
        : recordedStatus;
      const live = !terminal.has(runStatus)
        && heartbeatAt > 0 && Date.now() - heartbeatAt <= HEARTBEAT_STALE_MS()
        && pidAlive(Number(heartbeat?.pid));
      const phaseAction = state?.action==='advance' ? engineState.model_decision?.decision?.stage :
        state?.action==='route_probe' ? 'route' : ['stage', 'autopilot'].includes(state?.action)
        ? state.actionStage
        : state?.action === 'power' ? 'signoff' : state?.action;
      const actionStarted = Date.parse(state?.actionStarted || '');
      const executingStage = live && runStatus === 'running' && ['stage','advance','autopilot'].includes(state?.action)
        ? runningStageReceipt(engineDir, attempt, actionStarted) : null;
      let liveActionStarted = null;
      if (live && runStatus === 'running' && Number.isFinite(actionStarted)) liveActionStarted = actionStarted;
      if (live && runStatus === 'starting') {
        const createdAt = Date.parse(run.createdAt || '');
        if (Number.isFinite(createdAt)) liveActionStarted = createdAt;
      }
      const verificationProgress = readVerificationProgress(engineDir, attempt, liveActionStarted);
      const verifying = Number.isFinite(liveActionStarted) && typeof verificationProgress?.receipt === 'string' &&
        PHYSICAL_CHECK_RECEIPT.test(verificationProgress.receipt) && ['advance', 'autopilot', 'verify'].includes(state?.action);
      const activeStage = executingStage?.stage ?? (verifying ? 'verify' : PROGRESS_STAGES.includes(phaseAction) ? phaseAction : null);
      const startingRecovery = run.begin?.recovery_checkpoint &&
        (runStatus === 'starting' || runStatus === 'running' && state?.action === 'begin');
      const preparingAttempt = live && startingRecovery ? 'checkpoint'
        : live && runStatus === 'running' && state?.action === 'restart' ? 'restart' : null;
      const preparationStarted = preparingAttempt === 'checkpoint' ? Date.parse(run.createdAt || '') : actionStarted;
      const reviewing = live && runStatus === 'running' && state?.action === 'review' && run.begin?.model_supervised === true;
      const stageStartedAt = executingStage?.startedAt ?? liveActionStarted;
      const accepting = verifying || live && runStatus === 'running' && state?.action === 'verify';
      const latestLogPath = attempt && !progressOnly ? flowLogPath(engineDir, attempt, {
        progress: verificationProgress, since: liveActionStarted, accepting, profile:profile,
      }) : null;
      const sshState=profile?.runtime==='ssh'?readJson(path.join(engineDir,'ssh-status.json'),null):null;
      const row = {
        id: runEntry.name,
        source: 'dsh-durable',
        ...(!progressOnly && Number.isInteger(run.taskVersion) && optimizationSessionId &&
          sessionIdentity(optimizationSessionId)===sessionIdentity(session.sessionId)
          ? {agentCore:readJson(path.join(sessionDir,'task','design-state','v'+run.taskVersion,'monitor.json'))}:{}),
        sessionId: run.sessionId || session?.sessionId || null,
        tag,
        title: titleFor(workspace, tag),
        provenance: {harnessVersion: run.begin?.harness?.version || null, pluginSha256: run.begin?.harness?.plugin_sha256 || null, recoveryReason: run.begin?.harness?.recovery_reason || null, rerunOf: run.begin?.harness?.rerun_of || null, timeoutSeconds: run.begin?.timeout || null, resourceAdmission: run.begin?.harness?.resource_admission || null},
        state: runStatus==='idle' && state?.batchWait ? 'waiting' : runStatus,
        batchWait: state?.batchWait ?? null,
        live,
        heartbeatAt: heartbeatAt ? new Date(heartbeatAt).toISOString() : null,
        benchmark: run.begin?.benchmark || state?.engineState?.tag || null,
        ...(scripted ? {acceptanceProtocol:'registered'} : {}),
        implementationPlatform: scripted ? profile.technology?.pdk ?? null
          : manifest?.tool_identity?.platform ?? null,
        lvsPass: typeof verdict?.lvs_pass==='boolean' ? verdict.lvs_pass : null,
        tokenUsage: agentMetricsByVersion.get(version)?.tokenUsage ?? null,
        modelCalls: agentMetricsByVersion.get(version)?.modelCalls ?? null,
        verificationPolicy: verdict?.verification_policy ?? engineState.verificationPolicy ?? run.begin?.verificationPolicy ?? null,
        functionalStatus: verdict?.verification_scope?.functional_status ?? null,
        checkpoint: engineState.checkpoint ?? null,
        preparingAttempt,
        preparationStartedAt: preparingAttempt && Number.isFinite(preparationStarted) ? preparationStarted : null,
        reviewing,
        reviewStartedAt: reviewing && Number.isFinite(actionStarted) ? actionStarted : null,
        modelSupervised:run.begin?.model_supervised===true,
        modelDecision:engineState.model_decision ?? null,
        checkpointReuse:attempt?readJson(path.join(engineDir,attempt,'checkpoint-reuse.json'),null):null,
        remoteExecution:sshState && !live && ['running','connecting'].includes(sshState.state)
          ?{...sshState,lastObserved:sshState.state,state:'disconnected'}:sshState,
        sshEvidence:profile?.runtime==='ssh' && !profile.adapters,
        sshHostUsage:profile?.runtime==='ssh' ? {
          host:profile.sshTarget?.host || sshState?.target || 'SSH',
          sample:readEvidenceJson(path.join(engineDir,'ssh-host-usage.json')),
        } : null,
        flowSchema:run.begin?.flowSchema,stageTools:profile?.stages,flowProfile:profile?.id,
        flowCorners:profile?.technology?.corners,
        currentStage: activeStage ?? (engineState.verificationPolicy==='physical-signoff'
          ? ((run.begin?.flowSchema===2?flowDefinition.stages:PHYSICAL_STAGES)[engineState.physical_stage_index] ?? 'verify')
          : Number.isInteger(engineState.stage_index) ? (STAGES[engineState.stage_index] || 'signoff') : null),
        stageStartedAt,
        routingProgress: preparingAttempt || reviewing ? null : state?.action==='route_probe' && attempt
          ? readEvidenceJson(path.join(engineDir,attempt,'route-probe-progress.json'))
          : scripted ? null : readRoutingProgress(engineDir, attempt, activeStage === 'route' ? stageStartedAt : null),
        verificationProgress,
        stageProgress: authoritativePassed(verdict, null) === true ? {} : readStageProgress(engineDir, attempt, {
          activeStage: stageStartedAt === null ? null : activeStage, stageStartedAt,
          verification: verificationProgress, combinedSignoff: run.begin?.flowSchema === flowDefinition.schema, scripted,
        }),
        completedStages: completedPipelineStages(engineState, attempt, engineDir),
        metricsProvisional: !verdict && ['starting','running','idle'].includes(state?.status),
        attempts: Number.isInteger(engineState.attempt) ? engineState.attempt : (attempt ? Number(attempt.slice(8)) : null),
        verdictPassed: authoritativePassed(verdict, null),
        verdictRecorded: hasVerifierVerdict(evidenceVerdict) || typeof verdict?.result_status === 'string'
          || (typeof verdict?.acceptance_id === 'string' && authoritativeVerdict),
        acceptanceMetrics: projectAcceptanceMetrics(verdict,profile),
        resultStatus: typeof verdict?.result_status === 'string' ? verdict.result_status : (typeof evidenceSummary?.result_status === 'string' ? evidenceSummary.result_status : null),
        metrics: {...metrics, violations},
        overviewMetrics: !scripted && includeDetails && attempt ? readOrfsOverviewMetrics(path.join(engineDir, attempt)) : null,
        physicalDetails,
        gdsPath: gdsRel,
        layoutGdsRevision: gdsStat?.isFile() && gdsStat.size > 0 ? `${gdsRel}:${gdsStat.mtimeMs}:${gdsStat.size}` : null,
        layoutPath: layoutRel,
        layoutRevision: layoutRel ? `${layoutStat.mtimeMs}:${layoutStat.size}` : null,
        layoutMetadata: layoutMetadata ? {
          die:layoutMetadata.die_bbox_um, image:layoutMetadata.image_bbox_um,
          umPerPixel:layoutMetadata.um_per_pixel, gdsSha:layoutMetadata.gds_sha256,
        } : null,
        summary: projectAcceptanceSummary(evidenceSummary),
        power: evidencePower ? {
          method: evidencePower.method || null,
          activityAssumption: evidencePower.activity_assumption || null,
          coverageScope: evidencePower.coverage_scope || null,
          measurementType: evidencePower.measurement_type || null,
          window:evidencePower.window, annotation:evidencePower.annotation, scope:evidencePower.scope,
          configSha256: evidencePower.config_sha256 || null,
          status: evidencePower.status || null,
          corner: evidencePower.corner || null,
          totalW: Number.isFinite(evidencePower.total_w) ? evidencePower.total_w : null,
          corners: Array.isArray(evidencePower.corners)
            ? evidencePower.corners.map(corner => ({corner: corner.corner || null, totalW: Number.isFinite(corner.total_w) ? corner.total_w : null, internalW: finiteNumber(corner.internal_w), switchingW: finiteNumber(corner.switching_w), leakageW: finiteNumber(corner.leakage_w)}))
            : [],
        } : null,
        artifacts: artifacts
          ? Object.fromEntries(Object.entries(artifacts).map(([kind, entry]) => [kind, {
            path: typeof entry?.path === 'string' ? `${attempt}/${entry.path}` : null,
            bytes: Number.isFinite(entry?.bytes) ? entry.bytes : null,
            sha256: typeof entry?.sha256 === 'string' ? entry.sha256 : null,
          }]))
          : null,
        lastError: executionError(state?.lastError),
        lifecycleNote: state?.lifecycleNote || (isIdleNotice(state?.lastError) ? IDLE_NOTE : null),
        updatedAt: state?.updatedAt || run.createdAt || new Date(0).toISOString(),
        activity: state?.action || null,
        evidenceDir: `${EDA_RUNTIME_RELATIVE}/runs/${tag}`,
        stageDirectories: includeDetails ? stageDirectories(engineDir,attempt,session?.cwd,runEntry.name,tag) : undefined,
        sessionStateDir: `${EDA_RUNTIME_RELATIVE}/dsh/${sessionEntry.name}`,
        // Additive projection fields (schemaVersion 1): attempt trend table,
        // durable supervisor action log, run lifetime and report/log evidence.
        attemptRows: progressOnly ? [] : attemptRowsForTag(workspace, tag, Boolean(optimizationSessionId && sessionIdentity(optimizationSessionId) === sessionIdentity(session.sessionId || run.sessionId))),
        actions: progressOnly ? [] : durableActions(state),
        startedAt: typeof state?.startedAt === 'string' ? state.startedAt : (run.createdAt || null),
        completedAt: typeof state?.completedAt === 'string' ? state.completedAt : null,
        reportFiles: includeDetails && attempt ? collectReportFiles(engineDir, attempt) : [],
        logTailPath: latestLogPath,
        latestLogPath,
        logTail: {path: latestLogPath, text: '', bytes: null},
        ...(preparingAttempt || reviewing ? {} : executionProjection(engineState, engineDir, attempt)),
      };
      // Keep disk locations private. Only the selected owned run gets an execution
      // projection, independently of the project-wide run list.
      rows.push({row, projectTimeline: now => projectExecutionTimeline({
        sessionDir, runDir:dir, engineDir, runId:row.id, state, live, currentStage:activeStage, stageStartedAt, now,
      })});
    }
  }
  return rows;
}

function listSessions(workspace) {
  const runtime = dshRuntimeRoot(workspace);
  if (!fs.existsSync(runtime)) return [];
  const sessions = [];
  for (const entry of fs.readdirSync(runtime, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const record = readJson(path.join(runtime, entry.name, 'session.json'), null);
    if (!record) continue;
    sessions.push({
      id: record.sessionId || entry.name,
      key: entry.name,
      cwd: record.cwd || null,
      createdAt: record.createdAt || null,
      lastSeen: record.lastSeen || record.updatedAt || null,
      currentRunId: record.currentRunId || null,
      taskVersion: readJson(path.join(runtime, entry.name, 'task/task.json'), null)?.version ?? null,
      requirementsStatus: readJson(path.join(runtime, entry.name, 'task/task.json'), null)?.requirementsStatus ?? null,
    });
  }
  // A Session directory copy can carry the same logical session id (legacy copies or
  // tests); present each logical Session once, newest lastSeen wins.
  const byId = new Map();
  for (const session of sessions) {
    const previous = byId.get(session.id);
    if (!previous || String(session.lastSeen || '') > String(previous.lastSeen || '')) byId.set(session.id, session);
  }
  const unique = [...byId.values()];
  unique.sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
  return unique;
}

/**
 * Build the projection. `now` exists only for deterministic tests.
 * Rows are bounded to the newest `MAX_RUNS` by recorded update time; acceptance
 * values come from the evidence files verbatim.
 */
export function buildClientState({workspace, pluginVersion = PLUGIN_VERSION, now = Date.now(), maxRuns = MAX_RUNS, sessionId, cwd, detailRunId, progressOnly = false} = {}) {
  const sessions = listSessions(workspace);
  // Desktop reads need this project's evidence, not every test or unrelated
  // design in the checkout. Select the scope before parsing reports/STA paths.
  // Every request still reads fresh evidence; the global Host projection keeps
  // its original full-workspace behavior when no session scope is supplied.
  const identity = sessionIdentity;
  const projectKey = value => {
    if (!value) return '';
    const absolute=path.resolve(value);
    return process.platform==='win32' ? absolute.toLowerCase() : absolute;
  };
  const project = projectKey(cwd || sessions.find(row => identity(row.id) === identity(sessionId))?.cwd);
  const scopedSessions = sessionId ? sessions.filter(row => identity(row.id) === identity(sessionId) || (project && projectKey(row.cwd) === project)) : sessions;
  const sessionIds = sessionId ? new Set([identity(sessionId), ...(progressOnly ? [] : scopedSessions.map(row => identity(row.id)))]) : null;
  const projections = durableRunRows(workspace, sessionIds, detailRunId, progressOnly, sessionId);
  const durable = projections.map(item => item.row);
  const runs = [...durable];
  for (const binding of progressOnly ? [] : externalBindings(workspace, scopedSessions)) {
    if (binding.engineTag) {
      if (durable.some(row => row.tag === binding.engineTag)) continue;
      const row = classicRunRow(workspace, binding.engineTag, 'external-engine', Boolean(sessionId && identity(sessionId) === identity(binding.session.id)));
      const task = readJson(path.join(workspace, `${EDA_RUNTIME_RELATIVE}/dsh`, binding.session.key, 'task/task.json'), {});
      const expected = task.definition?.sdcPolicy === 'adaptive' ? task.requirements?.period
        : task.requirements?.definition?.period ?? task.definition?.period;
      const config = row?.attempts ? readJson(path.join(engineRunsRoot(workspace), binding.engineTag, `attempt-${String(row.attempts).padStart(2,'0')}`, 'input/config.json'), {}) : {};
      const actual = config.CLOCK_PERIOD;
      const mismatch = Number.isFinite(expected) && Number.isFinite(actual) && expected !== actual;
      const criteria = mismatch ? [{criterion: 'frozen-clock', status: 'fail', detail: `External period ${actual} ns differs from the frozen ${expected} ns. An external pass cannot satisfy this task.`}] : [];
      if (row) runs.push({...row, sessionId: binding.session.id, title: binding.title || row.title, tag: binding.engineTag,
        state: mismatch ? 'failed' : row.verdictPassed === true ? 'external-unverified' : row.state,
        metrics: {...row.metrics, clockPeriod: Number.isFinite(actual) ? actual : null},
        lastError: mismatch ? criteria[0].detail : row.lastError,
        externalVerdict: {reported: row.verdictPassed === true ? 'pass' : row.verdictPassed === false ? 'fail' : null, criteria, path: row.attempts ? `attempt-${String(row.attempts).padStart(2,'0')}/verdict.json` : null},
        verdictPassed: null, summary: null, sessionStateDir: `${EDA_RUNTIME_RELATIVE}/dsh/${binding.session.key}`});
    } else {
      const row = externalProjectRow(workspace, binding);
      if (row) runs.push(row);
    }
  }
  // A durable run's engine evidence also lives under the classic runs root; the
  // durable row is authoritative for its own tag, so do not project it twice.
  const durableTags = new Set(runs.map(row => row.tag || row.id));
  const classicRoot = engineRunsRoot(workspace);
  if (!sessionIds && fs.existsSync(classicRoot)) {
    const candidates = [];
    for (const entry of fs.readdirSync(classicRoot, {withFileTypes: true})) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9_-]{1,60}$/.test(entry.name)) continue;
      if (durableTags.has(entry.name)) continue;
      const timestamp = /(?:^|[-_(\s])(\d{12,14})(?:$|[-_)\s])/.exec(entry.name)?.[1];
      const created = timestamp ? Number(timestamp) : 0;
      candidates.push({tag: entry.name, rank: Number.isFinite(created) && created > 0 ? created : (safeStat(path.join(classicRoot, entry.name))?.mtimeMs || 0)});
    }
    candidates.sort((a, b) => b.rank - a.rank);
    for (const candidate of candidates.slice(0, maxRuns)) {
      const row = classicRunRow(workspace, candidate.tag, 'classic');
      if (row) runs.push(row);
    }
  }
  // Deduplicate by run id: the same durable run may be visible from more than one
  // copied Session state while the engine evidence remains single. Keep the newest.
  const byId = new Map();
  for (const row of runs) {
    const previous = byId.get(row.id);
    if (!previous || String(row.updatedAt) > String(previous.updatedAt)) byId.set(row.id, row);
  }
  runs.length = 0;
  runs.push(...byId.values());
  runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const bounded = runs.slice(0, maxRuns);
  const owned = bounded.filter(row => sessionId && identity(row.sessionId) === identity(sessionId));
  const currentId = sessions.find(row => sessionId && identity(row.id) === identity(sessionId))?.currentRunId;
  const selected = detailRunId ? owned.find(row => row.id === detailRunId)
    : progressOnly ? owned.find(row => row.id === currentId) ?? owned[0] : owned[0];
  if (!progressOnly) attachLogTails(workspace, bounded, selected);
  if (selected) {
    const projection = projections.find(item => item.row === selected);
    if (projection) selected.executionTimeline = projection.projectTimeline(now);
    else if (!progressOnly && /^[A-Za-z0-9_-]{1,100}$/.test(selected.tag || '') && selected.source === 'external-engine') {
      selected.executionTimeline = projectExecutionTimeline({sessionDir:null, runDir:null,
        engineDir:path.join(classicRoot, selected.tag), runId:selected.id, live:false, now});
    }
    if (progressOnly && detailRunId === null) {
      selected.executionHistory = owned.filter(row => row !== selected).slice(0, 3)
        .flatMap(row => {
          const historical = projections.find(item => item.row === row)?.projectTimeline(now);
          return historical?.events.length ? [historical] : [];
        });
    }
  }
  const detailed = selected || bounded[0];
  for (const row of bounded) {
    if (progressOnly) break;
    if (detailRunId!==undefined && row!==detailed) continue;
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(row.tag || '')) continue;
    const attempt = newestAttempt(path.join(classicRoot, row.tag));
    row.engineering = engineeringEvidence(path.join(classicRoot,row.tag), attempt, row.reportFiles || []);
    if (row.engineering.power) row.power = {...row.power, ...row.engineering.power};
  }
  return {
    schemaVersion: CLIENT_STATE_SCHEMA,
    projection: true,
    authoritative: false,
    note: 'Read-only client view. The run evidence determines pass or failure.',
    updatedAt: new Date(now).toISOString(),
    pluginVersion,
    workspace,
    sessions,
    runs: progressOnly ? (selected ? [selected] : []) : bounded,
    totals: {runs: runs.length, shown: bounded.length, sessions: sessions.length},
  };
}

const projections = new Map();

export function stopClientRefresh(workspace) {
  clearTimeout(scheduled.get(workspace)?.timer);
  scheduled.delete(workspace);
  projections.get(workspace)?.close();
  projections.delete(workspace);
  refreshChains.delete(workspace);
  queuedRefresh.delete(workspace);
}

const refreshChains = new Map();
const queuedRefresh = new Map();
const scheduled = new Map();

export function writeClientState({workspace, pluginVersion}) {
  const state = buildClientState({workspace, pluginVersion});
  atomicJsonWrite(clientStateFile(workspace), state);
  return state;
}

/** Refresh now (serialized per workspace so two callers cannot interleave). */
export function refreshClientState({workspace, pluginVersion = PLUGIN_VERSION, log = null} = {}) {
  // A refresh requested after a completed stage must see its newly written receipt.
  // Coalesce concurrent callers into one follow-up scan after the in-flight scan.
  if (!projections.has(workspace)) projections.set(workspace, createWorkbenchProjection());
  const projection = projections.get(workspace);
  if(refreshChains.has(workspace)){
    if(!queuedRefresh.has(workspace)){
      queuedRefresh.set(workspace,refreshChains.get(workspace).then(()=>{
        if (projections.get(workspace) !== projection) return null;
        queuedRefresh.delete(workspace);
        return refreshClientState({workspace,pluginVersion,log});
      }));
    }
    return queuedRefresh.get(workspace);
  }
  const next=projection.refresh(workspace, pluginVersion).catch(error=>{
    log?.('[client-state] refresh failed: '+error.message);
    return null;
  }).finally(()=>{
    if (refreshChains.get(workspace) === next) refreshChains.delete(workspace);
  });
  refreshChains.set(workspace,next);
  return next;
}

/** Debounced refresh for tool-call hot paths; never blocks the tool result. */
export function scheduleClientStateRefresh({workspace, pluginVersion = PLUGIN_VERSION, log = null, delay = 300} = {}) {
  if (!workspace) return;
  const existing = scheduled.get(workspace);
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    scheduled.delete(workspace);
    void refreshClientState({workspace, pluginVersion, log});
  }, delay);
  timer.unref?.();
  scheduled.set(workspace, {timer});
}
