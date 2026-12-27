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
function* runNames(parent, selected) {
  if (selected) {
    if (typeof selected !== 'string' || !runName.test(selected)) return;
    const dir = path.join(parent, selected);
    if (!fs.lstatSync(dir, {throwIfNoEntry: false})?.isDirectory()) return;
    // Keep exact ID matching on case-insensitive volumes as well.
    try {
      if (path.basename(fs.realpathSync.native(dir)) === selected) yield selected;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return;
  }
  for (const entry of fs.readdirSync(parent, {withFileTypes: true}))
    if (entry.isDirectory() && runName.test(entry.name)) yield entry.name;
}

// Keep filesystem paths in the Host. A session owns its own task-version cache.
export function* durableRuns(workspace, sessionIds, detailRunId, progressOnly) {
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
    for (const parent of directories)
      for (const runId of runNames(parent, progressOnly && detailRunId)) {
        const dir = path.join(parent, runId);
        const run = readJson(path.join(dir, 'run.json'), null);
        const state = readJson(path.join(dir, 'state.json'), null);
        if (!run) continue;
        const includeDetails = !progressOnly && (detailRunId == null || runId === detailRunId);
        const tag = run.tag || state?.tag || runId;
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(tag)) continue;
        yield {
          dir,
          runId,
          run,
          state,
          tag,
          includeDetails,
          session,
          sessionDir,
          sessionName: sessionEntry.name,
          agentMetricsByVersion,
        };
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
