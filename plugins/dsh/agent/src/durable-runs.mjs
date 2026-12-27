import fs from 'node:fs';
import path from 'node:path';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {sessionIdentity} from '../../shared/session-id.cjs';
import {authoritativePassed} from '../../shared/result-state.mjs';
import {dshRuntimeRoot, readJson} from './state.mjs';
import {pidAlive, HEARTBEAT_STALE_MS} from './runs.mjs';

function taskUsage(sessionDir, run, agentMetricsByVersion, progressOnly) {
  const version = Number(
    String(run.begin?.taskCost?.directory ?? '').match(/[/\\]v([1-9]\d*)$/)?.[1],
  );
  if (!progressOnly && Number.isSafeInteger(version) && !agentMetricsByVersion.has(version)) {
    let usage = null;
    try {
      const {tokenUsage, modelCalls} = costBudget(path.join(sessionDir, 'task'), {version});
      usage = {tokenUsage, modelCalls: modelCalls || null};
    } catch {
      /* Keep the other evidence visible. */
    }
    agentMetricsByVersion.set(version, usage);
  }
  return agentMetricsByVersion.get(version);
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
    if (!fs.existsSync(runsDir)) continue;
    const agentMetricsByVersion = new Map();
    const directories = [runsDir, path.join(runsDir, '_archived-cancelled-runs')].filter((dir) =>
      fs.existsSync(dir),
    );
    for (const parent of directories)
      for (const runEntry of fs.readdirSync(parent, {withFileTypes: true})) {
        if (!runEntry.isDirectory() || !/^run-[A-Za-z0-9-]{1,80}$/.test(runEntry.name)) continue;
        if (progressOnly && detailRunId && runEntry.name !== detailRunId) continue;
        const dir = path.join(parent, runEntry.name);
        const run = readJson(path.join(dir, 'run.json'), null);
        const state = readJson(path.join(dir, 'state.json'), null);
        const heartbeat = readJson(path.join(dir, 'heartbeat.json'), null);
        if (!run) continue;
        const includeDetails =
          !progressOnly && (detailRunId == null || runEntry.name === detailRunId);
        const tag = run.tag || state?.tag || runEntry.name;
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(tag)) continue;
        const usage = taskUsage(sessionDir, run, agentMetricsByVersion, progressOnly);
        yield {
          dir,
          runId: runEntry.name,
          run,
          state,
          heartbeat,
          tag,
          includeDetails,
          session,
          sessionDir,
          sessionName: sessionEntry.name,
          usage,
        };
      }
  }
}

export function hasVerifierVerdict(verdict) {
  return typeof verdict?.passed === 'boolean' || typeof verdict?.result_status === 'string';
}

const terminal = new Set(['completed', 'failed', 'cancelled', 'closed', 'interrupted']);

export function durableStatus({heartbeat, state, run}, verdict) {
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
