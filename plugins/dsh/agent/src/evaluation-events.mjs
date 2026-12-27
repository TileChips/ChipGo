export {appendEvaluationEvent, cancelCategory, failureClass, adapterFailureLabel} from '../../../../engine/runner/api/execution.mjs';
import {apiOperationContext} from './api-context.mjs';
import {operationContext} from './tool-operations.mjs';

export function actionOrigin(){
  return operationContext.getStore()?.record?.source ?? (apiOperationContext.getStore()?'external-api':'unknown');
}
export function modelStepOrigin(){
  return operationContext.getStore()?.modelStep ?? null;
}

export function questionOrigin(answer,external){
  if(external)return {source:'user-answer',channel:'external-api',assurance:'human-attested'};
  const source=answer?.source?.kind ?? answer?.source;
  if(source==='auto-answer' || source==='automatic')return {source:'auto-answer',channel:'answer-provider'};
  if(source==='user-answer' || source==='human')return {source:'user-answer',channel:'answer-provider'};
  return {source:'unknown',channel:'answer-provider'};
}
