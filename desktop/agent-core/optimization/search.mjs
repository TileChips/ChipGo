import {hash} from '../state/database.mjs';
import {optimizationPatch} from '../../harness/optimization-binding.mjs';

import {powerMismatch} from '../../harness/engineering-evidence.mjs';
function mismatch(a, b, key) {
  if (!a?.basis || a.basis !== b?.basis) return ['design-basis-mismatch'];
  if (!a.stage || a.stage !== b.stage) return ['stage-mismatch'];
  if (!Number.isFinite(a.metrics[key]) || !Number.isFinite(b.metrics[key]))
    return ['missing-' + key];
  return key === 'powerW' ? powerMismatch(a.powerBasis, b.powerBasis) : [];
}
const direction = {
  setupNs: 1,
  holdNs: 1,
  areaUm2: -1,
  powerW: -1,
  wirelengthUm: -1,
  capViolations: -1,
  slewViolations: -1,
  overflow: -1,
  drc: -1,
};
function comparable(a, b) {
  return !!(a && b && a.basis && a.basis === b.basis && a.stage === b.stage);
}
export function delta(a, b) {
  if (!comparable(a, b)) return {};
  return Object.fromEntries(
    Object.keys(direction)
      .filter((k) => !mismatch(a, b, k).length)
      .map((k) => [k, b.metrics[k] - a.metrics[k]]),
  );
}
export function propose(input, snapshot, task, author, profile) {
  if (!snapshot?.evidence?.length || !input || !snapshot.config)
    throw Error('Missing frozen inputs or evidence');
  const {
    cause,
    expected,
    changes,
    guardrails = [],
    counterevidence,
    falsification,
    evidence,
    target = 'design',
    intermediate,
  } = input;
  const metric = (m) => Object.hasOwn(direction, m?.metric);
  if (
    ![cause, counterevidence, falsification, target].every(
      (x) => typeof x === 'string' && x.trim() && x.length <= 1600,
    ) ||
    !metric(expected) ||
    !Number.isFinite(expected.minGain) ||
    expected.minGain <= 0 ||
    (intermediate &&
      (!metric(intermediate) ||
        !Number.isFinite(intermediate.minGain) ||
        intermediate.minGain <= 0)) ||
    !Array.isArray(guardrails) ||
    guardrails.length > 8 ||
    guardrails.some((g) => !metric(g) || !Number.isFinite(g.maxRegression) || g.maxRegression < 0)
  )
    throw Error(
      'Provide cause, counterevidence, falsification, expected {metric,minGain} and valid guardrails',
    );
  if (
    !Array.isArray(evidence) ||
    !evidence.length ||
    evidence.some((id) => !snapshot.evidence.some((e) => e.id === id))
  )
    throw Error('Unknown snapshot evidence');
  if (target !== 'design' && !snapshot.objects?.includes(target))
    throw Error('Unknown target object');
  if (
    !changes ||
    Array.isArray(changes) ||
    !Object.keys(changes).length ||
    (!profile?.adapters &&
      Object.keys(changes).some((k) => hash(changes[k]) === hash(snapshot.config[k] ?? null)))
  )
    throw Error('Supply a changed implementation parameter');
  const {earliestStage} = optimizationPatch(profile, snapshot.config, changes, task);
  return {
    author,
    snapshot: snapshot.id,
    target,
    cause,
    expected,
    changes,
    guardrails,
    counterevidence,
    falsification,
    evidence,
    earliestStage,
    intermediate,
  };
}
export function assess(h, a, b, applied) {
  const changes = delta(a, b);
  const gain = (m) => direction[m.metric] * changes[m.metric];
  const unknown = {status: 'INCONCLUSIVE', cause: 'unverified'};
  if (!applied || ![h.expected, ...h.guardrails].every((m) => Number.isFinite(gain(m))))
    return {
      ...unknown,
      reasons: applied
        ? [h.expected, ...h.guardrails].flatMap((m) => mismatch(a, b, m.metric))
        : ['unverified-action'],
    };
  const supported =
    gain(h.expected) >= h.expected.minGain &&
    h.guardrails.every((g) => gain(g) >= -g.maxRegression);
  return {
    status: supported ? 'SUPPORTED' : 'REFUTED',
    changes,
    cause:
      supported && h.intermediate && gain(h.intermediate) >= h.intermediate.minGain
        ? 'consistent'
        : 'unverified',
  };
}
export function dominates(a, b, keys) {
  if (!comparable(a, b) || a.accepted !== b.accepted) return false;
  const diff = delta(b, a);
  return (
    keys.every((k) => diff[k] * direction[k] >= 0) && keys.some((k) => diff[k] * direction[k] > 0)
  );
}
export function frontier(rows, objective = {mode: 'pareto'}) {
  const accepted = rows.filter((s) => s.accepted);
  const pool = accepted.length ? accepted : rows;
  const goals = {area: 'areaUm2', power: 'powerW', timing: 'setupNs'};
  const keys = accepted.length
    ? objective.mode === 'weighted'
      ? Object.keys(objective.weights).map((k) => goals[k])
      : goals[objective.mode]
        ? [goals[objective.mode]]
        : ['areaUm2', 'powerW']
    : ['drc', 'overflow', 'setupNs', 'holdNs', 'capViolations', 'slewViolations'].filter((k) =>
        pool.some((a) => Number.isFinite(a.metrics[k])),
      );
  // An incomplete observation cannot win by being impossible to compare.
  if (!keys.length) return [];
  const measured = pool.filter((s) => keys.every((k) => !mismatch(s, s, k).length));
  const pareto = measured.filter((a) => !measured.some((b) => dominates(b, a, keys)));
  return pareto.map((r) => r.id);
}
export function promotion(reference, incumbent, candidate, compare) {
  if (!candidate?.accepted || !reference?.accepted || !incumbent?.accepted)
    throw Error('Independent acceptance required');
  const cumulative = compare(reference, candidate),
    current = compare(incumbent, candidate);
  if (
    cumulative.basis !== 'matched' ||
    current.basis !== 'matched' ||
    cumulative.objectiveDecision.violations.length ||
    !current.improvement
  )
    throw Error('No verified improvement within fixed baseline limits');
  return {
    reference: reference.id,
    previous: incumbent.id,
    candidate: candidate.id,
    cumulative: cumulative.delta,
    current: current.delta,
  };
}
export function termination({
  cancelled,
  exhausted,
  accepted,
  optimize,
  noProgress = 0,
  limit = 3,
  blocked,
  complete,
}) {
  if (cancelled) return 'CANCELLED';
  if (accepted && !optimize) return 'ACCEPTED';
  if (complete && accepted) return 'OPTIMIZATION_COMPLETE';
  if (exhausted) return 'BUDGET_EXHAUSTED';
  if (noProgress >= limit) return 'NO_PROGRESS';
  return blocked ?? null;
}
