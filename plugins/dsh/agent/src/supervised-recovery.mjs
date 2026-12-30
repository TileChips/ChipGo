// A restart may reconcile a submitted action, never choose a new one. Decisions
// still go through the model, task policy, operation ledger and engine verifier.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {executionPolicy} from '@chipgo/core/policy/execution-policy';
import {atomicJsonWrite, planModeActive, readJson} from './state.mjs';
import {canResumeRun, engineRunDir} from './runs.mjs';
import {CANCELLATION_UNCONFIRMED, hasPendingCancellation, transientModelFailure} from './protocol-recovery.mjs';

const reads = new Set(['eda_evidence','eda_read','eda_status','eda_state','eda_operation','eda_inspect',
  'eda_qor','eda_flow_profiles','design_metrics','design_summary','skill','tool_search','todo_write',
  'wait_agent','list_agents','eda_report','eda_repair_policy','eda_repair_candidates','eda_compare','task_budget']);
const questions = new Set(['ask_user','ask_user_question','request_user_input','eda_pause','eda_cancel','eda_stop']);
const advanceActions = new Set(['stage','verify','power']);

function pendingDecision(state) {
  const receipt=state?.model_decision;
  return !receipt?.used && receipt?.decision?.action;
}

function lastTurn(events) {
  for(let i=events.length-1;i>=0;i--){
    const {type,data}=events[i];
    if(type==='turn/end')return data;
    if(type==='user/message' && data?.source?.kind==='time-context')continue;
    if(['turn/start','agent/inbox/spliced','user/message','tool/call'].includes(type))return;
  }
}

function transientTurn(reason) {
  return (reason?.kind==='error' && transientModelFailure(reason.error)) ||
    (reason?.kind==='aborted' && reason.reason?.kind==='hook' && [CANCELLATION_UNCONFIRMED,'CHIPGO_STEP_PREPARATION_TIMEOUT'].includes(reason.reason.reason));
}

function outstandingQuestion(events) {
  for(let i=events.length-1;i>=0;i--){
    const event=events[i];
    if(event.type==='user/message'){
      const source=event.data?.source;
      if(source?.kind==='user' || (source?.kind==='user-question-reply' && source.outcome==='answered'))return false;
    }
    if(event.type==='tool/call' && questions.has(event.data?.name))return true;
    if(event.type==='turn/start')return false;
  }
  return false;
}

// Releasing an idle executor is a resource optimization. A sealed, restorable
// checkpoint can still require the exact same review as a live idle executor.
export function reviewWindow(run) {
  if(!run?.state || run.heartbeatPending)return false;
  const status=run.status??run.state.status;
  if(run.state.status && run.state.status!==status)return false;
  if(status==='idle')return run.live && !run.state.shutdownStartedAt;
  return status==='closed' && canResumeRun(run) && Boolean(run.state.resumeSha256);
}

function actionable(state){
  const decision=pendingDecision(state);
  return advanceActions.has(decision) || decision==='restart' || decision==='route_probe' ||
    state?.next_actions?.some(action=>typeof action==='string' && action.startsWith('review:'));
}

// Some short operations return synchronously, with no asynchronous notice.
// Bind these to the actual session step in this turn, never a prior task.
function inlineReceipt(events,run){
  if(!actionable(run.state.engineState))return false;
  const action=run.state.actions?.findLast(row=>!['read','inspect','next','state'].includes(row.action));
  if(action?.source!=='model' || !action.modelStep ||
     !['begin','advance','stage','verify','power','restart','route_probe','review'].includes(action.action))return false;
  for(let i=events.length-1;i>=0;i--){
    const {type,data,seq}=events[i];
    if(type==='step/start' && action.modelStep===run.run.sessionId+':'+seq)return true;
    if(type==='turn/start' || type==='user/message' && data?.source?.kind!=='time-context' ||
       type==='agent/inbox/spliced' || type==='tool/call' && questions.has(data?.name))return false;
  }
  return false;
}

export function missedReview(events,run,opId,version){
  const state=run?.state;
  if(!reviewWindow(run) || state.action || state.pauseRequested || state.batchWait || state.terminalDecision ||
     lastTurn(events)?.reason?.kind!=='completed')return false;
  const needsReview=actionable(state.engineState);
  for(let i=events.length-1;i>=0;i--){
    const {type,data}=events[i];
    if(type==='tool/call'){
      const name=data?.name;
      if(!name || questions.has(name))return false;
      // A tool call (including a rejected dispatch) is not proof of progress.
      // The caller matched the receipt against the current engine version.
      if(!needsReview && !reads.has(name))return false;
    }
    const messages=type==='user/message'?[data]:type==='agent/inbox/spliced'?data?.inserted??[]:[];
    for(let j=messages.length-1;j>=0;j--){
      const source=messages[j]?.source;
      if(['time-context','repeat-tool-reminder'].includes(source?.kind))continue;
      if(source?.kind && source.kind!=='eda-execution')return false;
      if(!opId)return Boolean(version && needsReview && source?.summary==='eda-model-recovery-'+version);
      return source?.summary==='eda-completed-'+opId || source?.summary==='eda-review-pending-'+opId;
    }
  }
  return false;
}

function ownedTask(session,run){
  const task=session.task?.();
  return task && task.requirementsStatus==='confirmed' && run.run.sessionId===session.sessionId &&
    task.id===run.run.taskId && task.version===run.run.taskVersion ? task : null;
}

export function canAutomaticallyReattach(session,run) {
  if(!run || !canResumeRun(run) || run.live || run.state.closeReason!=='ssh-detached' ||
      run.run.begin?.flowProfile?.runtime!=='ssh' || run.run.begin.flowProfile.adapters ||
      !run.run.begin.model_supervised || session.observeOnly || session.currentRunId!==run.runId ||
      !ownedTask(session,run) || stopped(run))return false;
  const root=engineRunDir(session.workspace,run.run.tag);
  const control=path.join(root,'desktop-control.json');
  if(fs.existsSync(control) && readJson(control)?.action!=='resume')return false;
  const record=readJson(path.join(root,'ssh-resume.json'));
  const request=record?.pending?.request;
  return Boolean(record?.inputId && record.pending?.key && request?.id!=null &&
    !['park','close','cancel'].includes(request.action));
}

export function stopped(run) {
  const s=run.state;
  return Boolean(s.pauseRequested || s.batchWait || s.cancelRequestedAt || s.cancelSource ||
    s.previousStatus==='cancelling' || s.terminalDecision || s.engineState?.model_decision?.source==='external-api' ||
    ['pause','cancel'].includes(readJson(run.paths.controlFile)?.action));
}

// A notice can be spliced into next-step while the provider is stuck.
// The loop keeps that inbox when its fetch is cancelled but drops its wake.
// Only wake a queue made up entirely of the current receipt, never user input.
function queuedReceipt(agent,id) {
  if(!id || typeof agent.wake!=='function')return false;
  const queue=[...agent.inbox.nextStep??[],...agent.inbox.nextTurn??[]];
  return queue.length>0 && queue.every(({source})=>source?.kind==='eda-execution' &&
    [`eda-completed-${id}`,`eda-review-pending-${id}`].includes(source.summary));
}

export function mayNotify(agent,session,run) {
  if(hasPendingCancellation(agent) || agent.inbox?.hasPending || planModeActive({agent}))return false;
  if(run.run.taskId && !ownedTask(session,run))return false;
  const events=agent.session.snapshotEvents();
  const reason=lastTurn(events)?.reason;
  if(reason && !transientTurn(reason) && ['aborted','blocked','cancelled','error'].includes(reason.kind))return false;
  return !outstandingQuestion(events);
}

export function recoveryInstruction(state) {
  const pending=pendingDecision(state);
  if(pending==='restart')return 'Check eda_status and eda_repair_policy. Continue only the unused reviewed repair with eda_restart and its compatible checkpoint. Respect locks, confirmation and budget.';
  if(pending==='route_probe')return 'Check eda_operation and eda_status. Only submit the unused approved probe with eda_route_probe and its reviewed settings.';
  if(state.current_verdict)return 'A verifier receipt is available. Read eda_status and eda_report. Review the actual verdict with eda_review for acceptance or repair. Never rerun verification merely because the model disconnected.';
  if(advanceActions.has(pending))
    return 'Check eda_status. If the approved decision is still unused, call eda_advance once. Do not review or submit it twice.';
  return 'The executor has no running stage. Check eda_status and eda_operation now. Use eda_review with current evidence or the required repair. Never infer a dispatch from a prior reply or wait_agent. Respect locks, confirmations and budget.';
}

// This file is scoped to a run. The key changes on a real stage transition,
// never on a new model turn, a timer tick or another failed SSH handshake.
function reserve(run,kind,key,max,now,delay) {
  const file=path.join(run.paths.dir,'automatic-recovery.json');
  const ledger=readJson(file,{schema:1});
  const prior=ledger[kind];
  if(!max || (prior?.key===key && prior.count>=max))return;
  if(prior?.key!==key){
    ledger[kind]={key,count:0,nextAt:now+delay};
    atomicJsonWrite(file,ledger);
    return;
  }
  if(now<prior.nextAt)return;
  prior.count++;
  prior.lastAt=now;
  prior.nextAt=now+Math.min(120000,delay*2**prior.count);
  atomicJsonWrite(file,ledger);
  return prior.count;
}

export function supervisedRecovery({agent,session,store,reattach,signal,now=Date.now}) {
  let pending=false;
  return (run,notice,version)=>{
    if(signal.aborted || pending || session.observeOnly || session.admissionInProgress ||
       !['workspace','full-access'].includes(store.access) || agent.status==='running' ||
       hasPendingCancellation(agent) || !run.run.begin?.model_supervised ||
       session.currentRunId!==run.runId || stopped(run))return;
    const events=agent.session.snapshotEvents();
    const turn=lastTurn(events);
    const failure=transientTurn(turn?.reason);
    if(!turn || (!failure && turn.reason?.kind!=='completed') || outstandingQuestion(events))return;
    if(run.status==='interrupted'){
      if(!reattach || agent.inbox?.hasPending || planModeActive({agent}) || !canAutomaticallyReattach(session,run))return;
      const root=engineRunDir(session.workspace,run.run.tag);
      const saved=readJson(path.join(root,'ssh-resume.json'));
      if(!saved?.pending?.key)return;
      const key=createHash('sha256').update([run.runId,saved.inputId,saved.pending.key].join('/')).digest('hex');
      // Older frozen bridges detach on a long network outage. Reattach only
      // the same pending key. Non-transport failures retain a finite budget.
      const remote=readJson(path.join(root,'ssh-status.json'));
      const reconnecting=remote?.state==='reconnecting' && remote.jobId===run.run.tag;
      const count=reserve(run,'ssh',key,reconnecting?Infinity:3,now(),5000);
      if(!count)return;
      pending=true;
      session.log('[recovery] eda_recover resume=true run='+run.runId+' attempt='+count);
      Promise.resolve().then(()=>reattach(run.runId,{agent,signal,callId:'ssh-reattach-'+key+'-'+count}))
        .catch(error=>session.log('[recovery] reattach failed: '+error.message))
        .finally(()=>{pending=false;});
      return;
    }
    if(!reviewWindow(run) || run.state.action)return;
    const state=run.state.engineState;
    if(!state || ['finish','terminate'].includes(state.model_decision?.decision?.action))return;
    const id=notice?.runId===run.runId && notice.version===version ? notice.id : null;
    const queued=agent.inbox?.hasPending;
    if(queued && !queuedReceipt(agent,id))return;
    if(!failure && !queued && !missedReview(events,run,id,version) && !inlineReceipt(events,run))return;
    const task=ownedTask(session,run);
    if(!task || planModeActive({agent}))return;
    const policy=executionPolicy(task,session.taskDir);
    const limit=Math.min(policy.protocol_retries??2,policy.protocol_retries_per_turn??6);
    const count=reserve(run,'continuation',version,limit,now(),8000);
    if(!count)return;
    const kind=queued?'resume-inbox':failure?'model-recovery':'review-pending';
    session.log('[recovery] '+kind+' run='+run.runId+' attempt='+count);
    if(queued)return agent.wake();
    agent.steer(createUserMessage({content:[{type:'text',text:JSON.stringify({event:kind,runId:run.runId,
      operationId:id,phase:state.phase,instruction:recoveryInstruction(state)})}],
      source:{kind:'eda-execution',form:'notice',summary:id?'eda-review-pending-'+id:'eda-model-recovery-'+version}}));
  };
}
