const finite = (n) => typeof n === 'number' && Number.isFinite(n);

export function optimizationObjective(value = {mode: 'pareto'}) {
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    Object.keys(value).some(
      (k) =>
        ![
          'mode',
          'weights',
          'max_area_pct',
          'max_power_pct',
          'min_setup_ns',
          'min_hold_ns',
        ].includes(k),
    ) ||
    !['pareto', 'area', 'power', 'timing', 'weighted'].includes(value.mode)
  )
    throw Error(
      'Invalid optimization objective',
    );
  for (const key of ['max_area_pct', 'max_power_pct', 'min_setup_ns', 'min_hold_ns'])
    if (
      value[key] !== undefined &&
      (!finite(value[key]) || (key.startsWith('min_') && value[key] < 0))
    )
      throw Error('Invalid objective constraint: ' + key);
  if (value.weights !== undefined || value.mode === 'weighted') {
    const w = value.weights;
    if (
      !w ||
      typeof w !== 'object' ||
      Array.isArray(w) ||
      Object.keys(w).some((k) => !['area', 'power', 'timing'].includes(k)) ||
      !Object.values(w).length ||
      Object.values(w).some((n) => !finite(n) || n < 0 || n > 1e6) ||
      Object.values(w).reduce((a, b) => a + b, 0) <= 0
    )
      throw Error('Positive finite optimization weights required');
  }
  return structuredClone(value);
}

export function objectiveDecision(value, changes, candidate, period) {
  const objective = optimizationObjective(value);
  const violations = [];
  for (const [key, actual, limit, op] of [
    ['area', changes.areaPct, objective.max_area_pct, 'max'],
    ['power', changes.powerPct, objective.max_power_pct, 'max'],
    ['setup', candidate.setup, objective.min_setup_ns ?? 0, 'min'],
    ['hold', candidate.hold, objective.min_hold_ns ?? 0, 'min'],
  ])
    if (
      limit !== undefined &&
      (!finite(actual) || (op === 'max' ? actual > limit : actual < limit))
    )
      violations.push(key);
  const values = {
    area: changes.areaPct,
    power: changes.powerPct,
    timing:
      finite(changes.setupNs) && finite(period) && period > 0
        ? (-changes.setupNs / period) * 100
        : null,
  };
  const selected =
    objective.mode === 'pareto'
      ? ['area', 'power']
      : objective.mode === 'weighted'
        ? Object.keys(objective.weights)
        : [objective.mode];
  if (selected.some((k) => !finite(values[k]))) violations.push('missing-objective-evidence');
  const score =
    objective.mode === 'weighted' && !violations.length
      ? selected.reduce((sum, k) => sum + objective.weights[k] * values[k], 0) /
        Object.values(objective.weights).reduce((a, b) => a + b, 0)
      : null;
  const improved =
    !violations.length &&
    (objective.mode === 'pareto'
      ? selected.every((k) => values[k] <= 0) && selected.some((k) => values[k] < 0)
      : objective.mode === 'weighted'
        ? score < 0
        : values[selected[0]] < 0);
  return {objective, improvement: improved, violations, score, normalizedChangesPct: values};
}
