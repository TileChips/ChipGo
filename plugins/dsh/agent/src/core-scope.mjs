import {taskSupportsOptimization} from '../../../../engine/runner/optimization-binding.mjs';

export function scopeOf(session, task = session.task()) {
  return task?.requirementHash ? confirmedScope(session, task) : null;
}

export function confirmedScope(session, task = session.task()) {
  if (
    !session.taskDir ||
    !session.sessionId ||
    !task?.id ||
    !Number.isSafeInteger(task.version) ||
    task.version < 1 ||
    task.requirementsStatus !== 'confirmed' ||
    task.confirmation?.sessionId !== session.sessionId ||
    !taskSupportsOptimization(session, task)
  )
    return null;
  return {
    owner: session.sessionId,
    task: task.id,
    version: task.version,
    hash: task.requirementHash ?? null,
  };
}
