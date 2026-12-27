import fs from 'node:fs';
import path from 'node:path';
import {replacementBudget} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {sendRunRequest, engineRunDir} from '../runs.mjs';
import {attemptVerdictForTag} from '../results/verdict.mjs';

// Replacing a run must preserve the prior contract, retry budget and input lineage.
export async function resolvePreviousRun({active, args, session, workspace, signal}) {
  let previous = null,
    previousState = null,
    remainingAttempts = session.remainingAttempts;
  const rerun = args.rerun_reason !== undefined;
  if (
    rerun &&
    (typeof args.rerun_reason !== 'string' ||
      !args.rerun_reason.trim() ||
      args.rerun_reason.length > 2400)
  )
    throw Error('rerun_reason must explain the explicit same-contract rerun');
  if (rerun && args.recovery_reason)
    throw Error('rerun_reason and recovery_reason are separate operations');
  if (active) {
    previous = active;
    if (active.live) {
      previousState = await sendRunRequest(
        session,
        active.runId,
        'state',
        {},
        {signal: signal, timeoutMs: 120000},
      );
    } else {
      previousState = active.state?.engineState ?? null;
    }
    if (!previousState)
      throw Error('Persistent run status unreadable. Check eda_status before replacing the run.');
    if (rerun) {
      const accepted = attemptVerdictForTag(workspace, active.run.tag, previousState.attempt);
      if (
        active.live ||
        accepted?.passed !== true ||
        previousState.current_verdict?.passed !== true
      )
        throw Error('Explicit rerun requires a terminal independently accepted run');
    } else
      remainingAttempts = replacementBudget(
        previousState,
        args.recovery_reason,
        remainingAttempts,
        active.status,
      );
  }
  if (rerun && !active) throw Error('rerun_reason requires an existing accepted run');
  const projectPath = typeof args.project_path === 'string' ? args.project_path : '';
  if (!session.task() && !projectPath)
    throw Error(
      'No work copy. Select the design directory with project_prepare or provide project_path in eda_begin.',
    );
  const previousInput =
    previous && Number.isInteger(previousState?.attempt)
      ? path.join(
          engineRunDir(workspace, previous.run.tag),
          'attempt-' + String(previousState.attempt).padStart(2, '0'),
          'input',
        )
      : null;
  const historicalPolicy = previousInput
    ? readJson(path.join(previousInput, 'task-requirements.json'), {}).verificationPolicy
    : undefined;
  const repairWorkload =
    args.recovery_reason &&
    ['power_analysis_failed', 'power_workload_preflight'].includes(
      previousState?.stage_failure?.category,
    );
  const previousPowerInput =
    !repairWorkload && previousInput && fs.existsSync(previousInput) ? previousInput : null;

  return {
    previous,
    previousState,
    remainingAttempts,
    rerun,
    projectPath,
    historicalPolicy,
    previousPowerInput,
  };
}
