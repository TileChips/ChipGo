// An operation key identifies a submission. Only the bound host can authorize it.
export async function dispatchFork(request, ports) {
  if (
    request?.api !== 1 ||
    typeof request.taskId !== 'string' ||
    !request.taskId ||
    !Number.isSafeInteger(request.version) ||
    request.version < 1 ||
    typeof request.operationKey !== 'string' ||
    !/^[\w.:-]{1,128}$/.test(request.operationKey) ||
    !request.args ||
    typeof request.args !== 'object' ||
    Array.isArray(request.args)
  )
    throw Error('INVALID_REQUEST');
  if (typeof ports?.authorizeFork !== 'function' || typeof ports.runOnce !== 'function')
    throw Error('DENIED');
  const command = structuredClone(request);
  const scope = await ports.authorizeFork(command);
  if (
    typeof scope?.owner !== 'string' ||
    !scope.owner ||
    typeof scope.hash !== 'string' ||
    !scope.hash ||
    scope.task !== command.taskId ||
    scope.version !== command.version
  )
    throw Error('DENIED');
  return ports.runOnce(scope, command);
}
