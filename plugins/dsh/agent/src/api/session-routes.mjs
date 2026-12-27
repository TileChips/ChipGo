import {key, bodyOf, sha, sameSecret, apiError} from './request.mjs';

export async function sessionRoutes({
  req,
  route,
  send,
  adapter,
  offset,
  limit,
  token,
  parts,
  operatorToken,
  approvalToken,
  startOperation,
}) {
  if (req.method === 'GET' && route === 'sessions')
    return send(200, await adapter.sessions({offset, limit}));
  if (req.method === 'POST' && route === 'sessions') {
    const requestKey = key(req),
      body = await bodyOf(req);
    // EDA evidence is workspace-wide, while profiles have separate session
    // stores. Salt identities per API credential so two profiles reusing
    // a client key cannot inherit each other's confirmed task vault.
    const digest = sha(token + '\0' + requestKey).slice(0, 32);
    const sessionId =
      'session-' +
      [
        digest.slice(0, 8),
        digest.slice(8, 12),
        digest.slice(12, 16),
        digest.slice(16, 20),
        digest.slice(20),
      ].join('-');
    return send(
      201,
      await adapter.createSession({
        id: sessionId,
        cwd: body.cwd,
      }),
    );
  }
  if (parts[1] === 'sessions' && /^[A-Za-z0-9_-]{1,120}$/.test(parts[2] || '')) {
    const sessionId = parts[2];
    if (req.method === 'GET' && parts.length === 3)
      return send(200, await adapter.session(sessionId));
    if (req.method === 'GET' && parts[3] === 'events' && parts.length === 4)
      return send(200, await adapter.events(sessionId, {offset, limit}));
    if (req.method === 'POST' && parts[3] === 'file-review' && parts.length === 4) {
      if (!sameSecret(req.headers['x-eda-operator-token'], operatorToken))
        throw apiError(
          403,
          'OPERATOR_REQUIRED',
          'Project file review requires an operator credential',
        );
      return send(200, await adapter.fileReview(sessionId, await bodyOf(req)));
    }
    if (req.method === 'POST' && parts[3] === 'tools' && parts.length === 4) {
      const requestKey = key(req),
        body = await bodyOf(req);
      if (
        typeof body.name !== 'string' ||
        !body.arguments ||
        typeof body.arguments !== 'object' ||
        Array.isArray(body.arguments)
      )
        throw apiError(400, 'INVALID_CALL', 'Expected name and arguments object');
      if (
        body.name === 'eda_apply_optimization' &&
        body.arguments.direct === true &&
        !sameSecret(req.headers['x-eda-operator-token'], operatorToken)
      )
        throw apiError(
          403,
          'OPERATOR_REQUIRED',
          'Direct optimization requires an operator credential',
        );
      if (body.humanRequest !== undefined) {
        if (
          !sameSecret(req.headers['x-eda-approval-token'], approvalToken) ||
          body.humanConfirmed !== true
        )
          throw apiError(
            403,
            'HUMAN_APPROVAL_REQUIRED',
            'Requirement changes require an actual human request and operator credential',
          );
        if (
          typeof body.humanRequest !== 'string' ||
          !body.humanRequest.trim() ||
          body.humanRequest.length > 12000
        )
          throw apiError(
            400,
            'INVALID_HUMAN_REQUEST',
            'Supply the actual current human requirement-change request',
          );
      }
      await adapter.session(sessionId);
      return send(
        202,
        startOperation(sessionId, body.name, body.arguments, requestKey, body.humanRequest),
      );
    }
  }
  throw apiError(404, 'NOT_FOUND', 'Unknown endpoint');
}
