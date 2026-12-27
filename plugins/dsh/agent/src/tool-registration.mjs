import {analysisRead, isAnalyst} from './collaboration.mjs';
import fs from 'node:fs';
import {parse} from 'yaml';
import crypto from 'node:crypto';
import path from 'node:path';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {authorize, requiresWriteAccess} from '../../../../engine/runner/access.mjs';
import {flowStages} from '../../../../engine/runner/flow-profiles.mjs';
import {planModeActive, readJson, atomicJsonWrite} from './state.mjs';
import {currentRun, readRun} from './runs.mjs';
import {scheduleClientStateRefresh} from './read-model.mjs';
import {confirmationReason} from './confirmation.mjs';
import {apiOperationContext} from './api-context.mjs';
import {evidenceReference} from './session-evidence.mjs';
import {stageFindings} from './evidence-query.mjs';
import {progressVersion} from './run-progress.mjs';
import {refreshAttemptLedger} from './attempt-ledger.mjs';
import {costBudget, costDirectory, recordCost} from '@chipgo/core/policy/cost-budget';
import {consumesWork, costSpanInHost, toolBudgetBlock, toolCostPhase} from './task-cost.mjs';
import {toolResult} from './tool-results.mjs';
import {executionOutcome} from './execution-outcome.mjs';
import {
  claimOperation,
  observeOperation,
  operationContext,
  readOperations,
  reviewedStageKey,
} from './tool-operations.mjs';
import {appendEvaluationEvent, failureClass, questionOrigin} from './evaluation-events.mjs';

const updatesAttemptLedger = new Set([
  'eda_begin',
  'eda_restart',
  'eda_apply_optimization',
  'experiment_fork',
  'eda_advance',
  'eda_autopilot',
  'eda_stage',
  'eda_review',
  'eda_functional',
  'eda_verify',
  'eda_reverify',
  'eda_cancel',
  'eda_status',
]);
const tracksOperation = (name, args) =>
  requiresWriteAccess(name, args) || ['eda_cancel', 'eda_recover'].includes(name);
export const select = (value, keys) =>
  value
    ? Object.fromEntries(
        keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
      )
    : null;
function operationReply(result, id) {
  if (Buffer.byteLength(JSON.stringify(result)) <= 24000) return result;
  return {
    ...select(result, [
      'operationId',
      'executionStatus',
      'deliveryStatus',
      'runId',
      'tag',
      'attempt',
      'passed',
      'started',
      'blocked',
      'waiting',
      'stageExecution',
      'running',
      'failure_category',
    ]),
    state: select(result.state, ['phase', 'attempt', 'stage_index', 'failed', 'result_status']),
    ...(result.probe ? {probe: result.probe, reused: result.reused} : {}),
    executionSummary: result.executionSummary,
    ...(typeof result.reason === 'string' ? {reason: result.reason.slice(0, 800)} : {}),
    evidence: [evidenceReference(`operations/${id}/result.json`)],
    truncated: true,
    next_actions: ['eda_read', 'eda_operation', 'eda_status'],
  };
}

function textRenderer(_args, value) {
  return [{type: 'text', text: JSON.stringify(value)}];
}

function appendTrajectory(
  session,
  name,
  args,
  result,
  error = null,
  source = 'unknown',
  callId = null,
  task = null,
) {
  try {
    fs.mkdirSync(session.traceDir, {recursive: true});
    const current = currentRun(session);
    const state = current?.state?.engineState || {};
    const payload = result && typeof result === 'object' ? result : {};
    const record = {
      schema: 3,
      at: new Date().toISOString(),
      run_id: payload.runId || current?.runId || null,
      source,
      call_id: callId,
      task_id: task?.id ?? null,
      task_version: task?.version ?? null,
      mutating: tracksOperation(name, args),
      attempt: payload.attempt || state.attempt || null,
      stage: payload.stage || payload.phase || state.phase || null,
      tool: name,
      input_hash: crypto
        .createHash('sha256')
        .update(JSON.stringify(args || {}))
        .digest('hex'),
      operation_id: payload.originalOperationId ?? payload.operationId ?? args.operation_id ?? null,
      execution_status: payload.executionStatus ?? null,
      delivery_status: payload.deliveryStatus ?? null,
      config_diff: payload.config_diff || payload.repair?.diff || {},
      verdict: payload.result_status || payload.verdict || null,
      evidence_refs:
        payload.evidence_refs ||
        payload.evidence ||
        (payload.result?.diagnostic?.observations ?? []).map((row) =>
          evidenceReference(
            'attempt-' + String(state.attempt).padStart(2, '0') + '/' + row.path,
            current?.run?.tag,
          ),
        ),
      failure_category:
        payload.failure_category ||
        payload.result?.failure_category ||
        (error ? 'tool_failure' : null),
      state_version:
        payload.executionSummary?.stateVersion ??
        (current ? progressVersion(current.runId, state) : null),
      model_step: source === 'model' ? (session.lastUsageStep ?? null) : null,
      model_usage_ref: source === 'model' ? (session.lastUsageRef ?? null) : null,
      returncode: payload.returncode ?? payload.result?.returncode ?? null,
      failure_class: recordedFailure(name, args, payload, error),
    };
    fs.appendFileSync(
      path.join(session.traceDir, 'trajectory.jsonl'),
      JSON.stringify(record) + '\n',
    );
  } catch {}
}

function recordedFailure(name, args, result, error) {
  if (!tracksOperation(name, args) && !result.failure_category && !error) return null;
  const cause = error?.cause ?? error;
  const known =
    /\b(MODEL_REVIEW_REQUIRED|MODEL_REVIEW_STALE|MODEL_DECISION_MISMATCH|RUN_CANCELLING|RUN_NOT_LIVE|IDEMPOTENCY_CONFLICT)\b/.exec(
      cause?.message ?? '',
    );
  return (
    known?.[1]?.toLowerCase() ?? failureClass(result, cause?.code ?? (error ? 'tool_error' : null))
  );
}

// API questions use English. Read the live profile for desktop questions so
// changing the interface language does not require restarting the Host.
export function questionText() {
  let zh = false;
  if (!apiOperationContext.getStore() && process.env.DSH_HOME) {
    try {
      const file = path.join(process.env.DSH_HOME, 'profiles', 'eda-studio', 'cordis.patch.yml');
      const preference = parse(fs.readFileSync(file, 'utf8')).findLast(
        (row) => row?.id === 'locale' && row.config?.preference,
      )?.config.preference;
      zh =
        preference === 'zh' ||
        (preference !== 'en' && Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh'));
    } catch {
      /* Use English until the profile is ready. */
    }
  }
  return (english, chinese) => (zh ? chinese : english);
}

export async function askUser(ctx, exec, request, session) {
  const api = apiOperationContext.getStore();
  const service = ctx.userQuestions;
  if (!api && (!service || typeof service.ask !== 'function')) {
    throw Error(
      'Host user-question service unavailable. Configure ctx.userQuestions and retry. This is a host configuration issue.',
    );
  }
  const answer = api
    ? await api.ask({...request, signal: exec.signal})
    : await service.ask({
        ...request,
        agent: request.agent ?? exec.agent,
        signal: request.signal ?? exec.signal,
      });
  if (answer?.answers?.length && session) {
    const task = session.task();
    appendEvaluationEvent(session.traceDir, {
      kind: 'question-answer',
      callId: exec.callId ?? null,
      taskId: task?.id ?? null,
      taskVersion: task?.version ?? null,
      questions: answer.answers.map((row) => row.id),
      ...questionOrigin(answer, Boolean(api)),
    });
  }
  return answer;
}

async function authorizeTool(ctx, store, name, args, exec) {
  if (!requiresWriteAccess(name, args)) return;
  const level = store.access;
  const ask = (question) => askUser(ctx, exec, question, store.forExec(exec));
  // Plan mode is a capability restriction, independent of the approval preset.
  if (planModeActive(exec)) return authorize('read-only', name, args, ask, exec);
  if (level === 'auto-review') {
    // The classic Auto review adapter belongs to the old CLI host; the official
    // web host has no equivalent model-reviewer seam, so this preset degrades to
    // an explicit per-call confirmation instead of silently granting EDA access.
    store.log(`[access] auto-review degraded to confirm for ${name}`);
    return authorize('confirm', name, args, ask, exec, undefined, questionText());
  }
  return authorize(level, name, args, ask, exec, undefined, questionText());
}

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
    evidence: latest ? evidenceReference(latest, active.run.tag) : null,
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

export async function confirmPhysicalRerun(ctx, exec, session, task, detail) {
  if (
    task?.requirementsStatus !== 'confirmed' ||
    task.definition?.execution?.confirm_physical_reruns !== true
  )
    return;
  const text = questionText();
  const approve = text('Confirm rerun', '确认重跑');
  const answer = await askUser(
    ctx,
    exec,
    {
      questions: [
        {
          id: 'physical_rerun',
          header: text('Rerun', '重跑'),
          question: text('Start this physical rerun?', '是否重新执行物理实现？'),
          ...(detail ? {detail: JSON.stringify(detail, null, 2)} : {}),
          options: [{label: approve}, {label: text('Cancel', '取消')}],
        },
      ],
    },
    session,
  );
  const choice = answer?.answers?.find((item) => item.id === 'physical_rerun');
  if (!choice?.selected?.includes(approve) || choice.custom)
    throw Error('PHYSICAL_RERUN_NOT_CONFIRMED');
}

const reviewedDispatch = Symbol('reviewed stage submission');

async function submitReviewedStage(advanceTool, session, exec, runId, reviewOperationId, review) {
  const callId = 'advance-' + reviewOperationId;
  const stage = review.decision.action === 'verify' ? 'verify' : review.decision.stage;
  let receipt;
  try {
    receipt = await advanceTool.execute(
      {run: runId},
      {
        ...exec,
        name: 'eda_advance',
        callId,
        [reviewedDispatch]: {key: reviewedStageKey(review), operationId: reviewOperationId},
      },
    );
  } catch (error) {
    const original = readOperations(session, {call_id: callId});
    return {
      stage,
      operationId: original.id,
      executionStatus: original.executionStatus,
      reason: error.message,
      next_actions: ['eda_status'],
    };
  }
  const operationId = receipt.originalOperationId ?? receipt.operationId ?? receipt.id;
  const operation = operationId ? readOperations(session, {operation_id: operationId}) : null;
  return {
    stage,
    operationId,
    actionId: operation?.actions.at(-1)?.requestId,
    executionStatus: receipt.executionStatus ?? executionOutcome(receipt),
    ...select(receipt, [
      'running',
      'blocked',
      'failure_category',
      'reason',
      'error',
      'next_actions',
    ]),
  };
}

export function createToolRegistration({ctx, store, toolsInventory, log}) {
  let advanceTool;
  return (spec, run) => {
    (store.scopedTools ??= new Set()).add(spec.name);
    const definition = defineTool({
      name: spec.name,
      description: spec.description,
      parameters: {
        ...spec.parameters,
        ...(tracksOperation(spec.name, {changes: true})
          ? {
              idempotency_key: {
                type: 'string',
                description:
                  'Optional stable key for retrying this exact operation. Query eda_operation after a lost reply.',
              },
            }
          : {}),
      },
      output: {schema: {type: 'json'}, render: textRenderer},
      ...(spec.timeoutMs ? {timeoutMs: spec.timeoutMs} : {}),
      ...(spec.isConcurrencySafe ? {isConcurrencySafe: () => true} : {}),
      execute: async (args, exec) => {
        const {idempotency_key, ...input} = args ?? {};
        args = input;
        const session = store.forExec(exec);
        const started = Date.now();
        const task = session.task();
        const source = apiOperationContext.getStore() ? 'external-api' : 'model';
        const trace = (result, error = null) =>
          appendTrajectory(
            session,
            spec.name,
            args,
            result,
            error,
            source,
            exec.callId ?? null,
            task ?? session.task(),
          );
        const phase = toolCostPhase(task, spec.name, args);
        const admitsAttempt = [
          'eda_begin',
          'eda_restart',
          'eda_apply_optimization',
          'experiment_fork',
        ].includes(spec.name);
        let authorized = false;
        let admissionLease = false;
        let operation, outcome;
        try {
          const denied = confirmationReason(store, {...exec, name: spec.name, arguments: args});
          if (denied) throw Error(denied);
          if (isAnalyst(exec.agent)) {
            const result = toolResult(await analysisRead(store, exec, spec.name, args, run));
            trace(result);
            return result;
          }
          if (
            session.modelDeliveryOnly &&
            !apiOperationContext.getStore() &&
            consumesWork(spec.name)
          ) {
            const blocked = {
              blocked: true,
              failure_category: 'task_cost_delivery_reserve',
              next_actions: ['task_budget', 'eda_status', 'eda_report'],
            };
            trace(blocked);
            return blocked;
          }
          if (tracksOperation(spec.name, args)) {
            operation = claimOperation(
              session,
              spec.name,
              args,
              exec.callId,
              idempotency_key,
              source,
            );
            if (!operation.claimed) {
              if (['unknown', 'running'].includes(operation.previous?.executionStatus)) {
                const original = observeOperation(session, operation.previous);
                return {
                  operationId: operation.id,
                  ...original,
                  ...(original.probe
                    ? {reused: true, probe: {...original.probe, reused: true}}
                    : {}),
                };
              }
              if (operation.previous?.result) {
                const prior = operation.previous.result;
                return operationReply(
                  spec.name === 'eda_route_probe' && prior.probe
                    ? {...prior, reused: true, probe: {...prior.probe, reused: true}}
                    : prior,
                  operation.id,
                );
              }
              if (operation.previous?.executionStatus === 'failed')
                throw Error(operation.previous.error + ' [operationId=' + operation.id + ']');
              return {
                operationId: operation.id,
                ...(operation.previous
                  ? observeOperation(session, operation.previous)
                  : {
                      executionStatus: 'unknown',
                      deliveryStatus: 'pending',
                      next_actions: ['eda_operation'],
                    }),
              };
            }
          }
          // Bind the approval to what was presented, including the access preset
          // and task that were current before the potentially asynchronous prompt.
          const forkApproval = spec.name === 'experiment_fork' && {
            access: store.access,
            scope: {task: task?.id, version: task?.version, hash: task?.requirementHash},
            confirmation: structuredClone(task?.confirmation),
            execution: structuredClone(task?.definition?.execution),
            input: structuredClone(args.input),
          };
          await authorizeTool(ctx, store, spec.name, args, exec);
          const exhausted = toolBudgetBlock(session, task, spec.name, phase);
          let result;
          if (exhausted.length)
            result = {
              blocked: true,
              failure_category: 'task_cost_budget_exhausted',
              exhausted,
              next_actions: ['task_budget', 'eda_status'],
            };
          else if (admitsAttempt && session.admissionInProgress)
            result = {
              started: false,
              blocked: true,
              failure_category: 'admission_in_progress',
              next_actions: ['eda_status'],
            };
          else {
            exec.signal?.throwIfAborted();
            authorized = true;
            if (admitsAttempt) {
              session.admissionInProgress = true;
              admissionLease = true;
            }
            const step =
              source === 'model'
                ? exec.agent?.session
                    ?.snapshotEvents?.()
                    .findLast((event) => event.type === 'step/start')
                : null;
            const context = operation ?? {record: {source}};
            if (forkApproval) context.forkApproval = forkApproval;
            context.modelStep = step ? session.sessionId + ':' + step.seq : null;
            const driver = ['eda_advance', 'eda_stage', 'eda_autopilot', 'eda_verify'].includes(
              spec.name,
            );
            const active = driver
              ? args.run
                ? readRun(session, args.run)
                : currentRun(session)
              : null;
            const decision = active?.state?.engineState?.model_decision;
            const expected = exec[reviewedDispatch];
            if (expected) operation.save({reviewOperationId: expected.operationId});
            if (
              expected &&
              (!active?.run?.begin?.model_supervised ||
                !active.run.begin.flowProfile ||
                session.currentRunId !== active?.runId ||
                !active?.live ||
                !['idle', 'running'].includes(active.state?.status) ||
                active.state.pauseRequested ||
                readJson(active.paths.controlFile)?.action === 'cancel' ||
                active.run.taskId !== task?.id ||
                active.run.taskVersion !== task?.version ||
                reviewedStageKey(decision) !== expected.key)
            ) {
              throw Error('Reviewed stage is no longer available for submission');
            }
            if (
              driver &&
              active?.run?.begin?.flowProfile &&
              active.run.begin.model_supervised &&
              ((decision?.decision?.action === 'stage' && spec.name !== 'eda_verify') ||
                (decision?.decision?.action === 'verify' && spec.name !== 'eda_stage')) &&
              (!args.name || args.name === decision.decision.stage) &&
              operation &&
              source === decision.source
            ) {
              const summary = executionSummary(session, active, args, store.limits.timeout);
              const slot = path.join(active.paths.dir, 'reviewed-drive.json');
              const key = reviewedStageKey(decision);
              const owner = readJson(slot);
              if (owner?.key === key && owner.operationId !== operation.id) {
                const original = readOperations(session, {operation_id: owner.operationId});
                result = {
                  joined: true,
                  originalOperationId: owner.operationId,
                  runId: active.runId,
                  executionStatus: original.executionStatus,
                  next_action: {
                    name: 'eda_operation',
                    arguments: {operation_id: owner.operationId},
                  },
                };
              } else if (expected && (decision.used || active.state.status !== 'idle')) {
                result = {
                  blocked: true,
                  failure_category: 'review_no_longer_pending',
                  next_actions: ['eda_status'],
                };
              } else if (summary.budget.effectiveSeconds < summary.budget.minimumSeconds) {
                result = {
                  blocked: true,
                  failure_category: 'insufficient_stage_budget',
                  budget: summary.budget,
                  checkpoint: active.state.engineState.checkpoint,
                  next_actions: ['task_budget', 'eda_recover'],
                };
              } else {
                context.expectedReviewKey = key;
                atomicJsonWrite(slot, {key, operationId: operation.id});
                try {
                  result = await operationContext.run(context, () => run(args, {exec, session}));
                } finally {
                  if (
                    !operation.record.links.length &&
                    readJson(slot)?.operationId === operation.id
                  )
                    fs.rmSync(slot, {force: true});
                }
              }
            } else result = await operationContext.run(context, () => run(args, {exec, session}));
          }
          if (
            ['eda_verify', 'eda_advance', 'eda_stage', 'eda_autopilot'].includes(spec.name) &&
            result?.runId &&
            !result.running &&
            (result.passed === false ||
              result.state?.failed ||
              result.state?.current_verdict?.passed === false ||
              result.state?.checkpoint?.stage === 'extracted_sta')
          ) {
            const findings = stageFindings(session, result.runId, result.state?.attempt);
            if (findings) result = {...result, findings};
          }
          if (
            task &&
            [
              'eda_begin',
              'eda_status',
              'eda_advance',
              'eda_stage',
              'eda_autopilot',
              'eda_recover',
              'eda_restart',
            ].includes(spec.name)
          ) {
            const owned = args.run ? readRun(session, args.run) : currentRun(session);
            const summary = executionSummary(session, owned, args, store.limits.timeout);
            result = {
              ...result,
              executionSummary: {
                ...summary,
                ...(result.budget?.limitingConstraint ? {budget: result.budget} : {}),
                ...(result.blocked
                  ? {blocker: result.failure_category, nextActions: result.next_actions ?? []}
                  : {}),
              },
            };
          }
          // A successful model stage review hands off exactly its selected action before
          // replying. Reuse the registered driver so access, budgets, receipts and wakeups
          // take the same path as an explicit model call.
          const link = operation?.record.links.at(-1);
          if (
            spec.name === 'eda_review' &&
            source === 'model' &&
            result?.source === 'model' &&
            result.used === false &&
            ['stage', 'verify'].includes(result.decision?.action) &&
            link?.action === 'review'
          ) {
            const stageExecution = await submitReviewedStage(
              advanceTool,
              session,
              exec,
              link.runId,
              operation.id,
              result,
            );
            result = {...result, runId: link.runId, stageExecution};
          }
          outcome = executionOutcome(result);
          const deliveryStatus = result?.deliveryStatus ?? 'available';
          const checked = toolResult(
            operation
              ? {...result, operationId: operation.id, executionStatus: outcome, deliveryStatus}
              : result,
          );
          if (operation)
            operation.save({executionStatus: outcome, deliveryStatus, result: checked});
          session.costPhase =
            result?.report?.generated ||
            result?.executed?.action === 'verify' ||
            spec.name === 'eda_verify' ||
            spec.name === 'eda_report'
              ? 'delivery'
              : result?.blocked || result?.passed === false
                ? 'diagnosis'
                : phase;
          trace(checked);
          if (store.feedback && task?.requirementHash && spec.name.startsWith('eda_')) {
            try {
              await store.feedback(session, {
                tool: spec.name,
                operationId: operation?.id,
                callId: exec.callId,
                partial: checked.blocked === true,
                transport: 'success',
                execution: outcome,
                stage: checked.stage ?? checked.state?.phase,
                wallMs: Date.now() - started,
              });
            } catch (error) {
              log('[agent-core] projection failed: ' + error.message);
            }
          }
          session.progress.record(spec.name, checked);
          log(`[tool] ${spec.name} session=${session.sessionId} ${Date.now() - started}ms`);
          if (spec.refreshClientState !== false)
            scheduleClientStateRefresh({workspace: store.workspace, log});
          return operation ? operationReply(checked, operation.id) : checked;
        } catch (error) {
          const message = String(error?.message ?? error).slice(0, 2000);
          const uncertain =
            outcome !== undefined ||
            error?.code === 'EDA_EXECUTION_UNKNOWN' ||
            (operation?.record?.links.length && error?.code !== 'EDA_EXECUTION_FAILED');
          if (operation?.claimed) {
            try {
              operation.save({
                executionStatus: outcome ?? (uncertain ? 'unknown' : 'failed'),
                deliveryStatus: uncertain ? 'failed' : 'available',
                error: message,
              });
            } catch (saveError) {
              log('[operation] receipt write failed: ' + saveError.message);
            }
          }
          if (operation?.claimed && spec.name.startsWith('eda_')) {
            await store
              .feedback?.(session, {
                tool: spec.name,
                operationId: operation.id,
                timeout: /timeout|timed out/i.test(message),
                transport: uncertain ? 'unknown' : 'failed',
                execution: outcome ?? (uncertain ? 'unknown' : 'failed'),
                wallMs: Date.now() - started,
              })
              ?.catch((e) => log('[agent-core] failed operation projection: ' + e.message));
          }
          const failed = uncertain
            ? {
                operationId: operation?.id ?? null,
                executionStatus: outcome ?? 'unknown',
                deliveryStatus: 'failed',
                failure_category:
                  outcome === undefined ? 'execution_unknown' : 'result_delivery_failed',
                runId: operation?.record?.links.at(-1)?.runId ?? null,
                reason: message,
                next_actions: operation ? ['eda_operation', 'eda_status'] : ['eda_status'],
                ...(operation
                  ? {next_action: {name: 'eda_operation', arguments: {operation_id: operation.id}}}
                  : {}),
              }
            : null;
          trace(
            failed ??
              (operation?.claimed
                ? {
                    operationId: operation.id,
                    executionStatus: 'failed',
                    deliveryStatus: 'available',
                    evidence_refs: [
                      evidenceReference('operations/' + operation.id + '/operation.json'),
                    ],
                  }
                : null),
            error,
          );
          log(
            `[tool] ${spec.name} session=${session.sessionId} failed: ${error?.message || error}`,
          );
          // A failed mutating call (e.g. eda_begin rejected by the engine) still
          // changes durable state, so refresh the client projection as well.
          if (spec.refreshClientState !== false)
            scheduleClientStateRefresh({workspace: store.workspace, log});
          if (failed) return failed;
          if (operation?.claimed)
            throw Object.assign(
              Error(message + ' [operationId=' + operation.id + ']', {cause: error}),
              {code: error?.code},
            );
          if (error instanceof Error) throw error;
          if (exec.signal?.aborted)
            throw Error('ABORTED: Wait cancelled. Check persistent runs with eda_status.');
          throw Error(
            typeof error?.message === 'string'
              ? error.message
              : typeof error === 'string'
                ? error
                : JSON.stringify(error) || 'Unknown tool error',
          );
        } finally {
          if (admissionLease) session.admissionInProgress = false;
          if (authorized && costSpanInHost(spec.name, args)) {
            try {
              recordCost(costDirectory(session.taskDir, task), {
                kind: 'tool',
                phase,
                startedAt: started,
                endedAt: Date.now(),
                tool: spec.name,
              });
            } catch (error) {
              log('[cost] tool receipt write failed: ' + error.message);
            }
          }
          if (authorized && task && updatesAttemptLedger.has(spec.name)) {
            try {
              refreshAttemptLedger(session);
            } catch (error) {
              log('[attempt ledger] ' + error.message);
            }
          }
        }
      },
    });
    if (spec.name === 'eda_advance') advanceTool = definition;
    ctx.tools.register(definition);
    toolsInventory.push(spec.name);
    return definition;
  };
}
