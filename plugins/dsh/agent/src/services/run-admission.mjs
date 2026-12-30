import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {
  remember,
  hasNativeOrfs,
  hasPowerInputs,
  enforceRequirements,
  admitRtlRevision,
  constraintRecovery,
} from '../../../../../engine/runner/api/tasks.mjs';
import {
  confined,
  digest,
  prepareDesign,
  publishNewRtl,
} from '../../../../../engine/runner/api/projects.mjs';
import {
  PHYSICAL_POLICY,
  normalizeBeginArguments,
  runVerificationPolicy,
  PROGRESS_POLICY,
  PROGRESS_SETTINGS,
  isRenewable,
} from '@chipgo/core/policy/verification-policy';
import {
  confirmedFlow,
  flowSchema,
  isBuiltinOrfs,
} from '../../../../../engine/runner/api/execution.mjs';
import {platformId} from '../../../../../engine/runner/platforms.mjs';
import {checkDesignAdmission} from '@chipgo/core/policy/admission-checks';
import {
  implementationIntent,
  orfsCheckpointOrder,
  projectCheckpointEdits,
  recoveryConfigFromRun,
} from '../../../../../engine/runner/api/planning.mjs';
import {unchangedVerificationStop} from '../verification-recovery.mjs';
import {readJson, atomicJsonWrite} from '../state.mjs';
import {sendRunRequest, closeRun, engineRunDir} from '../runs.mjs';
import {resourceAdmission} from './resources.mjs';
import {runPort} from '../run-port.mjs';
import {writePreflight} from '../preflight.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {artifactReference} from '../session-artifacts.mjs';
import {costConfig, costDirectory, recordCost} from '@chipgo/core/policy/cost-budget';
import {ownedTags, bindTag} from './session-tags.mjs';
import {resolvePreviousRun} from './run-recovery.mjs';
import {executionSummary} from './execution-summary.mjs';
import {select} from '../select.mjs';

// A native physical project can go straight to signoff without a simulation
// package. Preserve the stronger contract once any workload has been supplied.
export function powerWorkloadRequired({task, design, physical, previousPowerInput, previousState}) {
  const objective = task?.definition?.optimization;
  if (!physical || !task?.workFolder || !['orfs.json', './orfs.json'].includes(design?.config) ||
      task.definition?.execution?.require_power_workload || ['power','pareto'].includes(objective?.mode) ||
      objective?.max_power_pct !== undefined ||
      objective?.weights?.power > 0) return true;
  if (previousState?.stage_failure?.category === 'power_workload_preflight') return true;
  const frozen = task.workSourceHashes ?? task.sourceHashes ?? {};
  return hasPowerInputs(task.workFolder, frozen) ||
    Boolean(previousPowerInput && hasPowerInputs(previousPowerInput)) ||
    !hasNativeOrfs(task.workFolder);
}

function preparePhysicalInputs({physical, session, task, admitted}) {
  if (physical) {
    const projectRoot = session.projectOrThrow().root;
    const sourceConfig = fs.existsSync(path.join(projectRoot, 'config.json'))
      ? confined(projectRoot, 'config.json')
      : null;
    const source = sourceConfig ? readJson(sourceConfig, null) : null;
    const changes = {};
    if (
      typeof source?.FP_CORE_UTIL === 'number' &&
      source.FP_CORE_UTIL >= 10 &&
      source.FP_CORE_UTIL <= 80
    )
      changes.CORE_UTILIZATION = source.FP_CORE_UTIL;
    if (
      typeof source?.PL_TARGET_DENSITY_PCT === 'number' &&
      source.PL_TARGET_DENSITY_PCT >= 5 &&
      source.PL_TARGET_DENSITY_PCT <= 95
    )
      changes.PLACE_DENSITY = source.PL_TARGET_DENSITY_PCT / 100;
    if (Object.keys(changes).length) {
      const sha256 = digest(sourceConfig);
      if (task?.sourceHashes?.['config.json'] === sha256)
        atomicJsonWrite(path.join(admitted.dir, 'project-physical-hints.json'), {
          source: 'config.json',
          sha256,
          changes,
          applied: false,
        });
    }
  }
  const evaluationSdc = readJson(path.join(session.dir, 'evaluation-sdc.json'));
  if (evaluationSdc) {
    for (const key of ['PNR_SDC_FILE', 'SIGNOFF_SDC_FILE']) {
      const relative = admitted.config[key]?.replace(/^dir::/, '');
      if (!relative || digest(confined(admitted.dir, relative)) !== evaluationSdc.sha256)
        throw Error(
          'EVALUATION_SDC_MISMATCH: use eda_sdc_prepare to restore the frozen evaluation conditions',
        );
    }
  }

  return evaluationSdc;
}

function resourceBlock(args, report) {
  if (report.admission.ready !== true && args.resource_override !== true) {
    return {
      started: false,
      admission: report,
      blocked: true,
      failure_category: 'resource_admission',
      next_actions: [
        'eda_resources',
        'eda_begin(resource_override=true, resource_override_reason=...)',
      ],
      instruction:
        'Insufficient resources. Wait for requiredMiB or obtain an explicit resource_override_reason from the operator before proceeding with reduced resources.',
    };
  }
  if (
    args.resource_override === true &&
    (typeof args.resource_override_reason !== 'string' ||
      args.resource_override_reason.trim().length < 8)
  ) {
    throw Error(
      'resource_override requires an auditable resource_override_reason of at least 8 characters',
    );
  }
  return null;
}

function checkRecoveryPolicy(args, {previous, previousState, scripted, physical}) {
  if (
    args.recovery_checkpoint &&
    (!args.recovery_reason ||
      !previous ||
      scripted ||
      !physical ||
      !Number.isInteger(args.recovery_checkpoint.baseline_attempt) ||
      args.recovery_checkpoint.baseline_attempt < 1 ||
      args.recovery_checkpoint.baseline_attempt > previousState.attempt ||
      !orfsCheckpointOrder().includes(args.recovery_checkpoint.checkpoint_stage))
  )
    throw Error('Select a checkpoint from the prior physical ORFS run');
  if (scripted && !physical) throw Error('Script flow requires a physical-signoff contract');
}

function checkRtlRevision({previousState, session, admitted, admissionOptions, task}) {
  const {sdcAdjustment} = admissionOptions;
  let rtlRevision = null;
  const feedback = previousState?.frontend_feedback;
  if (feedback?.status === 'rtl_revision_required') {
    const preview = enforceRequirements(session.taskDir, admitted, {
      ...admissionOptions,
      freeze: false,
    });
    const changedTiming =
      sdcAdjustment &&
      task.definition.sdcPolicy === 'adaptive' &&
      task.requirementHash !== preview.requirementHash;
    if (!changedTiming) rtlRevision = admitRtlRevision(feedback, admitted, preview);
  }
  return rtlRevision;
}

function reuseSource(args, session, scripted) {
  const donor = args.reuse_from ? runPort(session).readRun(args.reuse_from) : null;
  if (
    donor &&
    (!scripted ||
      !donor.run.begin?.flowProfile?.adapters ||
      donor.run.sessionId !== session.sessionId ||
      donor.live)
  )
    throw Error('Reuse requires a stopped, owned script run');
  return donor;
}

function publishAdmittedRtl(session, task, args, admitted) {
  let projectRtl;
  try {
    const publicationFile = path.join(session.taskDir, 'rtl-publication.json');
    const {ledger, ...publication} = publishNewRtl(
      task,
      args.design,
      admitted,
      readJson(publicationFile, {}),
    );
    projectRtl = publication;
    atomicJsonWrite(publicationFile, ledger);
  } catch (error) {
    projectRtl = {published: [], conflicts: [{reason: error.message}]};
  }
  return projectRtl;
}

export function createRunAdmission({
  store,
  pluginSha,
  probeResources,
  configPreflight,
  probeWorkload,
  log,
  autopilot,
  confirmRerun,
  harnessVersion,
}) {
  async function checkPreflight({
    scripted,
    physical,
    admitted,
    session,
    exec,
    admissionDir,
    flow,
    limits,
    args,
  }) {
    if (
      !scripted &&
      physical &&
      fs.existsSync(path.join(engineDirectory(store.workspace), 'config_probe.py'))
    ) {
      const preflight = await configPreflight(
        path.join(admitted.dir, 'config.json'),
        session,
        exec,
      );
      const measurementFile = path.join(admissionDir, 'memory-preflight.json');
      atomicJsonWrite(measurementFile, preflight.memory ?? {status: 'unverified'});
      if (preflight.failure_category === 'synthesis_memory_limit')
        return {
          started: false,
          blocked: true,
          failure_category: preflight.failure_category,
          memory: preflight.memory,
          evidence: artifactReference(
            path.relative(session.dir, measurementFile).split(path.sep).join('/'),
          ),
          next_actions: preflight.memory.suggested_changes
            ? ['project_edit', 'eda_config_check']
            : ['eda_repair_policy'],
          instruction: 'Review the measured single-memory limit before admitting a run.',
        };
    }
    if (!scripted && fs.existsSync(path.join(admitted.dir, 'power-policy.json'))) {
      let receipt;
      try {
        receipt = await probeWorkload(flow, admitted.dir, session, exec, limits.timeout);
      } catch (error) {
        exec.signal?.throwIfAborted();
        receipt = {
          passed: false,
          failure_category: 'power_preflight_unavailable',
          error: error.message,
        };
      }
      exec.signal?.throwIfAborted();
      atomicJsonWrite(path.join(admissionDir, 'power-preflight.json'), receipt);
      if (receipt.failure_category === 'power_preflight_unavailable')
        return {
          started: false,
          blocked: true,
          failure_category: receipt.failure_category,
          receipt,
          next_actions: ['eda_preflight', 'eda_begin'],
        };
      if (receipt.passed !== true)
        return {
          started: false,
          blocked: true,
          failure_category: 'power_workload_preflight',
          receipt,
          next_actions: ['project_read', 'project_edit', 'eda_begin'],
          instruction:
            'Repair the measurement inputs in the working copy and retry admission. No physical attempt was allocated.',
        };
    }
    if (scripted) {
      const admissionBudget = executionSummary(
        session,
        {run: {begin: {flowProfile: flow, timeout: limits.timeout}}},
        {name: 'synthesis'},
        limits.timeout,
      ).budget;
      if (
        !args.reuse_from &&
        !args.recovery_reason &&
        admissionBudget.effectiveSeconds < admissionBudget.minimumSeconds
      )
        return {
          started: false,
          blocked: true,
          failure_category: 'insufficient_stage_budget',
          budget: admissionBudget,
          next_actions: ['task_budget'],
        };
      const {record, file} = await writePreflight({
        workspace: store.workspace,
        sessionDir: session.dir,
        distro: session.provider.distro,
        flow,
      });
      if (!record.passed)
        return {
          started: false,
          blocked: true,
          failure_category: record.failure_category ?? 'adapter_preflight',
          retryAfterEpoch: record.retryAfterEpoch,
          sharedReceipt: record.sharedReceipt,
          probe: record.probe,
          checks: record.checks,
          evidence: [artifactReference('preflight.json')],
          file,
          next_actions: ['eda_preflight'],
        };
    }

    return null;
  }

  async function checkRecoveryCheckpoint(args, session, previous, exec) {
    const {baseline_attempt, checkpoint_stage} = args.recovery_checkpoint;
    const job = engineRunDir(store.workspace, previous.run.tag);
    const edits = projectCheckpointEdits(
      session.projectOrThrow().root,
      args.design.config,
      job,
      baseline_attempt,
    );
    const options = await sendRunRequest(
      session,
      previous.runId,
      'repair_options',
      {changes: edits},
      {signal: exec.signal},
    );
    if (
      !options.checkpoint_options?.checkpoints?.some(
        (row) => row.attempt === baseline_attempt && row.stage === checkpoint_stage,
      )
    )
      return {
        started: false,
        blocked: true,
        failure_category: 'incompatible_checkpoint',
        checkpoint_options: options.checkpoint_options,
      };
    return null;
  }

  async function confirmRepeat(args, {exec, session, task, previous, tag, admitted}) {
    if (
      args.rerun_reason ||
      args.recovery_reason ||
      args.reuse_from ||
      (task && previous?.run?.taskVersion === task.version)
    )
      await confirmRerun(exec, session, task, {
        tag,
        baseline: previous?.run?.tag,
        config: args.design?.config,
        configSha256: digest(path.join(admitted.dir, 'config.json')),
        reason: args.recovery_reason || args.rerun_reason,
      });
  }

  async function applyPendingPlan(session, started, exec) {
    const pending = readJson(session.sessionFile, {})?.pendingPlan;
    let planApplied = null;
    if (pending?.steps) {
      planApplied = await sendRunRequest(
        session,
        started.runId,
        'plan',
        {steps: pending.steps},
        {signal: exec.signal},
      );
      session.persist({pendingPlan: null});
    }
    return planApplied;
  }

  return async function beginRun(args, {exec, session}) {
    const admissionStarted = Date.now();
    const definition = session.task()?.definition;
    const flow = confirmedFlow(session.taskDir, session.task());
    const scripted = !isBuiltinOrfs(flow.id);
    if (!scripted) platformId(definition?.pdk);
    const limits = {...store.limits};
    const functionalTimeout = args.functional_timeout;
    if (
      functionalTimeout !== undefined &&
      (!Number.isInteger(functionalTimeout) || functionalTimeout < 300 || functionalTimeout > 14400)
    ) {
      throw Error('functional_timeout must be an integer from 300 to 14400 seconds');
    }
    const active = runPort(session).currentRun();
    const prior = args.recovery_reason ? active?.run?.begin : null;
    const minimumMemory =
      args.minimum_memory_mib ?? prior?.harness?.resource_admission?.requiredMiB ?? 16384;
    const admission = await resourceAdmission({
      flow,
      session,
      args: {minimum_memory_mib: minimumMemory},
      signal: exec.signal,
      probeResources,
    });
    const admissionState = admission.admission;
    const resourceFailure = resourceBlock(args, admission);
    if (resourceFailure) return resourceFailure;
    const prefs = readJson(path.join(session.dir, 'execution-settings.json'), {});
    limits.timeout = args.timeout ?? prefs.timeout ?? prior?.timeout ?? limits.timeout;
    if (!Number.isInteger(limits.timeout) || limits.timeout < 30 || limits.timeout > 86400)
      throw Error('timeout must be an integer from 30 to 86400 seconds');
    const {
      previous,
      previousState,
      remainingAttempts,
      rerun,
      projectPath,
      historicalPolicy,
      previousPowerInput,
    } = await resolvePreviousRun({
      active,
      args,
      session,
      workspace: store.workspace,
      signal: exec.signal,
    });
    if (historicalPolicy && session.task()) session.switchToWorkCopy(session.task());
    else await session.prepareWorkspace(projectPath, null, scripted ? 'adapter' : 'backend');
    const admissionDir = path.join(session.dir, 'admissions', crypto.randomUUID());
    args = normalizeBeginArguments(args);
    const task = session.task();
    const verificationPolicy = runVerificationPolicy(
      historicalPolicy && task?.requirements && !task.verificationPolicy
        ? {...task, verificationPolicy: historicalPolicy}
        : task,
      args.verification_policy,
      Boolean(args.recovery_reason),
    );
    const physical = verificationPolicy === PHYSICAL_POLICY;
    checkRecoveryPolicy(args, {previous, previousState, scripted, physical});
    const admitted = prepareDesign(
      {
        ...session.spec(),
        technology: scripted ? flow.technology : null,
        targetPdk: flow.technology.pdk,
        requireWorkload: !scripted && powerWorkloadRequired({
          task, design: args.design, physical, previousPowerInput, previousState,
        }),
        previousPowerInput,
        traceDir: admissionDir,
        verificationPolicy,
        reference: physical ? null : task?.acceptance,
      },
      args.design,
    );
    const evaluationSdc = preparePhysicalInputs({physical, session, task, admitted});
    const jobs = [...ownedTags(session)].map((tag) => engineRunDir(store.workspace, tag));
    const budget = attemptBudget(task, session.taskDir, jobs);
    if (!budget.remaining)
      return {
        started: false,
        blocked: true,
        failure_category: 'budget_exhausted',
        budget,
        next_actions: ['eda_repair_policy'],
        instruction: 'Task attempt budget exhausted, not proof of infeasibility',
      };
    const constraintRepair =
      args.recovery_reason && previousState ? constraintRecovery(task, previousState, jobs) : null;
    if (previous) {
      admitted.config = recoveryConfigFromRun(
        engineRunDir(store.workspace, previous.run.tag),
        previousState.attempt,
        task,
        admitted.config,
      );
      atomicJsonWrite(path.join(admitted.dir, 'config.json'), admitted.config);
    }
    const blocked = await checkPreflight({
      scripted,
      physical,
      admitted,
      session,
      exec,
      admissionDir,
      flow,
      limits,
      args,
    });
    if (blocked) return blocked;
    const intent = implementationIntent(
      session.projectOrThrow().root,
      args.design,
      admitted.config,
      args.expected_config,
    );
    checkDesignAdmission(admitted, intent.expected);
    atomicJsonWrite(path.join(admitted.dir, 'implementation-intent.json'), {
      ...intent,
      excludedExecutables: admitted.excludedExecutables,
    });
    const sdcAdjustment =
      previous && args.recovery_reason && !evaluationSdc
        ? {reason: args.recovery_reason, run: previous.run.tag, attempt: previousState.attempt}
        : null;
    const admissionOptions = {
      constraintRepair,
      verificationPolicy,
      historicalPolicy,
      sdcAdjustment,
    };
    const rtlRevision = checkRtlRevision({
      previousState,
      session,
      admitted,
      admissionOptions,
      task,
    });
    const taskIdentity = task
      ? enforceRequirements(session.taskDir, admitted, admissionOptions)
      : null;
    const stopped =
      !physical &&
      args.recovery_reason &&
      unchangedVerificationStop(jobs, admitted, taskIdentity, store.workspace, flow);
    if (stopped)
      return {
        started: false,
        blocked: true,
        failure_category:
          taskIdentity.verificationPolicy === PROGRESS_POLICY
            ? 'unchanged_netlist_verification_stalled'
            : 'unchanged_netlist_budget_exhausted',
        priorRun: stopped,
        budget,
        next_actions: ['eda_read', 'eda_inspect'],
        instruction:
          'The same frozen inputs and verifier already reached a verification stop. Report the preserved evidence.',
      };
    // Admit first. A frozen-oracle/config error must leave the old binding and
    // its PASS intact. Successful reruns never close/rewrite the accepted run.
    const tag = 'dsh-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    const donor = reuseSource(args, session, scripted);
    if (args.recovery_checkpoint) {
      const conflict = await checkRecoveryCheckpoint(args, session, previous, exec);
      if (conflict) return conflict;
    }
    await confirmRepeat(args, {exec, session, task, previous, tag, admitted});
    const begin = {
      ...(donor ? {handoff_source: donor.run.tag} : {}),
      tag,
      ...(args.recovery_checkpoint ? {recovery_checkpoint: args.recovery_checkpoint} : {}),
      ...(physical ? {flowSchema, flowProfile: flow} : !scripted ? {flowProfile: flow} : {}),
      model_supervised: true,
      taskCost: costConfig(session.taskDir, task),
      benchmark: admitted.name,
      attempts: budget.remaining,
      autopilot_actions: budget.policy.autopilot_actions,
      timeout: limits.timeout,
      ...(physical || functionalTimeout === undefined
        ? {}
        : {functional_timeout: functionalTimeout}),
      scenario: limits.scenario,
      verificationPolicy: taskIdentity?.verificationPolicy,
      harness: {
        package: '@deepseek-ai/dsh',
        version: harnessVersion,
        plugin_sha256: typeof pluginSha === 'function' ? pluginSha(flow) : pluginSha,
        mode: 'dsh-web-profile',
        supersedes: rerun ? null : (previous?.run?.tag ?? null),
        rerun_of: rerun ? previous.run.tag : null,
        rerun_reason: args.rerun_reason || null,
        recovery_reason: args.recovery_reason || null,
        ...(args.recovery_hypothesis ? {recovery_hypothesis: args.recovery_hypothesis} : {}),
        rtl_revision: rtlRevision,
        resource_admission: {
          requiredMiB: minimumMemory,
          observed: admissionState,
          override: args.resource_override === true,
          overrideReason: args.resource_override_reason || null,
        },
      },
      provider: {distro: session.provider.distro},
      sessionId: session.sessionId,
    };
    const started = await runPort(session).startRun({
      tag,
      begin,
      projectFolder: session.project.root,
      designInputDir: admitted.dir,
      stage: {enabled: true, sourceDir: admitted.dir},
      signal: exec.signal,
    });
    // A rejected Tcl probe must leave the reviewed donor available for another
    // checkpoint selection. No stages run until the new admission is reviewed.
    if (previous && !rerun) await closeRun(session, previous.runId, {signal: exec.signal});
    const planApplied = await applyPendingPlan(session, started, exec);
    session.currentIdentity = taskIdentity;
    session.remainingAttempts = remainingAttempts;
    session.persist({
      currentRunId: started.runId,
      currentTag: tag,
      currentImplementationHash: taskIdentity?.implementationHash ?? null,
      remainingAttempts: session.remainingAttempts,
    });
    bindTag(session, tag);
    if (task && taskIdentity) {
      remember(session.taskDir, {
        kind: 'implementation',
        run: tag,
        identity: taskIdentity,
        design: args.design,
        evidence: [{path: 'manifest.json', run: tag}],
      });
    }
    const projectRtl = publishAdmittedRtl(session, task, args, admitted);
    log(`[flow] begin session=${session.sessionId} run=${started.runId} tag=${tag}`);
    if (args.autonomous === true && !begin.model_supervised) {
      recordCost(costDirectory(session.taskDir, task), {
        kind: 'tool',
        phase: 'preparation',
        startedAt: admissionStarted,
        endedAt: Date.now(),
        tool: 'eda_begin',
      });
      return {
        tag,
        durable: true,
        projectRtl,
        verificationPolicy,
        deprecatedDesignFields: admitted.deprecated,
        ...(await autopilot(session, started.runId, exec.signal)),
      };
    }
    return {
      ...select(started.result, ['tag', 'tool_versions']),
      state: compactAdvanceResult(started.result ?? {}, started.runId, tag).state,
      runId: started.runId,
      tag,
      durable: true,
      attemptBudget: budget,
      taskIdentity:
        Buffer.byteLength(JSON.stringify(taskIdentity)) <= 8000
          ? taskIdentity
          : select(taskIdentity, [
              'id',
              'version',
              'requirementHash',
              'implementationHash',
              'timingConditions',
              'verificationPolicy',
              'verificationBudget',
              'netlistVerificationStage',
              'acceptanceSource',
              'acceptanceScope',
            ]),
      evidence: ['manifest.json', 'attempt-01/input/task-requirements.json']
        .filter((file) => fs.existsSync(path.join(engineRunDir(store.workspace, tag), file)))
        .map((file) => artifactReference(file, tag)),
      admission,
      deprecatedDesignFields: admitted.deprecated,
      acceptancePreparation: {
        required: false,
        functional_simulation_required: !physical,
        verificationPolicy: taskIdentity?.verificationPolicy || 'rtl-simulation-before-synthesis',
        ...(isRenewable(taskIdentity?.verificationPolicy)
          ? {
              verificationRenewal: PROGRESS_SETTINGS,
              netlistVerificationStage: taskIdentity.netlistVerificationStage,
            }
          : taskIdentity?.verificationPolicy === 'adaptive-pre-pnr'
            ? {netlistVerificationBudgetSeconds: 900, formalBudgetSeconds: 600}
            : {}),
      },
      planApplied,
      excludedExecutables: admitted.excludedExecutables,
      projectRtl,
      next_actions: ['eda_evidence', 'eda_review', 'eda_status'],
      next_action: {
        name: 'eda_review',
        arguments: {phase: started.result?.state?.phase === 'signoff' ? 'signoff' : 'input'},
      },
      instruction:
        started.result?.state?.phase === 'signoff'
          ? 'Review the reused signoff checkpoint and the new workload, then choose verify to measure gate VCD power and run independent acceptance.'
          : 'Review frozen inputs and use eda_review with evidence, findings and one decision. Track the selected stage with stageExecution and review each completed stage again.',
    };
  };
}
