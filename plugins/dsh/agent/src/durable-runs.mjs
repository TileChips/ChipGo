import fs from 'node:fs';
import path from 'node:path';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {sessionIdentity} from '../../shared/session-id.cjs';
import {authoritativePassed} from '../../shared/result-state.mjs';
import {dshRuntimeRoot, readJson} from './state.mjs';
import {pidAlive, HEARTBEAT_STALE_MS} from './runs.mjs';

// Only projected rows should open the cost ledger. The cache lives for one
// projection and belongs to one session, including its archived runs.
export function taskUsage({sessionDir, run, agentMetricsByVersion}) {
  const version = Number(
    String(run.begin?.taskCost?.directory ?? '').match(/[/\\]v([1-9]\d*)$/)?.[1],
  );
  if (!Number.isSafeInteger(version)) return null;
  if (!agentMetricsByVersion.has(version)) {
    let usage = null;
    try {
      const {tokenUsage, modelCalls} = costBudget(path.join(sessionDir, 'task'), {version});
      usage = {tokenUsage, modelCalls: modelCalls || null};
    } catch {
      /* Keep other run results visible. */
    }
    agentMetricsByVersion.set(version, usage);
  }
  return agentMetricsByVersion.get(version);
}

const runName = /^run-[A-Za-z0-9-]{1,80}$/;

// Polling a single run must not enumerate a large active or archived history.
function runNames(parent, selected) {
  if (selected) {
    if (typeof selected !== 'string' || !runName.test(selected)) return [];
    const dir = path.join(parent, selected);
    if (!fs.lstatSync(dir, {throwIfNoEntry: false})?.isDirectory()) return [];
    // Keep exact ID matching on case-insensitive volumes as well.
    try {
      if (path.basename(fs.realpathSync.native(dir)) === selected) return [selected];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return [];
  }
  return fs
    .readdirSync(parent, {withFileTypes: true})
    .filter((entry) => entry.isDirectory() && runName.test(entry.name))
    .map((entry) => entry.name);
}

// Retain only ordering fields for inactive history. Never cache full run
// data, status, task settings, reports or decisions across API requests.
const headers = new Map();
const MAX_HEADERS = 2048;

function fileIdentity(file) {
  let stat;
  try {
    stat = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  } catch {
    // Permission changes or a concurrent move invalidate the cached header.
    return null;
  }
  if (!stat?.isFile()) return null;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function readRecord(dir, runId) {
  const run = readJson(path.join(dir, 'run.json'), null);
  if (!run) return null;
  const state = readJson(path.join(dir, 'state.json'), null);
  const tag = run.tag || state?.tag || runId;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(tag)) return null;
  return {
    run,
    state,
    tag,
    updatedAt: state?.updatedAt || run.createdAt || new Date(0).toISOString(),
  };
}

function historyEntry(dir, runId) {
  const runKey = fileIdentity(path.join(dir, 'run.json'));
  const stateKey = fileIdentity(path.join(dir, 'state.json'));
  if (!runKey || !stateKey) return readRecord(dir, runId);
  const cached = headers.get(dir);
  if (cached?.runKey === runKey && cached.stateKey === stateKey) return cached;
  const record = readRecord(dir, runId);
  if (
    record &&
    typeof record.updatedAt === 'string' &&
    record.updatedAt.length <= 64 &&
    typeof record.tag === 'string'
  ) {
    if (headers.size >= MAX_HEADERS) headers.delete(headers.keys().next().value);
    headers.set(dir, {runKey, stateKey, tag: record.tag, updatedAt: record.updatedAt});
  }
  return record;
}

// A visible row always gets fresh run data. A concurrent replacement must
// not bind one run's artifacts to a different run's metadata.
export function loadDurableRun(entry) {
  if (entry.run) return entry;
  const record = readRecord(entry.dir, entry.runId);
  if (!record || record.tag !== entry.tag) return null;
  return {...entry, ...record};
}

// Keep filesystem paths in the Host. A session owns its own task-version cache.
export function* durableRuns(workspace, sessionIds, detailRunId, progressOnly, maxRuns = Infinity) {
  const runtime = dshRuntimeRoot(workspace);
  if (!fs.existsSync(runtime)) return;
  for (const sessionEntry of fs.readdirSync(runtime, {withFileTypes: true})) {
    if (!sessionEntry.isDirectory()) continue;
    const sessionDir = path.join(runtime, sessionEntry.name);
    const session = readJson(path.join(sessionDir, 'session.json'), null);
    if (sessionIds && !sessionIds.has(sessionIdentity(session?.sessionId || sessionEntry.name)))
      continue;
    const runsDir = path.join(sessionDir, 'runs');
    if (!fs.lstatSync(runsDir, {throwIfNoEntry: false})?.isDirectory()) continue;
    const agentMetricsByVersion = new Map();
    const archive = path.join(runsDir, '_archived-cancelled-runs');
    const directories = [runsDir];
    if (fs.lstatSync(archive, {throwIfNoEntry: false})?.isDirectory()) directories.push(archive);
    for (const parent of directories) {
      const names = runNames(parent, progressOnly && detailRunId);
      // A directory that fits on one page needs no separate metadata pass.
      const lookup = !progressOnly && names.length > maxRuns ? historyEntry : readRecord;
      for (const runId of names) {
        const dir = path.join(parent, runId);
        const entry = lookup(dir, runId);
        if (!entry) continue;
        const includeDetails = !progressOnly && (detailRunId == null || runId === detailRunId);
        yield {
          dir,
          runId,
          ...entry,
          includeDetails,
          session,
          sessionDir,
          sessionName: sessionEntry.name,
          agentMetricsByVersion,
        };
      }
    }
  }
}

export function hasVerifierVerdict(verdict) {
  return typeof verdict?.passed === 'boolean' || typeof verdict?.result_status === 'string';
}

const terminal = new Set(['completed', 'failed', 'cancelled', 'closed', 'interrupted']);

export function durableStatus({dir, state, run}, verdict) {
  // Only displayed rows need liveness. Ordering uses state.updatedAt or run.createdAt.
  const heartbeat = readJson(path.join(dir, 'heartbeat.json'), null);
  const heartbeatAt =
    Number(heartbeat?.at) ||
    Date.parse(state?.updatedAt || '') ||
    Date.parse(run.createdAt || '') ||
    0;
  const recordedStatus = state?.status || 'starting';
  const authoritativeVerdict = hasVerifierVerdict(verdict);
  const runStatus =
    authoritativeVerdict && terminal.has(recordedStatus)
      ? authoritativePassed(verdict, null) === true
        ? 'completed'
        : 'failed'
      : recordedStatus;
  const live =
    !terminal.has(runStatus) &&
    heartbeatAt > 0 &&
    Date.now() - heartbeatAt <= HEARTBEAT_STALE_MS() &&
    pidAlive(Number(heartbeat?.pid));
  return {heartbeatAt, runStatus, live};
}
