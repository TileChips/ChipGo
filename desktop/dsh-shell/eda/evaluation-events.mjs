import fs from 'node:fs';
import path from 'node:path';
import {apiOperationContext} from './api-context.mjs';
import {operationContext} from './tool-operations.mjs';

export function actionOrigin(){
  return operationContext.getStore()?.record?.source ?? (apiOperationContext.getStore()?'external-api':'unknown');
}
export function modelStepOrigin(){
  return operationContext.getStore()?.modelStep ?? null;
}

export function appendEvaluationEvent(directory,event){
  try {
    fs.mkdirSync(directory,{recursive:true});
    fs.appendFileSync(path.join(directory,'evaluation-events.jsonl'),JSON.stringify({schema:1,at:new Date().toISOString(),...event})+'\n');
  } catch {}
}

export function questionOrigin(answer,external){
  if(external)return {source:'user-answer',channel:'external-api',assurance:'human-attested'};
  const source=answer?.source?.kind ?? answer?.source;
  if(source==='auto-answer' || source==='automatic')return {source:'auto-answer',channel:'answer-provider'};
  if(source==='user-answer' || source==='human')return {source:'user-answer',channel:'answer-provider'};
  return {source:'unknown',channel:'answer-provider'};
}

const adapterFailures={
  probe_timeout:['Tool probe timed out','Tool probe timed out'],
  tool_version_mismatch:['Tool version differs from frozen configuration','Tool version differs from the frozen profile'],
  license_unavailable:['Vendor license unavailable','Vendor reported an unavailable license'],
  probe_command_failed:['Tool probe command failed','Tool probe command failed'],
  signoff_input_invalid:['Invalid signoff reference inputs','Invalid signoff reference input'],
  vendor_error:['Vendor tool error','Vendor tool reported an error'],
  adapter_evidence:['Incomplete adapter evidence','Adapter evidence incomplete'],
  checkpoint_incompatible:['Cannot verify checkpoint handoff','Checkpoint handoff could not be verified'],
  insufficient_stage_budget:['Remaining budget below the stage launch minimum','Remaining budget is below the stage minimum'],
  task_cost_budget_exhausted:['Insufficient task budget','Task budget exhausted']
};
export const adapterFailureLabel=category=>adapterFailures[category]?.join(' / ');

export function failureClass(result,errorCode=null){
  const observed=result?.result ?? result ?? {};
  const stageFailure=result?.executed?null:result?.state?.stage_failure;
  const category=result?.failure_category ?? observed.failure_category ?? stageFailure?.category;
  const code=category ?? errorCode;
  if(/budget_exhausted|delivery_reserve/.test(code??''))
    return code==='action_budget_exhausted'?'batch_limit':'budget_exhausted';
  if(['signoff_input_invalid','vendor_error','tool_version_mismatch','probe_timeout','license_unavailable','probe_command_failed','adapter_preflight','adapter_evidence','checkpoint_incompatible'].includes(code))return code;
  if(code==='resource_admission')return 'resource_blocked';
  if(/executor|resource|^timeout$|^bridge/.test(code??'') || observed.returncode===124)
    return 'executor_failure';
  if(result?.deliveryStatus==='failed' || /execution_unknown|delivery_failed|^EDA_EXECUTION_UNKNOWN$/.test(code??''))
    return 'protocol_failure';
  if(/cancelled|canceled/.test(code??''))return code;
  const verdict=result?.executed?observed:result?.state?.current_verdict??observed;
  if(verdict.result_status==='INVALID_BENCHMARK' || ['design_interface_changed','physical_boundary_changed'].includes(code))return 'contract_failure';
  if(verdict.result_status==='INCOMPLETE' || code==='interface_evidence_missing')return 'evidence_incomplete';
  if(verdict.result_status==='FAIL' ||
      /(?:timing_failure|routing_stagnation|io_pin_capacity|pin_geometry_invalid|rtl_regression|mapped_gate_regression)/.test(code??''))
    return 'design_nonclosure';
  if(result?.blocked)return 'blocked';
  if(errorCode || code || observed.passed===false || Number.isInteger(observed.returncode) && observed.returncode!==0)
    return 'unclassified_failure';
  return null;
}

export const cancelCategory=source=>source==='user'?'user_cancelled':source==='external-api'?'external_cancelled':
  source==='model'?'model_cancelled':'cancelled';
