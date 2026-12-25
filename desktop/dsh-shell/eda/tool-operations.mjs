import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {canonical} from '../../harness/task.mjs';
import {atomicJsonWrite,readJson} from './state.mjs';
import {probeSummary} from './route-probes.mjs';
import {executionOutcome} from './tool-results.mjs';
import {evidenceReference} from './report-index.mjs';

export const operationContext = new AsyncLocalStorage();
const idFor = key => 'op-'+createHash('sha256').update(key).digest('hex');
const root = session => path.join(session.dir,'operations');
const fileFor = (session,id) => path.join(root(session),id,'operation.json');

// The same reviewed stage may be submitted through advance, stage or autopilot.
export function reviewedStageKey(review) {
  if (!['stage','verify'].includes(review?.decision?.action)) return null;
  return createHash('sha256').update(JSON.stringify([
    review.generation, review.review_request_id ?? review.model_step, review.decision,
  ])).digest('hex');
}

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

export function observeOperation(session, record, includeResult = false) {
  const {requestHash,result:legacyResult,resultRunId,links,...view} = record;
  let resultPath=`operations/${record.id}/result.json`;
  const file=path.join(session.dir,resultPath);
  let result=includeResult ? readJson(file) ?? legacyResult : null;
  const owner=record.probeOwner?readJson(fileFor(session,record.probeOwner)):null;
  const actions = (owner?.links??links??[]).slice(-12).map(({directory,requestId,runId,tag,action})=>{
    const dir=path.join(session.dir,directory);
    const state=readJson(path.join(dir,'state.json'));
    const response=requestId ? readJson(path.join(dir,'responses',requestId+'.json')) : null;
    if(includeResult && response?.id===requestId){
      const stageExecution=record.tool==='eda_review' && result?.stageExecution;
      result=response.ok?response.result:{error:response.error,executionStatus:response.executionStatus};
      if (stageExecution && response.ok) result={...result,stageExecution};
      resultPath=path.posix.join(directory.replaceAll('\\','/'),'responses',requestId+'.json');
    }
    const probe=action==='route_probe'&&response?.id===requestId?probeSummary(response.result,tag):null;
    return {runId,tag,action,...(probe?{probe}:{}),requestId:requestId ?? null,runStatus:state?.status ?? null,
      stage:state?.engineState?.phase ?? null,attempt:state?.engineState?.attempt ?? null,
      verdict:state?.engineState?.current_verdict?.result_status ?? state?.verdict?.result_status ?? null,
      executionStatus:response?.id===requestId && response ? (response.ok?executionOutcome(response.result):response.executionStatus ?? 'failed') :
        state?.status==='running' && state.actionId===requestId ? 'running' : 'unknown'};
  });
  const latest=actions.at(-1);
  const cachedProbe=record.tool==='eda_route_probe' && !actions.length?
    (result??legacyResult??readJson(file))?.probe:null;
  const probe=latest?.probe??cachedProbe;
  const observed=latest?.executionStatus??owner?.executionStatus;
  const executionStatus=['unknown','running'].includes(view.executionStatus) && observed && observed!=='unknown'
    ? observed : view.executionStatus;
  return {...view,executionStatus,actions,...(probe?{probe}:{}),
    runId:resultRunId ?? latest?.runId ?? legacyResult?.runId ?? null,
    ...(fs.existsSync(path.join(session.dir,resultPath))?{resultEvidence:evidenceReference(resultPath)}:{}),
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
