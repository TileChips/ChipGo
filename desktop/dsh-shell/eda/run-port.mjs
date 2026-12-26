import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {dispatchFork} from '../../agent-core/commands.mjs';
import {authorizeFork, runFork} from '../../agent-core/adapters/dispatch.mjs';
import {hash} from '../../agent-core/state/database.mjs';
import {supportsOptimization} from '../../harness/optimization-binding.mjs';
import {confirmedFlow} from '../../harness/flow-profiles.mjs';
import {confined} from '../../harness/project.mjs';
import {costConfig} from '../../harness/cost-budget.mjs';
import {currentRun, readRun, startRun, cancelRun} from './runs.mjs';
import {isAnalyst} from './collaboration.mjs';
import {confirmationReason} from './confirmation.mjs';
import {previewOptimization} from './optimization-plan.mjs';
import {planModeActive, readJson} from './state.mjs';
import {adapterMemory, sshResources} from './preflight.mjs';
import {operationContext} from './tool-operations.mjs';
import {confirmPhysicalRerun} from './tool-registration.mjs';
import {validate} from './core-evidence.mjs';

export function runPort(session) {
  return {
    startRun: (options) => startRun(session, options),
    readRun: (reference, options) => readRun(session, reference, options),
    currentRun: () => currentRun(session),
    cancelRun: (runId, options) => cancelRun(session, runId, options),
  };
}

export async function fork(
  {core, exec, s, h, p, checkpointStage, session, ctx},
  probeResources,
  pluginSha,
) {
  const {scope} = core;
  const op = operationContext.getStore();
  if (!op?.claimed || op.session !== session || op.record?.tool !== 'experiment_fork')
    throw Error('DENIED');
  const {store} = session;
  const runs = runPort(session);
  const approval = op.forkApproval;
  const request = {
    api: 1,
    taskId: scope.task,
    version: scope.version,
    operationKey: op.id,
    args: {snapshot: s.id, hypothesis: h.id, checkpoint_stage: checkpointStage},
  };

  // Only the active tool invocation holds the approval and admission lease.
  // Neither is deserialized from model input or a previous operation record.
  function recheck(launch) {
    exec.signal.throwIfAborted();
    const task = core.task();
    const {links} = op.record;
    const expectedLinks = launch
      ? links.length === 1 &&
        links[0].action === 'launch' &&
        links[0].runId === launch.runId &&
        links[0].tag === launch.tag &&
        !links[0].requestId
      : links.length === 0;
    if (
      !approval ||
      op !== operationContext.getStore() ||
      op.record.deliveryStatus !== 'pending' ||
      !expectedLinks ||
      !session.admissionInProgress ||
      store.forExec(exec) !== session ||
      typeof ctx.tools?.guard !== 'function' ||
      store.access !== approval.access ||
      !isDeepStrictEqual(task.confirmation, approval.confirmation) ||
      !isDeepStrictEqual(task.definition.execution, approval.execution) ||
      (approval.input?.snapshot ?? p.active) !== s.id ||
      approval.input?.hypothesis !== h.id ||
      approval.input?.checkpoint_stage !== checkpointStage ||
      (op.record.source === 'model' && session.modelDeliveryOnly) ||
      confirmationReason(store, {...exec, name: op.record.tool, arguments: {input: approval.input}})
    )
      throw Error('DENIED');
    const budget = core.budget();
    authorizeFork(
      scope,
      {
        principal: exec.agent?.id,
        delegated: isAnalyst(exec.agent) || !!exec.agent?.session?.header?.parentSession,
        readOnly: store.access === 'read-only' || planModeActive(exec),
        approval: approval.scope,
      },
      budget,
    );
    return budget;
  }

  // Paths, the original engine request and platform-specific probe results
  // stay bound to this invocation. Core receives only the facts it checks.
  let root, begin, flow, admission;
  const ports = {
    source() {
      const source = runs.readRun(s.runId);
      const active = runs.currentRun();
      const dir = validate(session, s);
      root = path.dirname(dir);
      flow = confirmedFlow(session.taskDir, core.task());
      begin = source.run.begin;
      const review = readJson(path.join(dir, 'model-decision.json'));
      return {
        tag: source.run.tag,
        status: source.state.status,
        live: source.live,
        activeId: active?.runId,
        activeLive: active?.live,
        activeAction: active?.state?.action,
        supervised: begin?.model_supervised,
        verificationPolicy: begin?.verificationPolicy,
        requiredMiB: begin?.harness?.resource_admission?.requiredMiB,
        supportsOptimization: supportsOptimization(flow),
        flowMatches: !flow.adapters || begin?.flowProfile?.digest === flow.digest,
        beginHash: hash(begin ?? null),
        ssh: !!begin?.flowProfile?.sshTarget,
        cancelConfirmed: readJson(path.join(root, 'ssh-status.json'))?.state === 'cancel_confirmed',
        review: review && {
          action: review.decision?.action,
          attempt: review.attempt,
          phase: review.phase,
          source: review.source,
        },
      };
    },
    preview() {
      const branch = {
        remote: flow.runtime === 'ssh',
        engine: path.join(session.workspace, 'desktop/eda'),
      };
      const {revision, checkpoint} = previewOptimization(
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
      return {
        revision,
        checkpoint: checkpoint && {stage: checkpoint.stage, sha256: checkpoint.sha256},
      };
    },
    async probe(minimum) {
      const resources =
        flow.runtime === 'ssh'
          ? sshResources(flow.sshTarget, minimum)
          : flow.adapters
            ? adapterMemory(minimum, {flow, session, probe: probeResources, signal: exec.signal})
            : probeResources(session, {minimum_memory_mib: minimum}, exec.signal);
      admission = (await resources)?.admission;
      return {ready: admission?.ready, availableMiB: admission?.availableMiB};
    },
    confirm: (detail) => confirmPhysicalRerun(ctx, exec, session, core.task(), detail),
    recheck,
    withLock: (run) => session.withLock(run),
    async startRun({tag, minimum, checkpoint, experiment}) {
      const input = confined(root, 'admitted-input');
      const result = await runs.startRun({
        tag,
        projectFolder: session.projectOrThrow().root,
        designInputDir: input,
        stage: {enabled: true, sourceDir: input},
        signal: exec.signal,
        beforeBegin(runId) {
          recheck({runId, tag});
          return true;
        },
        begin: {
          ...begin,
          tag,
          attempts: 1,
          model_supervised: true,
          taskCost: costConfig(session.taskDir, core.task()),
          handoff_source: s.tag,
          recovery_checkpoint: checkpoint,
          optimization_experiment: experiment,
          harness: {
            ...begin.harness,
            plugin_sha256:
              typeof pluginSha === 'function' ? pluginSha(begin.flowProfile) : pluginSha,
            resource_admission: {requiredMiB: minimum, observed: admission, override: false},
            optimization: true,
            supersedes: null,
            rerun_of: s.tag,
            rerun_reason: h.cause,
            recovery_reason: null,
          },
        },
      });
      return {result, links: op.record.links};
    },
  };
  return dispatchFork(request, {
    authorizeFork() {
      recheck();
      return scope;
    },
    runOnce: (authorized, command) => runFork(authorized, command, {s, h, p, db: core.db}, ports),
  });
}
