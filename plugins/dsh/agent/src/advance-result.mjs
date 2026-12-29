// Bridge results are JSON; optional fields selected here must also be JSON.
const defined = value => Object.fromEntries(Object.entries(value).filter(([,v]) => v !== undefined));

// Keep large buses out of the model context. The complete attribution and
// structured repair lists remain in this attempt's verdict.json.
export function compactAntennaSources(sources) {
  if (!sources || !Array.isArray(sources.ports) || !Array.isArray(sources.macro_outputs)) return undefined;
  const {markers, attributed, ports, macro_outputs, macro_tie_inputs = [], unattributed} = sources;
  const limit = 8;
  return defined({markers, attributed, port_count:ports.length, macro_output_count:macro_outputs.length,
    ports:ports.slice(0,limit), macro_outputs:macro_outputs.slice(0,limit),
    macro_tie_input_count:macro_tie_inputs.length, macro_tie_inputs:macro_tie_inputs.slice(0,limit), unattributed,
    truncated:[ports, macro_outputs, macro_tie_inputs].some(list=>list.length>limit)});
}

// Keep exact affected pins on disk. Give the model the same source-class
// selection as the repair planner, without enumerating hundreds of pins.
export function suggestedRepairs(measured) {
  if (!measured) return measured;
  return Object.fromEntries(Object.entries(measured).map(([key, value]) =>
    [key, key.startsWith('ANTENNA_BUFFER_') && Array.isArray(value) && value.length ? ['*'] : value]));
}

export function compactAdvanceResult(response, runId, tag) {
  const s=response.state||{}, r=response.result||{};
  return defined({...response,runId,tag,state:defined({
    flowSchema:s.flowSchema,flowProfile:s.flowProfile,phase:s.phase,progress_version:s.progress_version,verificationPolicy:s.verificationPolicy,physical_stage_index:s.physical_stage_index,checkpoint:s.checkpoint,attempt:s.attempt,stage_index:s.stage_index,failed:s.failed,
    functional_pass:s.functional_pass,functional_deferred:s.functional_deferred,reviewed:s.reviewed,result_status:s.result_status,next_actions:s.next_actions,
    model_supervised:s.model_supervised,model_decision:s.model_decision,checkpoint_options:s.checkpoint_options,
    timing_evidence:s.timing_evidence, review_metrics:s.review_metrics, repair_parameters:s.repair_parameters, repair_observation:s.repair_observation,
    frontend_feedback:s.frontend_feedback,
    recovery:s.recovery,
    stage_failure:s.stage_failure,
    evidence:s.evidence,current_verdict:s.current_verdict?defined({passed:s.current_verdict.passed,result_status:s.current_verdict.result_status,acceptance_id:s.current_verdict.acceptance_id,failures:s.current_verdict.failures,checkCoverage:s.current_verdict.checkCoverage,repair_hints:s.current_verdict.repair_hints,electrical_diagnosis:s.current_verdict.electrical_diagnosis,
      electrical_checks:s.current_verdict.electrical_checks,electrical_repair:s.current_verdict.electrical_repair,
      measured_repairs:suggestedRepairs(s.current_verdict.measured_repairs),
      antenna_sources:compactAntennaSources(s.current_verdict.antenna_sources),
      lvs_diagnosis:s.current_verdict.lvs_diagnosis,
      lvs_mode:s.current_verdict.lvs_mode, lvs_pass:s.current_verdict.lvs_pass,
      macro_internals_verified:s.current_verdict.lvs_verification?.macro_internals_verified,
      physical_checks:s.current_verdict.physical_checks && Object.fromEntries(Object.entries(s.current_verdict.physical_checks)
        .map(([name,{status,returncode,seconds,reason}])=>[name,defined({status,returncode,seconds,reason})]))}):null,
  }),result:defined({passed:r.acceptance_pending ? undefined : r.passed,execution_passed:r.execution_passed,
    lvs_mode:r.lvs_mode,lvs_pass:r.lvs_pass,
    acceptance_pending:r.acceptance_pending,deferred:r.deferred,reason:r.reason,tool_returncode:r.tool_returncode,admission:r.admission,returncode:r.returncode,status:r.status,result_status:r.result_status,
    synthesis_reuse:r.synthesis_reuse,checkpoint_reuse:r.checkpoint_reuse,
    diagnostic:r.diagnostic,budget:r.budget,error:r.error,failure_category:r.failure_category,blocked:r.blocked,next_action:r.next_action,observed_checks:r.observed_checks,coverage_evidence:r.coverage_evidence,
    evidence:r.evidence||r.evidence_refs,problems:r.problems,failures:r.failures,
    electrical_diagnosis:r.electrical_diagnosis,tail:r.failure_tail,acceptance_id:r.acceptance_id})});
}
