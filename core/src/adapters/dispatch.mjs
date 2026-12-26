import {randomBytes} from 'node:crypto';
import {checked} from '../contracts/index.mjs';
import {event, hash} from '../state/database.mjs';

// Facts come from the bound host. A caller cannot grant itself a task scope.
export function authorizeFork(scope, facts, budget) {
  if (
    !facts.approval ||
    facts.principal !== scope.owner ||
    facts.delegated ||
    facts.readOnly ||
    facts.approval.task !== scope.task ||
    facts.approval.version !== scope.version ||
    facts.approval.hash !== scope.hash
  )
    throw Error('DENIED');
  if (
    !Number.isSafeInteger(budget.attempts.remaining) ||
    budget.attempts.remaining <= 0 ||
    Object.values(budget.cost.workRemaining).some((v) => !Number.isFinite(v) || v <= 0)
  )
    throw Error('Operation or budget unavailable');
  return scope;
}

function requireSealed(s, source) {
  const {review} = source;
  const terminated =
    review?.source === 'model' && review.action === 'terminate' && review.attempt === s.attempt;
  const sealed =
    (source.status === 'completed' && s.accepted) ||
    (source.status === 'failed' && terminated) ||
    (source.status === 'cancelled' &&
      s.failure?.category === 'independent_acceptance_failed' &&
      terminated &&
      review.phase === 'failure' &&
      (!source.ssh || source.cancelConfirmed));
  if (
    !source.supportsOptimization ||
    !source.flowMatches ||
    !source.supervised ||
    source.verificationPolicy !== 'physical-signoff' ||
    source.tag !== s.tag ||
    !sealed ||
    source.live ||
    !source.activeId ||
    source.activeLive ||
    source.activeAction ||
    (!s.accepted && !s.failure)
  )
    throw Error('Seal the supervised physical run with a final evidence review before branching');
}

function requireReservation(view, key, cmd, reserve, pointers) {
  const row = view.reservation.find((r) => r.id === key);
  const pending = view.outbox.find((c) => c.id === key);
  if (
    !row ||
    row.closed ||
    Object.keys(reserve).some((name) => row[name] !== reserve[name]) ||
    pending?.status !== 'pending' ||
    pending.operationId !== cmd.operationId ||
    pending.tag !== cmd.tag ||
    view.pointers.active !== pointers.active ||
    view.pointers.baselineRevision !== pointers.baselineRevision ||
    view.pointers.revision !== cmd.revision + 1 ||
    view.stop[0]?.reason
  )
    throw Error('Stale experiment reservation');
}

// The host already claimed this operation. The unique experiment key also
// prevents a late report with a new operation ID from starting the same work.
export async function runFork(scope, {operationKey}, {s, h, p, db}, ports) {
  const source = ports.source();
  requireSealed(s, source);
  const plan = ports.preview();
  if (
    plan.checkpoint &&
    !s.evidence.some(
      (e) =>
        e.path === 'checkpoints/' + plan.checkpoint.stage + '.json' &&
        e.sha === plan.checkpoint.sha256,
    )
  )
    throw Error('Checkpoint not part of snapshot');
  const minimum = source.requiredMiB ?? 16384;
  const resources = await ports.probe(minimum);
  if (!resources?.ready) throw Error('Resource admission failed');
  await ports.confirm({run: s.runId, attempt: s.attempt, changes: h.changes, reason: h.cause});

  return ports.withLock(async () => {
    const budget = ports.recheck();
    const current = ports.source();
    requireSealed(s, current);
    if (
      current.activeId !== source.activeId ||
      current.beginHash !== source.beginHash ||
      ports.preview().revision !== plan.revision
    )
      throw Error('Stale branch');
    const key = hash([scope, s.runId, s.attempt, s.config, h.changes]);
    const tag = 'dsh-' + Date.now() + '-' + randomBytes(3).toString('hex');
    const checkpoint = plan.checkpoint && {
      baseline_attempt: s.attempt,
      checkpoint_stage: plan.checkpoint.stage,
    };
    const cmd = checked('experiment', {
      tag,
      base: s.id,
      round: h.round ?? s.id,
      hypothesis: h.id,
      changes: h.changes,
      checkpoint,
      operationId: operationKey,
      revision: p.revision,
      status: 'pending',
    });
    // The session owns one active run. Its full work budget stays reserved until a receipt closes it.
    const reserve = {...budget.cost.workRemaining, physical: 1, attempts: 1, memoryMiB: minimum};
    const limits = {
      ...reserve,
      attempts: budget.attempts.remaining,
      memoryMiB: resources.availableMiB ?? minimum,
    };
    await db.commit(
      [
        event('outbox', cmd, key),
        event('experiment', cmd, key),
        event('pointer', {value: s.id}, 'experimentBase'),
        event('reservation', reserve, key),
        event('pointer', {value: p.revision + 1}, 'revision'),
      ],
      {
        unique: key,
        active: p.active,
        revision: p.revision,
        baselineRevision: p.baselineRevision ?? null,
        reserve,
        limits,
      },
    );
    // The worker commit yields to the host. Recheck live authority and capacity
    // immediately before launch. Never retry an interrupted start automatically.
    requireReservation(await db.view(), key, cmd, reserve, p);
    ports.recheck();
    const {result, links} = await ports.startRun({
      tag,
      minimum,
      checkpoint,
      experiment: {
        request_id: key,
        reviewed_branch: !s.accepted,
        baseline_attempt: s.attempt,
        changes: h.changes,
        reason: h.cause,
        checkpoint_sha256: plan.checkpoint?.sha256 ?? null,
      },
    });
    await db.commit([
      event('outbox', {...cmd, status: 'linked', runId: result.runId, links}, key),
      event('reservation', {...reserve, runId: result.runId}, key),
      event('experiment', {...cmd, status: 'running', runId: result.runId}, key),
    ]);
    return {...result, experiment: key, checkpoint, started: true};
  });
}
