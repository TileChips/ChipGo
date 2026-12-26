import {equal} from '../canonical.mjs';
export function powerIdentity(p) {
  if (!p) return null;
  const {
    method,
    measurement_type,
    activity_assumption,
    activity,
    coverage_scope,
    coverage,
    period_ns,
    workload_sha256,
    window,
    clock_activity,
  } = p;
  const fields = {
    method,
    measurement_type,
    activity_assumption,
    activity,
    coverage_scope,
    coverage,
    period_ns,
    workload_sha256,
    window,
    clock_activity,
    expected_corners: Array.isArray(p.expected_corners) ? [...p.expected_corners].sort() : [],
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
export function powerMismatch(left, right) {
  const a = powerIdentity(left),
    b = powerIdentity(right),
    reasons = [];
  for (const k of [
    'method',
    'measurement_type',
    'activity_assumption',
    'coverage_scope',
    'period_ns',
    'coverage',
    'activity',
    'clock_activity',
  ]) {
    if (
      !equal(a?.[k], b?.[k]) ||
      (!['activity', 'coverage', 'clock_activity'].includes(k) && !a?.[k])
    )
      reasons.push('power-basis-' + k);
  }
  if (
    a?.measurement_type === 'gate_vcd' &&
    (!/^[a-f0-9]{64}$/i.test(a.workload_sha256 ?? '') ||
      !a.window ||
      !Object.keys(a.window).length ||
      a.workload_sha256 !== b?.workload_sha256 ||
      !equal(a.window, b?.window))
  )
    reasons.push('power-workload-mismatch');
  if (!a?.expected_corners.length || !equal(a.expected_corners, b?.expected_corners))
    reasons.push('power-basis-corners');
  return reasons;
}
