import {checked} from '../contracts/index.mjs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {supportsOptimization} from '../../harness/optimization-binding.mjs';
import {confirmedFlow} from '../../harness/flow-profiles.mjs';
import {confined} from '../../harness/project.mjs';
import {costConfig} from '../../harness/cost-budget.mjs';
import {currentRun, readRun, startRun} from '../../dsh-shell/eda/runs.mjs';
import {previewOptimization} from '../../dsh-shell/eda/optimization-plan.mjs';
import {readJson} from '../../dsh-shell/eda/state.mjs';
import {adapterMemory, sshResources} from '../../dsh-shell/eda/preflight.mjs';
import {operationContext} from '../../dsh-shell/eda/tool-operations.mjs';
import {confirmPhysicalRerun} from '../../dsh-shell/eda/tool-registration.mjs';
import {event, hash} from '../state/database.mjs';
import {validate} from './evidence.mjs';

export async function fork({core, exec, s, h, p, checkpointStage}, probeResources, pluginSha) {
  const {session, ctx, scope} = core;
  const task = core.task(),
    sourceRun = readRun(session, s.runId),
    active = currentRun(session);
  const flow = confirmedFlow(session.taskDir, task);
  const dir = validate(session, s);
  const review = readJson(path.join(dir, 'model-decision.json'));
  const reviewedFailure =
    s.failure?.category === 'independent_acceptance_failed' &&
    review?.phase === 'failure' &&
    review.source === 'model' &&
    review.decision?.action === 'terminate' &&
    review.attempt === s.attempt;
  const sealed =
    (sourceRun.state.status === 'completed' && s.accepted) ||
    (sourceRun.state.status === 'failed' &&
      review?.source === 'model' &&
      review?.decision?.action === 'terminate' &&
      review?.attempt === s.attempt) ||
    (sourceRun.state.status === 'cancelled' &&
      reviewedFailure &&
      (!sourceRun.run.begin?.flowProfile?.sshTarget ||
        readJson(path.join(dir, '../ssh-status.json'))?.state === 'cancel_confirmed'));
  if (
    !supportsOptimization(flow) ||
    (flow.adapters && sourceRun.run.begin?.flowProfile?.digest !== flow.digest) ||
    !sourceRun.run.begin?.model_supervised ||
    sourceRun.run.begin.verificationPolicy !== 'physical-signoff' ||
    sourceRun.run.tag !== s.tag ||
    !sealed ||
    sourceRun.live ||
    active?.live ||
    active?.state?.action ||
    (!s.accepted && !s.failure)
  )
    throw Error('Seal the supervised physical run with a final evidence review before branching');
  const root = path.dirname(validate(session, s));
  const branch = {
    remote: flow.runtime === 'ssh',
    engine: path.join(session.workspace, 'desktop/eda'),
  };
  const preview = () =>
    previewOptimization(
      {
        root,
        branch,
        attempt: s.attempt,
        runId: s.runId,
        sessionDir: session.dir,
        workspace: session.workspace,
      },
      h.changes,
      h.cause,
      {checkpointStage},
    );
  const plan = preview(),
    begin = sourceRun.run.begin;
  if (
    plan.checkpoint &&
    !s.evidence.some(
      (e) =>
        e.path === 'checkpoints/' + plan.checkpoint.stage + '.json' &&
        e.sha === plan.checkpoint.sha256,
    )
  )
    throw Error('Checkpoint not part of snapshot');
  const minimum = begin.harness?.resource_admission?.requiredMiB ?? 16384;
  const resources = branch.remote
    ? await sshResources(flow.sshTarget, minimum)
    : flow.adapters
      ? await adapterMemory(minimum, {flow, session, probe: probeResources, signal: exec.signal})
      : await probeResources(session, {minimum_memory_mib: minimum}, exec.signal);
  if (!resources?.admission?.ready) throw Error('Resource admission failed');
  await confirmPhysicalRerun(ctx, exec, session, task, {
    run: s.runId,
    attempt: s.attempt,
    changes: h.changes,
    reason: h.cause,
  });
  exec.signal.throwIfAborted();
  core.task();
  if (preview().revision !== plan.revision || currentRun(session)?.runId !== active.runId)
    throw Error('Stale branch');
  const budget = core.budget(),
    op = operationContext.getStore();
  if (
    !op?.id ||
    !budget.attempts.remaining ||
    Object.values(budget.cost.workRemaining).some((v) => v === 0)
  )
    throw Error('Operation or budget unavailable');
  // A late report cannot authorize another identical physical attempt.
  const key = hash([scope, s.runId, s.attempt, s.config, h.changes]),
    tag = 'dsh-' + Date.now() + '-' + randomBytes(3).toString('hex');
  const checkpoint = plan.checkpoint && {
    baseline_attempt: s.attempt,
    checkpoint_stage: plan.checkpoint.stage,
  };
  const cmd = {
    tag,
    base: s.id,
    round: h.round ?? s.id,
    hypothesis: h.id,
    changes: h.changes,
    checkpoint,
    operationId: op.id,
    revision: p.revision,
    status: 'pending',
  };
  checked('experiment', cmd);
  // The session owns one active run. Its full work budget is reserved until a receipt closes it.
  const reserve = {...budget.cost.workRemaining, physical: 1, attempts: 1, memoryMiB: minimum};
  const limits = {
    ...reserve,
    attempts: budget.attempts.remaining,
    memoryMiB: resources.admission.availableMiB ?? minimum,
  };
  await core.db.commit(
    [
      event('outbox', cmd, key),
      event('experiment', cmd, key),
      event('pointer', {value: s.id}, 'experimentBase'),
      event('reservation', reserve, key),
      event('pointer', {value: p.revision + 1}, 'revision'),
    ],
    {
      unique: key,
      active: p.active,
      revision: p.revision,
      baselineRevision: p.baselineRevision ?? null,
      reserve,
      limits,
    },
  );
  // No automatic retry after this point. The durable operation links reconcile
  // an interrupted start, even when the Host never received its response.
  const input = confined(root, 'admitted-input');
  const result = await startRun(session, {
    tag,
    projectFolder: session.projectOrThrow().root,
    designInputDir: input,
    stage: {enabled: true, sourceDir: input},
    signal: exec.signal,
    begin: {
      ...begin,
      tag,
      attempts: 1,
      model_supervised: true,
      taskCost: costConfig(session.taskDir, task),
      handoff_source: s.tag,
      recovery_checkpoint: checkpoint,
      optimization_experiment: {
        request_id: key,
        reviewed_branch: !s.accepted,
        baseline_attempt: s.attempt,
        changes: h.changes,
        reason: h.cause,
        checkpoint_sha256: plan.checkpoint?.sha256 ?? null,
      },
      harness: {
        ...begin.harness,
        plugin_sha256:
          typeof pluginSha === 'function' ? pluginSha(sourceRun.run.begin?.flowProfile) : pluginSha,
        resource_admission: {requiredMiB: minimum, observed: resources.admission, override: false},
        optimization: true,
        supersedes: null,
        rerun_of: s.tag,
        rerun_reason: h.cause,
        recovery_reason: null,
      },
    },
  });
  await core.db.commit([
    event('outbox', {...cmd, status: 'linked', runId: result.runId, links: op.record.links}, key),
    event('reservation', {...reserve, runId: result.runId}, key),
    event('experiment', {...cmd, status: 'running', runId: result.runId}, key),
  ]);
  return {...result, experiment: key, checkpoint, started: true};
}
