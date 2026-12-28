import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {atomicJsonWrite,readJson} from './state.mjs';
import {probeSummary} from './route-probes.mjs';
import {executionOutcome} from './execution-outcome.mjs';
import {artifactReference} from '../../../../engine/runner/api/results.mjs';

export const operationContext = new AsyncLocalStorage();
const idFor = key => 'op-'+createHash('sha256').update(key).digest('hex');
const root = session => path.join(session.dir,'operations');
const fileFor = (session,id) => path.join(root(session),id,'operation.json');

// The same reviewed stage may be submitted through advance, stage or autopilot.
export {reviewedStageKey} from '../../../../engine/runner/api/execution.mjs';

export function claimOperation(session,tool,args,callId,key,source=null) {
  if (key !== undefined && (typeof key!=='string' || !/^[\w.:-]{1,128}$/.test(key)))
    throw Error('Invalid idempotency_key');
  const id = idFor(key===undefined?'call:'+(callId ?? randomUUID()):'key:'+key);
  const requestHash = idFor(canonical({tool,args}));
  const file = fileFor(session,id);
  fs.mkdirSync(root(session),{recursive:true});
  try { fs.mkdirSync(path.dirname(file)); }
  catch (error) {
    if (error.code!=='EEXIST') throw error;
    const previous=readJson(file);
    if (previous && previous.requestHash!==requestHash) throw Error('IDEMPOTENCY_CONFLICT: query the existing operation with eda_operation; use a new idempotency_key for changed arguments');
    return {id,previous:previous ? {...previous,result:readJson(path.join(path.dirname(file),'result.json')) ?? previous.result} : null,claimed:false};
  }
  const record = {id,tool,callId:callId ?? null,source,requestHash,createdAt:new Date().toISOString(),
    executionStatus:'unknown',deliveryStatus:'pending',links:[]};
  const save = ({result,...patch}) => {
    if (result) {
      atomicJsonWrite(path.join(path.dirname(file),'result.json'),result);
      patch.resultRunId=result.runId ?? null;
    }
    Object.assign(record,patch,{updatedAt:new Date().toISOString()});
    atomicJsonWrite(file,record);
  };
  save({});
  return {id,claimed:true,record,save,session};
}

export function linkOperation(paths,{runId,tag,action,requestId}={}) {
  const op = operationContext.getStore();
  if (!op?.id) return;
  const relative = path.relative(op.session.dir,paths.dir).replaceAll('\\','/');
  if (!/^runs\/run-[\w-]+$/.test(relative)) return;
  op.save({links:[...op.record.links,{directory:relative,runId,tag,action,requestId}]});
}

export function matchesOperationResponse(response,requestId,action){
  // Launch and cancellation links have no request or response of their own.
  if(!requestId || response?.id!==requestId)return false;
  if(action!=='restore')return true;
  return response.action==='restore' && (response.ok===false || (response.ok===true && response.result?.restored===true));
}

export function observeOperation(session, record, includeResult = false) {
  const {requestHash,result:legacyResult,resultRunId,links,...view} = record;
  let resultPath=`operations/${record.id}/result.json`;
  const file=path.join(session.dir,resultPath);
  const restore=record.tool==='eda_recover' && links?.at(-1)?.action==='restore';
  const saved=includeResult || restore ? readJson(file) ?? legacyResult : null;
  // Legacy hosts marked supervisor launch as succeeded, before the remote receipt.
  const reattaching=restore && saved?.reattaching===true;
  if(reattaching)resultPath=null;
  let result=includeResult && !reattaching ? saved : null;
  const owner=record.probeOwner?readJson(fileFor(session,record.probeOwner)):null;
  const actions = (owner?.links??links??[]).slice(-12).map(({directory,requestId,runId,tag,action})=>{
    const dir=path.join(session.dir,directory);
    const state=readJson(path.join(dir,'state.json'));
    const response=requestId ? readJson(path.join(dir,'responses',requestId+'.json')) : null;
    const matched=matchesOperationResponse(response,requestId,action);
    const reconciledBy=matched && response.reconciledBy;
    if(matched && (includeResult || reattaching || reconciledBy))
      resultPath=path.posix.join(directory.replaceAll('\\','/'),'responses',requestId+'.json');
    if(includeResult && matched){
      const stageExecution=record.tool==='eda_review' && result?.stageExecution;
      result=response.ok?response.result:{error:response.error,executionStatus:response.executionStatus};
      if (stageExecution && response.ok) result={...result,stageExecution};
    }
    const probe=action==='route_probe'&&matched?probeSummary(response.result,tag):null;
    return {runId,tag,action,...(reconciledBy?{reconciledBy}:{}),...(probe?{probe}:{}),requestId:requestId ?? null,runStatus:state?.status ?? null,
      stage:state?.engineState?.phase ?? null,attempt:state?.engineState?.attempt ?? null,
      verdict:state?.engineState?.current_verdict?.result_status ?? state?.verdict?.result_status ?? null,
      executionStatus:matched ? (response.ok?executionOutcome(response.result):response.executionStatus ?? 'failed') :
        requestId && state?.status==='running' && state.actionId===requestId ? 'running' : 'unknown'};
  });
  const latest=actions.at(-1);
  const cachedProbe=record.tool==='eda_route_probe' && !actions.length?
    (result??legacyResult??readJson(file))?.probe:null;
  const probe=latest?.probe??cachedProbe;
  const observed=latest?.executionStatus??owner?.executionStatus;
  const useObserved=reattaching || (['unknown','running'].includes(view.executionStatus) && observed && observed!=='unknown');
  const executionStatus=useObserved ? observed : view.executionStatus;
  return {...view,executionStatus,actions,...(probe?{probe}:{}),
    runId:resultRunId ?? latest?.runId ?? legacyResult?.runId ?? null,
    ...(resultPath && fs.existsSync(path.join(session.dir,resultPath))?{resultEvidence:artifactReference(resultPath)}:{}),
    ...(includeResult && result && Buffer.byteLength(JSON.stringify(result))<=24000 ? {result} : {}),
    next_actions:probe?['eda_review','eda_repair_policy']:['eda_status','eda_inspect']};
}

export function readOperations(session,{operation_id,call_id,include_result=false,limit=8}={}) {
  if (!Number.isInteger(limit) || limit<1 || limit>30) throw Error('limit must be 1–30');
  if (operation_id) {
    if (!/^op-[a-f0-9]{64}$/.test(operation_id)) throw Error('Invalid operation_id');
    const record=readJson(fileFor(session,operation_id));
    return record ? observeOperation(session,record,include_result) :
      {id:operation_id,executionStatus:'unknown',deliveryStatus:'missing',next_actions:['eda_status']};
  }
  if (call_id) {
    const id=idFor('call:'+call_id);
    const record=readJson(fileFor(session,id));
    if (record) return observeOperation(session,record,include_result);
  }
  const rows=fs.existsSync(root(session)) ? fs.readdirSync(root(session),{withFileTypes:true})
    .filter(entry=>entry.isDirectory() && /^op-[a-f0-9]{64}$/.test(entry.name))
    .map(entry=>readJson(fileFor(session,entry.name))).filter(row=>row && (!call_id || row.callId===call_id)) : [];
  rows.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  if (call_id) return rows.length ? observeOperation(session,rows[0],include_result) :
    {callId:call_id,executionStatus:'unknown',deliveryStatus:'missing',next_actions:['eda_status']};
  return {operations:rows.slice(0,limit).map(row=>observeOperation(session,row,include_result))};
}
