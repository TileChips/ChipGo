import {equal} from '../canonical.mjs';
import {powerMismatch} from '../adapters/power.mjs';
import {enriched} from '../state/evaluation.mjs';

const MAX_RESULTS = 5;

function matchesControl(original, reference) {
  if (!original || !reference) return false;
  if (original.id === reference.id) return true;
  return (
    original.basis === reference.basis &&
    original.stage === reference.stage &&
    equal(original.config, reference.config) &&
    original.evidence?.length > 0 &&
    reference.evidence?.length > 0 &&
    enriched(original, [reference]) === reference
  );
}

// Only surface the current assessment of each experiment. The original objective
// travels with its outcome, even when a later proposal changes the threshold.
export function recall(view, source, proposal, validate) {
  if (!source?.basis || !source.stage || !source.config) return [];
  const hypotheses = new Map(view.hypothesis.map((h) => [h.id, h]));
  const snapshots = new Map(view.snapshot.map((s) => [s.id, s]));
  const hits = [];
  const control = proposal?.control ? snapshots.get(proposal.control) : source;
  for (const result of view.conclusion) {
    const h = hypotheses.get(result.hypothesis);
    const base = snapshots.get(h?.snapshot);
    const candidate = snapshots.get(result.snapshot);
    if (!h || !base || !candidate || result.applied !== true || result.phase !== 'evaluated')
      continue;
    if (
      proposal &&
      (h.target !== proposal.target ||
        h.expected.metric !== proposal.expected.metric ||
        !Object.keys(h.changes).some((key) => Object.hasOwn(proposal.changes, key)))
    )
      continue;
    if (
      base.basis !== source.basis ||
      source.stage !== base.stage ||
      !equal(source.config, base.config)
    )
      continue;
    const original = h.control ? snapshots.get(h.control) : base;
    const reference = snapshots.get(result.control);
    if (
      !matchesControl(original, reference) ||
      (proposal && (h.control || proposal.control) && !matchesControl(control, reference)) ||
      reference.basis !== candidate.basis ||
      reference.stage !== candidate.stage
    )
      continue;
    const criteria = [h.expected, ...h.guardrails, ...(h.intermediate ? [h.intermediate] : [])];
    if (
      criteria.some((x) => x.metric === 'powerW') &&
      (powerMismatch(reference.powerBasis, candidate.powerBasis).length ||
        (!h.control && powerMismatch(source.powerBasis, reference.powerBasis).length))
    )
      continue;
    const exact =
      !!proposal &&
      equal(h.changes, proposal.changes) &&
      equal(h.expected, proposal.expected) &&
      equal(h.guardrails, proposal.guardrails) &&
      equal(h.intermediate, proposal.intermediate);
    hits.push({h, base, original, reference, candidate, result, exact});
  }
  const items = [];
  for (const {h, base, original, reference, candidate, result, exact} of hits.sort(
    (a, b) => b.exact - a.exact,
  )) {
    try {
      for (const snapshot of new Set([base, original, reference, candidate])) validate(snapshot);
    } catch {
      continue; // The historical evidence may no longer be available.
    }
    items.push({
      match: exact ? 'same-change-and-criteria' : 'related',
      hypothesis: h.id,
      experiment: result.experiment,
      snapshot: candidate.id,
      control: reference.id,
      target: h.target,
      changes: h.changes,
      expected: h.expected,
      guardrails: h.guardrails,
      ...(h.intermediate ? {intermediate: h.intermediate} : {}),
      status: result.status,
      delta: result.changes,
      cause: result.cause,
      accepted: candidate.accepted === true,
    });
    if (items.length === MAX_RESULTS) break;
  }
  return items;
}
