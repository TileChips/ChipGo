import crypto from 'node:crypto';
import path from 'node:path';
import {flowStages} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {artifactReference} from '../session-artifacts.mjs';
import {progressVersion} from '../run-progress.mjs';
import {costBudget} from '@chipgo/core/policy/cost-budget';

export function executionSummary(session, active, args, defaultTimeout) {
  const task = session.task();
  const state = active?.state?.engineState;
  const begin = active?.run?.begin;
  const selection = state?.model_decision?.decision;
  const stage =
    args.name ??
    (selection?.action === 'stage'
      ? selection.stage
      : selection?.action === 'verify'
        ? 'verify'
        : null) ??
    (active?.state?.status === 'running' ? state?.phase : null) ??
    flowStages[state?.physical_stage_index ?? 0] ??
    'verify';
  const profile = begin?.flowProfile;
  const names = stage === 'verify' ? [profile?.verifier] : (profile?.stages?.[stage] ?? []);
  const specs = []
    .concat(names)
    .map((name) => profile?.adapters?.[name])
    .filter(Boolean);
  const cost = costBudget(session.taskDir, task);
  const remaining = ['signoff', 'verify'].includes(stage) ? cost.remaining : cost.workRemaining;
  const stageSeconds = args.timeout ?? begin?.timeout ?? defaultTimeout;
  const caps = {stage_timeout: stageSeconds};
  if (remaining.wallSeconds != null) caps.project_wall = remaining.wallSeconds;
  if (remaining.edaCoreHours != null)
    caps.core_hours =
      (remaining.edaCoreHours * 3600) / Math.max(1, ...specs.map((s) => s.cores ?? 1));
  const [limitingConstraint, effectiveSeconds] = Object.entries(caps).sort(
    (a, b) => a[1] - b[1],
  )[0];
  const drive = active?.paths?.dir
    ? readJson(path.join(active.paths.dir, 'reviewed-drive.json'))
    : null;
  const pending = ['running', 'starting', 'cancelling'].includes(active?.state?.status);
  const revision = active
    ? crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            progressVersion(active.runId, state),
            active.state?.status,
            active.state?.actionId,
            state?.model_decision?.review_request_id,
            state?.model_decision?.model_step,
            state?.model_decision?.used,
          ]),
        )
        .digest('hex')
        .slice(0, 16)
    : null;
  const directory = Number.isInteger(state?.attempt)
    ? 'attempt-' + String(state.attempt).padStart(2, '0') + '/'
    : null;
  const latest =
    state?.stage_failure?.report ??
    (directory
      ? state.current_verdict
        ? directory + 'verdict.json'
        : state.checkpoint?.stage
          ? directory + state.checkpoint.stage + '-execution.json'
          : directory + 'input-lock.json'
      : null);
  return {
    stateVersion: revision,
    stage,
    activeOperationId: pending ? (drive?.operationId ?? null) : null,
    activeActionId: active?.state?.actionId ?? null,
    blocker: state?.stage_failure?.category ?? null,
    evidence: latest ? artifactReference(latest, active.run.tag) : null,
    nextActions: pending ? ['eda_operation', 'eda_status'] : (state?.next_actions ?? []),
    budget: {
      stageSeconds,
      minimumSeconds: Math.max(0, ...specs.map((s) => s.minimumSeconds ?? 0)),
      projectDeadlineMs:
        cost.limits.wallSeconds != null ? cost.startedAt + cost.limits.wallSeconds * 1000 : null,
      remainingWallSeconds: remaining.wallSeconds ?? null,
      remainingCoreHours: remaining.edaCoreHours ?? null,
      effectiveSeconds,
      limitingConstraint,
    },
  };
}
