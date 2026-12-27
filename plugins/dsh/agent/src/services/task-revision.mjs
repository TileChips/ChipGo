import projectFiles from '../../../shared/project-files.cjs';
import {
  validateDefinition,
  publicTask,
  remember,
  reviseRequirements,
  confirmedRevision,
} from '../../../../../engine/runner/api/tasks.mjs';
import {resolveFlow} from '../../../../../engine/runner/api/execution.mjs';
import {platformId} from '../../../../../engine/runner/platforms.mjs';
import {closeRun} from '../runs.mjs';
import {runPort} from '../run-port.mjs';

export async function reviseTask({
  args,
  session,
  before,
  userRequest,
  requestConfirmation,
  signal,
  callId,
  log,
}) {
  let authorization = null;
  const addsPdk = Object.hasOwn(args.changes || {}, 'pdk');
  if (addsPdk) {
    const savedSpec = projectFiles.readSpecFile({cwd: before.sourceFolder});
    if (
      savedSpec.ok &&
      savedSpec.spec?.pdk &&
      platformId(savedSpec.spec.pdk) !== platformId(args.changes.pdk)
    )
      throw Error('Task PDK differs from the saved specification');
  }
  if (
    addsPdk ||
    Object.hasOwn(args.changes || {}, 'flowProfile') ||
    !args.user_quote?.trim() ||
    !userRequest.includes(args.user_quote.trim())
  ) {
    if (args.expected_version !== before.version) throw Error('Task version changed');
    validateDefinition({
      ...before.definition,
      ...args.changes,
      ...(args.changes.flowProfile
        ? {pdk: resolveFlow(args.changes.flowProfile).technology.pdk}
        : {}),
    });
    const a = await requestConfirmation();
    signal?.throwIfAborted();
    if (!a)
      return {changed: false, task: publicTask(session.taskDir), reason: 'Change not confirmed'};
    authorization = confirmedRevision(args, {
      at: new Date().toISOString(),
      sessionId: session.sessionId,
      callId: callId,
      questionId: 'requirements_revision',
      changes: args.changes,
      answer: a,
    });
  }
  const task = reviseRequirements(
    session.taskDir,
    {
      expected_version: args.expected_version,
      changes: args.changes,
      reason: args.reason,
      user_quote: args.user_quote,
    },
    userRequest,
    authorization,
  );
  if (task.version === before.version) return {changed: false, task: publicTask(session.taskDir)};
  const active = runPort(session).currentRun();
  if (active?.live) await closeRun(session, active.runId, {signal: signal});
  session.currentRunId = null;
  session.remainingAttempts = null;
  session.persist({
    currentRunId: null,
    remainingAttempts: session.remainingAttempts,
    currentImplementationHash: null,
  });
  await session.prepareWorkspace();
  remember(session.taskDir, {
    kind: 'task-revision',
    text: args.reason,
    evidence: [{path: 'versions/v' + task.version + '/revision.json'}],
  });
  log(`[task] revised to v${task.version} session=${session.sessionId}`);
  return {
    changed: true,
    task: publicTask(session.taskDir),
    instruction:
      'Task updated. Edit configuration, RTL or SDC in the new work copy before continuing.',
  };
}
