// Lifecycle cleanup is not verification. Keep old evidence immutable and normalize
// only its display/API projection so historic idle shutdowns are not repair issues.
export const IDLE_NOTE = 'Released idle resources. Acceptance unchanged.';
export function isIdleNotice(error) {
  return error === '空闲超时：后台运行已关闭，未完成流程不声称通过' ||
    error === 'Idle timeout. The unfinished run was closed without claiming success.';
}
export function executionError(error) {
  return isIdleNotice(error) ? null : error || null;
}
export function authoritativePassed(verdict, fallback = null) {
  if (verdict?.acceptance_schema === 2 && verdict.electrical_pass !== true) return false;
  if (verdict?.result_status === 'PASS' || verdict?.result_status === 'PASS_WITH_LIMITATIONS') return true;
  if (verdict?.result_status === 'FAIL' || verdict?.result_status === 'INCOMPLETE' || verdict?.result_status === 'INVALID_BENCHMARK') return false;
  if (typeof verdict?.passed === 'boolean') return verdict.passed;
  return fallback;
}
export function acceptanceSummary(summary, verdict) {
  const checks = ['passed', 'rtl2gds_complete', 'functional_pass', 'physical_pass', 'timing_pass', 'electrical_pass'];
  if (!summary && typeof verdict?.result_status !== 'string' && !checks.some(key => typeof verdict?.[key] === 'boolean')) return null;
  const legacyClose = summary?.error === 'Agent 回合结束，当前实现未通过完整独立验收' ||
    summary?.error === 'Agent turn finished without complete independent acceptance';
  const result = {...summary};
  for (const key of checks) {
    const prior = !legacyClose && typeof summary?.[key] === 'boolean' ? summary[key] : null;
    result[key] = key === 'passed' ? authoritativePassed(verdict, prior) : typeof verdict?.[key] === 'boolean' ? verdict[key] : prior;
  }
  if (verdict?.verification_policy === 'physical-signoff') result.functional_pass = null;
  // A skipped comparison has an explicit null result. Never revive a match
  // from an older summary when re-verification changes the LVS scope.
  if (verdict && (Object.hasOwn(verdict, 'lvs_mode') || Object.hasOwn(verdict, 'lvs_pass'))) {
    result.lvs_mode = verdict.lvs_mode ?? verdict.lvs_verification?.mode ?? null;
    result.lvs_pass = typeof verdict.lvs_pass === 'boolean' ? verdict.lvs_pass : null;
  }
  // result_status is authoritative in the verifier record.  A stale summary
  // may still say PASS after a later re-verification classified the benchmark
  // as INVALID_BENCHMARK, so never let the old field win.
  if (typeof verdict?.result_status === 'string') result.result_status = verdict.result_status;
  if (typeof verdict?.invalid_benchmark === 'boolean') result.invalid_benchmark = verdict.invalid_benchmark;
  if (typeof verdict?.acceptance_id === 'string') result.acceptance_id = verdict.acceptance_id;
  if (legacyClose) result.error = null;
  return result;
}
