import {hash} from './database.mjs';
import {assess, dominates, delta} from '../optimization/search.mjs';
const RULE = 'metric-comparison-v3';
export function lifecycle(r) {
  if (!r) return 'pending';
  if (r.status === 'cancelled') return 'cancelled';
  if (r.accepted || r.failure?.category === 'independent_acceptance_failed') return 'sealed';
  if (['closed', 'interrupted'].includes(r.status)) return 'recoverable';
  if (r.failure) return 'execution-failed';
  return 'pending';
}
export function currentConclusions(records) {
  const older = new Set(records.map((r) => r.supersedes).filter(Boolean)),
    seen = new Set();
  return records.filter((r) => {
    if (older.has(r.id) || seen.has(r.experiment)) return false;
    seen.add(r.experiment);
    return true;
  });
}
export function evaluateVersion(exp, h, control, row, applied, previous, formal = null) {
  const state = lifecycle(row);
  let result = {status: 'INCONCLUSIVE', reasons: [state], cause: 'unverified'};
  let phase = state;
  if (state === 'sealed') {
    result = assess(h, control, row, applied);
    const power = [h.expected, ...h.guardrails].some((m) => m.metric === 'powerW');
    if (power && formal && !formal.powerComparable)
      result = {status: 'INCONCLUSIVE', reasons: formal.powerReasons, cause: 'unverified'};
    phase = result.status === 'INCONCLUSIVE' ? 'awaiting-evidence' : 'evaluated';
  }
  const version = {
    rule: RULE,
    experiment: exp.id,
    hypothesis: h.id,
    control: control?.id ?? null,
    snapshot: row.id,
    phase,
    applied,
    proof: hash([
      control?.evidence,
      row.evidence,
      control?.metrics,
      row.metrics,
      control?.powerBasis,
      row.powerBasis,
      result,
    ]),
  };
  const id = hash(version);
  if (previous?.id === id) return previous;
  const d = delta(control, row);
  const improved =
    phase === 'evaluated' &&
    result.status === 'SUPPORTED' &&
    (formal
      ? formal.improvement
      : (row.accepted && !control?.accepted) ||
        d.drc < 0 ||
        d.overflow < 0 ||
        dominates(row, control, ['setupNs', 'holdNs']));
  return {
    ...version,
    ...result,
    id,
    round: exp.round ?? exp.base ?? exp.id,
    improved,
    supersedes: previous?.id ?? null,
  };
}
export function roundState(records, experiments = []) {
  const pending = new Set(
    experiments
      .filter((e) =>
        ['pending', 'running', 'recoverable', 'awaiting-evidence'].includes(e.phase ?? e.status),
      )
      .map((e) => e.round ?? e.base ?? e.id),
  );
  const rounds = new Map();
  for (const r of currentConclusions(records)) {
    const round = r.round ?? r.experiment;
    if (pending.has(round) || r.status === 'INCONCLUSIVE' || r.phase !== 'evaluated') continue;
    const prev = rounds.get(round);
    rounds.set(round, {
      at: Math.max(prev?.at ?? 0, r.at ?? 0),
      gain: prev?.gain || r.improved === true,
    });
  }
  let stagnant = 0;
  for (const r of [...rounds.values()].sort((a, b) => b.at - a.at)) {
    if (r.gain) break;
    stagnant++;
  }
  return {stagnant, completed: rounds.size, pending: pending.size};
}
export function seal(s) {
  const files = Object.fromEntries(
    s.evidence
      .filter((e) =>
        [
          'input-lock.json',
          'input/config.json',
          'input/task-requirements.json',
          'verdict.json',
          'input/runs/flow/final/metrics.json',
        ].includes(e.path),
      )
      .map((e) => [e.path, e.sha]),
  );
  return hash([s.scope, s.runId, s.tag, s.attempt, s.acceptanceId, files]);
}
export function enriched(s, rows) {
  if (lifecycle(s) !== 'sealed') return s;
  return (
    rows.find(
      (r) =>
        r.accepted === s.accepted &&
        lifecycle(r) === 'sealed' &&
        seal(r) === seal(s) &&
        (!s.controller || s.controller === r.controller) &&
        (!s.powerBasis || hash(s.powerBasis) === hash(r.powerBasis ?? null)) &&
        s.evidence.every(
          (e) => !e.path.startsWith('power-') || r.evidence.some((k) => e.id === k.id),
        ),
    ) ?? s
  );
}
