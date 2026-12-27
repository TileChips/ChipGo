import {apiError, bodyOf, sameSecret} from './request.mjs';

export async function operationRoutes({
  req,
  route,
  records,
  url,
  send,
  offset,
  limit,
  parts,
  adapter,
  active,
  approvalToken,
}) {
  if (req.method === 'GET' && route === 'operations') {
    const rows = [...records.values()]
      .filter(
        (op) =>
          !url.searchParams.has('sessionId') || op.sessionId === url.searchParams.get('sessionId'),
      )
      .reverse();
    return send(200, {
      operations: rows
        .slice(offset, offset + limit)
        .map(({result, arguments: args, answers, ...summary}) => summary),
      total: rows.length,
    });
  }
  if (parts[1] === 'operations' && /^[a-f0-9]{64}$/.test(parts[2] || '')) {
    const op = records.get(parts[2]);
    if (!op) throw apiError(404, 'NOT_FOUND', 'Unknown operation');
    if (req.method === 'GET' && parts.length === 3) {
      const harness = adapter.operationStatus?.(op.sessionId, 'api-' + op.id);
      return send(200, harness ? {...op, harness} : op);
    }
    if (req.method === 'POST' && parts[3] === 'cancel' && parts.length === 4) {
      await bodyOf(req);
      active.get(op.id)?.controller.abort(Error('Cancelled by external API caller'));
      return send(202, {
        id: op.id,
        status: op.status,
        cancellationRequested: active.has(op.id),
        note: 'Cancellation is cooperative; inspect final state. Detached EDA runs require eda_cancel.',
      });
    }
    if (req.method === 'POST' && parts[3] === 'answer' && parts.length === 4) {
      if (!sameSecret(req.headers['x-eda-approval-token'], approvalToken))
        throw apiError(
          403,
          'HUMAN_APPROVAL_REQUIRED',
          'Separate operator approval credential required; do not auto-answer',
        );
      const body = await bodyOf(req);
      if (body.humanConfirmed !== true)
        throw apiError(
          400,
          'HUMAN_APPROVAL_REQUIRED',
          'Relay an actual human answer with humanConfirmed: true',
        );
      const live = active.get(op.id);
      if (!live?.reply) throw apiError(409, 'STALE_QUESTION', 'No pending question');
      live.reply(body.answer, body.questionId);
      return send(200, {id: op.id, status: op.status});
    }
  }
  throw apiError(404, 'NOT_FOUND', 'Unknown endpoint');
}
