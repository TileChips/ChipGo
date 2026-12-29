import path from 'node:path';
import {authoritativePassed} from '../../../shared/result-state.mjs';
import {engineRunsRoot, readResultJson} from './files.mjs';

/** Compact real verifier verdict for one attempt (null when no verdict file exists). */
export function attemptVerdictForTag(workspace, tag, n) {
  if (!Number.isInteger(n) || n < 1 || !/^[A-Za-z0-9_-]{1,60}$/.test(String(tag || '')))
    return null;
  const attemptDir = `attempt-${String(n).padStart(2, '0')}`;
  const verdict = readResultJson(
    path.join(engineRunsRoot(workspace), tag, attemptDir, 'verdict.json'),
    null,
  );
  if (!verdict || typeof verdict !== 'object') return null;
  const asBool = (value) => (typeof value === 'boolean' ? value : null);
  const problems = Array.isArray(verdict.problems)
    ? verdict.problems.filter((item) => typeof item === 'string')
    : null;
  return {
    attempt: n,
    passed: authoritativePassed(verdict, null),
    resultStatus: typeof verdict.result_status === 'string' ? verdict.result_status : null,
    rtl2gdsComplete: asBool(verdict.rtl2gds_complete),
    functionalPass: asBool(verdict.functional_pass),
    physicalPass: asBool(verdict.physical_pass),
    lvsMode: typeof verdict.lvs_mode === 'string' ? verdict.lvs_mode : null,
    lvsPass: asBool(verdict.lvs_pass),
    timingPass: asBool(verdict.timing_pass),
    delivery_completeness: verdict.delivery_completeness || null,
    agent_process_quality: verdict.agent_process_quality || null,
    metrics: verdict.metrics || null,
    verifierExit: Number.isFinite(verdict.verifier_exit) ? verdict.verifier_exit : null,
    problems: problems ? problems.slice(0, 24) : null,
    problemsTruncated: problems ? problems.length > 24 : false,
  };
}
