import fs from 'node:fs';
import definition from '../../../../engine/chipgo_engine/flow-stages.json' with {type: 'json'};
import path from 'node:path';
import {executionOutcome} from './execution-outcome.mjs';
import {timelineMetrics} from '../../shared/execution-metrics.mjs';

const LIMIT = 480;
const MAX_RECEIPT = 2 * 1024 * 1024;
const ACTIONS = new Set(['begin','functional','stage','advance','autopilot','verify','review','route_probe','restart','repair','power','close','terminate']);
export const EXECUTION_STAGES = ['functional',...definition.stages,'verify'];
const STAGES = new Set(EXECUTION_STAGES);
const REQUEST = /^req-[\w-]{1,100}$/;
const OPERATION = /^op-[a-f0-9]{64}$/;
const time = value => typeof value === 'number' ? (Number.isFinite(value) && value > 0 ? value : null)
  : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const number = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const short = value => typeof value === 'string' ? value.trim().slice(0, 400) || null : null;
const STAGE_ALIASES = new Map([['independent_verify','verify'],['global_route','route'],['detailed_route','route'],
  ['input','input'],['failure','failure']]);
const stageKey = value => STAGES.has(value) ? value : STAGE_ALIASES.get(value) ?? null;
const statusOf = value => ['succeeded','failed','blocked','running'].includes(value) ? value : 'unknown';
const recordedStatus = result => ['failed','error'].includes(result?.status) ? 'failed' : executionOutcome(result);
const entries = (dir, options) => {
  try { return fs.readdirSync(dir, options); } catch { return []; }
};
function json(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= MAX_RECEIPT) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  return null;
}

function recentEvents(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return [];
    const length = Math.min(stat.size, MAX_RECEIPT);
    const buffer = Buffer.alloc(length);
    const count = fs.readSync(fd, buffer, 0, length, stat.size - length);
    const lines = buffer.subarray(0, count).toString('utf8').split('\n');
    return lines.slice(stat.size > length ? 1 : 0).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch { return []; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function resolveReportPath(engineDir, relative) {
  if (typeof relative !== 'string' || !/^attempt-\d+\/[\w./-]+$/.test(relative) ||
    relative.split('/').some(segment => !segment || segment === '.' || segment === '..')) return null;
  try {
    const root = fs.realpathSync(engineDir);
    const target = fs.realpathSync(path.join(engineDir, relative));
    const local = path.relative(root, target);
    if (local && !path.isAbsolute(local) && !local.startsWith('..') && fs.statSync(target).isFile()) return relative;
  } catch {}
  return null;
}

function recordTime(engineDir, relative) {
  if (!resolveReportPath(engineDir, relative)) return null;
  try { return time(fs.statSync(path.join(engineDir, relative)).mtimeMs); } catch { return null; }
}

function checkpointEvents(engineDir, dir, attempt, covered) {
  const relative = dir + '/checkpoint-reuse.json';
  const receipt = json(path.join(engineDir, relative));
  const sourceAttempt = number(receipt?.source_attempt);
  const boundary = receipt?.review_phase ?? (receipt?.stage === 'global_route' ? 'cts' : stageKey(receipt?.stage));
  if (!sourceAttempt || !boundary) return [];
  // File mtimes change on import. A reused stage's own start belongs to the
  // source attempt, so reserve the stage even when the reuse time is unknown.
  const startedAt = time(receipt.reused_at_ms);
  return EXECUTION_STAGES.filter(stage => !covered.has(attempt + '/' + stage) &&
    (stage === boundary || Object.hasOwn(receipt.files ?? {}, stage + '-execution.json'))).map(stage => ({
    id: relative + '#' + stage, kind:'reuse', action:'reuse', stage, attempt, sourceAttempt,
    startedAt, endedAt:startedAt, status:'reused', evidencePath:relative,
  }));
}

function legacyClockTree(engineDir, dir, route) {
  if (!route?.endedAt) return null;
  const relative = dir + '/stages/04-clock-tree/execution.json';
  const receipt = json(path.join(engineDir, relative));
  if (receipt?.stage !== 'cts' || receipt.status !== 'completed' || receipt.time_scope !== 'tool_substeps') return null;
  const manifest = json(path.join(engineDir, dir, 'stages/04-clock-tree/manifest.json'));
  const substep = receipt.tool_commands?.[0];
  if (receipt.tool_commands?.length !== 1 || substep?.stage !== '4_1_cts' ||
    !Number.isFinite(substep.seconds) || substep.seconds <= 0) return null;
  const artifact = manifest?.files?.['outputs/logs/4_1_cts.json']?.source;
  if (typeof artifact !== 'string' || !artifact.endsWith('/4_1_cts.json')) return null;
  const endedAt = recordTime(engineDir, dir + '/' + artifact);
  const startedAt = endedAt - substep.seconds * 1000;
  if (endedAt === null || startedAt < route.startedAt || endedAt > route.endedAt) return null;
  return {id:relative, kind:'stage', action:'stage', stage:'cts', attempt:route.attempt, startedAt, endedAt,
    status:'succeeded', timingSource:'tool-artifact', evidencePath:relative};
}

export function executionDecision(receipt) {
  const action = receipt?.decision?.action;
  if (!['stage','continue','power','verify','restart','route_probe','repair','inspect','finish','terminate'].includes(action)) return null;
  return {action, stage:stageKey(receipt.decision.stage), reason:short(receipt.decision.reason), phase:short(receipt.phase)};
}

function operationLinks(sessionDir, runId) {
  const links = new Map();
  if (!sessionDir) return links;
  const root = path.join(sessionDir, 'operations');
  // Visit the operation directories once for this selected run.
  for (const entry of entries(root, {withFileTypes:true})) {
    if (!entry.isDirectory() || !OPERATION.test(entry.name)) continue;
    const record = json(path.join(root, entry.name, 'operation.json'));
    if (!record || record.id !== entry.name || !Array.isArray(record.links)) continue;
    for (const link of record.links) if (link?.runId === runId && REQUEST.test(link.requestId || '')) {
      links.set(link.requestId, {operationId:record.id, callId:short(record.callId)});
    }
  }
  return links;
}

/** Project immutable receipts. Live state may supply an open interval, never a guessed end. */
function appendStageReceipts({engineDir, state, nowActive, covered, rows}) {
  // Older or imported runs may only have stage receipts. A duration without
  // a recorded start cannot place a stage on the elapsed-time axis.
  const attempts = entries(engineDir, {withFileTypes:true}).filter(entry => entry.isDirectory() && /^attempt-\d+$/.test(entry.name))
    .map(entry => ({dir:entry.name, attempt:Number(entry.name.slice(8))})).sort((a,b) => b.attempt - a.attempt).slice(0, 16);
  for (const {dir, attempt} of attempts) {
    for (const reused of checkpointEvents(engineDir, dir, attempt, covered)) {
      rows.push(reused);
      covered.add(attempt + '/' + reused.stage);
    }
    for (const stage of EXECUTION_STAGES) {
      if (covered.has(attempt + '/' + stage)) continue;
      const rel = dir + '/' + stage + '-execution.json';
      const file = path.join(engineDir, rel);
      const receipt = json(file);
      if (!receipt) continue;
      const running = receipt.status === 'running';
      const seconds = !running && Number.isFinite(receipt.seconds) && receipt.seconds >= 0 ? receipt.seconds : null;
      const start = time(receipt.started_at_ms ?? receipt.started_at);
      const status = running ? (nowActive && attempt === Number(state.engineState?.attempt) ? 'running' : 'unknown')
        : statusOf(recordedStatus(receipt));
      rows.push({id:rel, kind:'stage', action:'stage', stage, attempt, startedAt:start,
        endedAt:start === null || seconds === null ? null : start + seconds * 1000, status, decision:null,
        reason:short(receipt.error ?? receipt.failure_category), metrics:timelineMetrics(receipt),
        evidencePath:resolveReportPath(engineDir, rel), operationId:null, callId:null});
      covered.add(attempt + '/' + stage);
    }
    if (!covered.has(attempt + '/cts')) {
      const route = rows.find(row => row.attempt === attempt && row.stage === 'route' && row.kind === 'stage');
      const cts = legacyClockTree(engineDir, dir, route);
      if (cts) rows.push(cts);
    }
  }
}

function boundTimeline(rows, {state, runId, now, requestCount}) {
  const runStart = time(state?.startedAt);
  const runEnd = time(state?.completedAt);
  const inRun = row => row.startedAt !== null && (runStart === null || row.startedAt >= runStart) &&
    (runEnd === null || (row.endedAt ?? row.startedAt) <= runEnd);
  const attemptStarts = new Map();
  for (const row of rows) {
    if (row.kind === 'reuse' || !row.attempt || !inRun(row)) continue;
    const previous = attemptStarts.get(row.attempt);
    if (previous === undefined || row.startedAt < previous) attemptStarts.set(row.attempt, row.startedAt);
  }
  const timed = [], untimed = [];
  for (const row of rows) {
    // For legacy checkpoints place a zero-width marker at the first recorded
    // event of this attempt. Never stretch an attempt to a file copy date.
    if (row.kind === 'reuse' && !inRun(row) && attemptStarts.has(row.attempt)) {
      row.startedAt = row.endedAt = attemptStarts.get(row.attempt);
      row.timingSource = 'attempt-start';
    }
    if (inRun(row)) timed.push(row);
    else untimed.push({...row, startedAt:null, endedAt:null});
  }
  timed.sort((a,b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const bounded = timed.slice(-LIMIT);
  return {
    schemaVersion:1, runId, sampledAt:now,
    truncated:rows.length > LIMIT || requestCount === LIMIT,
    latestDecision:bounded.findLast(row => row.decision)?.decision ?? executionDecision(state?.engineState?.model_decision),
    events:bounded,
    untimedEvents:untimed.slice(0,LIMIT-bounded.length),
  };
}

function eventReceipt(engineDir, {attempt, stage, kind, result, observed, action, start, finish, running}) {
  const folder = attempt ? 'attempt-' + String(attempt).padStart(2, '0') : '';
  const stageReceipt = folder && stage && kind === 'stage' ? folder + '/' + stage + '-execution.json' : null;
  const refs = Array.isArray(result?.evidence) ? result.evidence : Array.isArray(observed?.evidence) ? observed.evidence : [];
  const relative = [observed?.receipt, result?.probe?.evidence?.path, stageReceipt,
    ...(action === 'verify' && folder ? [folder + '/verdict.json'] : []),
    ...refs.slice(0, 8).map(ref => typeof ref === 'string' ? ref : ref?.path)]
    .map(ref => resolveReportPath(engineDir, ref)).find(Boolean) ?? null;
  const receipt = stageReceipt && relative === stageReceipt ? json(path.join(engineDir, relative)) : null;
  const stageStart = time(receipt?.started_at_ms);
  // Coordinator actions include bridge overhead. Prefer the tool's own
  // timing where a matching, measured stage receipt exists.
  const fromReceipt = stageStart !== null && stageStart >= start - 1000 &&
    (finish === null || stageStart <= finish);
  const eventStart = fromReceipt ? stageStart : start;
  const eventEnd = fromReceipt && !running && Number.isFinite(receipt.seconds) && receipt.seconds >= 0
    ? eventStart + receipt.seconds * 1000 : finish;
  return {relative, receipt, eventStart, eventEnd};
}

function sampleStage({activeAdvance, currentStage, request, result, sample, observed, running, state, rows}) {
  const action = activeAdvance ? 'stage' : sample?.action ?? result?.executed?.action ?? request.action;
  const phase = sample?.stage ?? result?.executed?.arguments?.name ?? request.arguments?.name ?? request.arguments?.phase;
  let stage = activeAdvance ? stageKey(currentStage) : stageKey(phase ?? (action === 'stage' ? observed?.stage : null)) ??
    (['verify','power','functional','route_probe'].includes(action) ? stageKey(action === 'route_probe' ? 'route' : action === 'power' ? 'signoff' : action) : null);
  const attempt = number(sample?.attempt ?? observed?.attempt ?? result?.state?.attempt ?? result?.attempt) ??
    (running ? number(state?.engineState?.attempt) : null);
  if (stage === 'failure') stage = rows.findLast(row => row.attempt === attempt && row.kind === 'stage' && row.status === 'failed')?.stage ?? stage;
  return {action,stage,attempt};
}

function sampleStatus(sample, request, response, result, running) {
  const status = sample?.failureClass === 'blocked' ? 'blocked' : sample?.failureClass ? 'failed' :
    response?.id === request.id && !(sample && request.action === 'autopilot')
      ? statusOf(response.ok ? recordedStatus(result) : response.executionStatus ?? 'failed')
      : sample ? 'succeeded' : running ? 'running' : 'unknown';
  return status;
}

export function projectExecutionTimeline({sessionDir, runDir, engineDir, runId, state, live, currentStage, stageStartedAt, now = Date.now()}) {
  const events = (runDir ? recentEvents(path.join(runDir, 'evaluation-events.jsonl')) : []).filter(row =>
    row?.runId === runId && ['executor-action','executor-decision'].includes(row.kind) && ACTIONS.has(row.action) && time(row.startedAt));
  const requestFiles = (runDir ? entries(path.join(runDir, 'requests')) : [])
    .filter(name => /^\d+-req-[\w-]+\.json$/.test(name)).sort().slice(-LIMIT);
  const links = operationLinks(sessionDir, runId);
  const recorded = new Map();
  for (const row of events.slice(-LIMIT)) {
    const old = recorded.get(row.requestId) || [];
    old.push(row);
    recorded.set(row.requestId, old);
  }
  const nowActive = live && ['running','cancelling'].includes(state?.status);
  const rows = [];
  const covered = new Set();
  for (const file of requestFiles) {
    const request = json(path.join(runDir, 'requests', file));
    if (!request || !REQUEST.test(request.id) || !ACTIONS.has(request.action)) continue;
    const response = json(path.join(runDir, 'responses', request.id + '.json'));
    const result = response?.id === request.id ? response.result : null;
    const samples = recorded.get(request.id) || [];
    const running = nowActive && state.actionId === request.id && response?.id !== request.id;
    if (!samples.length || running && request.action === 'autopilot') samples.push(null);
    const liveAdvance = running && currentStage && ['advance','autopilot'].includes(request.action);
    recorded.delete(request.id);
    for (const [index, sample] of samples.entries()) {
      const observed = result?.result ?? result;
      const review = request.action === 'review';
      const decision = review && response?.ok === true ? executionDecision(result) : null;
      const activeAdvance = !sample && liveAdvance;
      const {action, stage, attempt} = sampleStage({activeAdvance, currentStage, request, result, sample, observed, running, state, rows});
      const start = time(sample?.startedAt) ?? (activeAdvance ? time(stageStartedAt) : null) ??
        (running ? time(state.actionStarted) : null) ?? time(request.at);
      if (start === null) continue;
      const measured = Number.isFinite(sample?.seconds) && sample.seconds >= 0 ? start + sample.seconds * 1000 : null;
      const finish = measured ?? (response?.id === request.id ? time(response.at) : null);
      const status = sampleStatus(sample, request, response, result, running);
      const kind = review ? 'decision' : action === 'route_probe' ? 'probe' : action === 'restart' || action === 'repair' ? 'repair'
        : stage && ['stage','verify','functional'].includes(action) ? 'stage' : 'operation';
      const {relative, receipt, eventStart, eventEnd} = eventReceipt(engineDir, {
        attempt, stage, kind, result, observed, action, start, finish, running,
      });
      if (kind === 'stage' && attempt) covered.add(attempt + '/' + stage);
      const link = links.get(request.id);
      const verdict = action === 'verify' ? observed?.result_status : null;
      rows.push({id:request.id + '/' + index, requestId:request.id, kind, action, stage, attempt,
        startedAt:eventStart, endedAt:eventEnd === null ? null : Math.max(eventStart, eventEnd), status, decision,
        ...(['PASS','PASS_WITH_LIMITATIONS','FAIL','INCOMPLETE'].includes(verdict) ? {verdict} : {}),
        reason:decision?.reason ?? short(response?.error ?? sample?.failureCategory ?? observed?.error ??
          (kind === 'repair' ? request.arguments?.reason : null)),
        metrics:timelineMetrics(observed, result, receipt), evidencePath:relative,
        operationId:link?.operationId ?? null, callId:link?.callId ?? null,
      });
    }
  }
  appendStageReceipts({engineDir, state, nowActive, covered, rows});
  return boundTimeline(rows, {state, runId, now, requestCount:requestFiles.length});
}
