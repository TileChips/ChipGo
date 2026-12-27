import {event, hash} from './state/database.mjs';
import {delta} from './optimization/search.mjs';

function normalize(scope, receipt, before, after, now = Date.now()) {
  const {tool, operationId, transport, execution, wallMs, stage, timeout, partial} = receipt;
  const measurements = delta(before, after);
  const failed = execution === 'failed' || transport === 'failed',
    pending = transport === 'unknown' || ['pending', 'running', 'unknown'].includes(execution);
  const unresolved = timeout || pending || partial || !after;
  const recordIds = after?.evidence?.map((e) => e.id) ?? [];
  const violations = [];
  const drc = after?.metrics?.drc;
  if (drc > 0)
    violations.push({
      kind: 'DRC',
      count: drc,
      added: Number.isFinite(measurements.drc) ? measurements.drc : null,
    });
  for (const key of ['setupNs', 'holdNs'])
    if (after?.metrics?.[key] < 0 || measurements[key] < 0)
      violations.push({kind: key, value: after.metrics[key], change: measurements[key]});
  if (after?.failure) violations.push({kind: after.failure.category});
  const acceptance = after?.accepted ? 'passed' : after?.failure ? 'failed' : 'pending';
  const status = timeout
    ? 'timeout'
    : failed
      ? 'failed'
      : pending
        ? 'async'
        : unresolved
          ? 'partial'
          : 'observed';
  return {
    task: scope.task,
    version: scope.version,
    runId: after?.runId ?? null,
    attempt: after?.attempt ?? null,
    operationId: operationId ?? null,
    tool,
    transport,
    execution,
    stage: stage ?? after?.stage,
    at: now,
    wallMs,
    before: before?.id,
    after: after?.id,
    acceptance,
    measurements,
    observation: {status, acceptance, metrics: after?.metrics ?? {}},
    state_delta: {measurements, previous: before?.id, current: after?.id},
    evidence: recordIds,
    violations,
    uncertainty: unresolved ? [status] : [],
    cost: {wallMs: wallMs ?? null, secondsCumulative: after?.cost ?? null},
    recoverability: unresolved ? 'reconcile' : failed ? 'diagnose' : 'observed',
    next_actions: unresolved
      ? ['eda_operation', 'eda_status']
      : violations.length
        ? ['design_metrics', 'eda_evidence', 'eda_review']
        : after?.accepted
          ? ['experiment_compare', 'eda_report']
          : ['eda_review'],
  };
}
export function feedbackEvent(scope, receipt, before, after) {
  const f = normalize(scope, receipt, before, after);
  const key = hash([
    scope,
    receipt.operationId ?? receipt.callId ?? receipt.tool,
    f.observation.status,
    f.after,
  ]);
  return event('feedback', f, key);
}
