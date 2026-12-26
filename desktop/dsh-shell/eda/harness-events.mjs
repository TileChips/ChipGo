// DSH 0.4 alpha.1 sends one id; later Hosts can stop a batch. Validate the
// entire request before any agent is flushed or any durable run is cancelled.
export function sessionIdsOf(payload) {
  const single = Object.hasOwn(payload ?? {}, 'sessionId');
  const batch = Object.hasOwn(payload ?? {}, 'sessionIds');
  const ids = single ? [payload.sessionId] : payload?.sessionIds;
  if (single === batch || !Array.isArray(ids) || ids.length === 0) throw Error('STOP_PAYLOAD');
  const unique = [...new Set(ids)];
  if (unique.some((id) => typeof id !== 'string' || !id.trim())) throw Error('STOP_PAYLOAD');
  return unique;
}
