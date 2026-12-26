// Scope and access come from the trusted binding, never the tool input.
export function createCore({loadScope, canRead, readSummary}) {
  return {
    async summary(request) {
      if (request?.api !== 1) throw Error('CORE_API');
      const {taskId, version} = request;
      const {owner, task, hash, version: revision} = (await loadScope()) ?? {};
      if (
        ![owner, task, hash].every((v) => typeof v === 'string' && v.length) ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        version !== revision ||
        taskId !== task
      )
        throw Error('STALE_SCOPE');
      const scope = Object.freeze({owner, task, version, hash});
      async function checkScope() {
        const current = await loadScope();
        if (!current || Object.keys(scope).some((key) => current[key] !== scope[key]))
          throw Error('STALE_SCOPE');
      }
      if ((await canRead(scope)) !== true) throw Error('DENIED');
      await checkScope();
      const value = await readSummary(scope);
      await checkScope();
      return value;
    },
  };
}
