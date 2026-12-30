import {isAnalyst} from './collaboration.mjs';
import {mayNotify,missedReview,recoveryInstruction,reviewWindow,stopped,supervisedRecovery} from './supervised-recovery.mjs';
import {createHash} from 'node:crypto';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import fs from 'node:fs';
import path from 'node:path';
import {readJson,atomicJsonWrite} from './state.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {currentRun,readRun,canResumeRun} from './runs.mjs';
import {matchesOperationResponse} from './tool-operations.mjs';

import {compactDecisionHistory,decisionSnapshot,noticeSnapshot} from './decision-context.mjs';

export {missedReview};

const drives = new Set(['eda_advance','eda_stage','eda_autopilot','eda_restart','eda_begin','eda_verify','eda_route_probe']);
export function progressVersion(runId,state) {
  return createHash('sha256').update(JSON.stringify([runId,state?.attempt,state?.stage_index,state?.physical_stage_index,
    state?.phase,state?.progress_version,state?.checkpoint?.sha256,state?.reviewed,state?.functional_pass,
    state?.failed,state?.current_verdict?.acceptance_id,state?.current_verdict?.passed])).digest('hex').slice(0,16);
}

// Recording an unused review changes the event count and reviewed phases,
// but leaves the physical checkpoint and the acceptance receipt untouched.
function receiptBoundary(runId,state) {
  return progressVersion(runId,{...state,reviewed:undefined,progress_version:undefined});
}

function completionInstruction(response){
  if(response.result?.state?.current_verdict)return 'A verifier receipt is available. Check the actual verdict with eda_report. Use eda_review to accept or diagnose it. Do not rerun verification just to obtain the same evidence.';
  if(response.action==='restore')return response.ok
    ? 'SSH reattached. Check eda_status and the recovered decision. If idle with an unused approved stage or verification decision, call eda_advance once. Use eda_review only if a review is missing. Do not repeat submitted work.'
    : 'SSH reattachment failed. Check eda_status and eda_operation before deciding on recovery. Do not resubmit the interrupted action.';
  if(response.action==='route_probe')return 'Use the probe receipt and comparable samples for the next decision; repeat only with different settings.';
  return 'This receipt closes only the named operation. No following stage is implied. Review the stage now with eda_review using these measurements and current ev1 evidence IDs. Do not use wait_agent for EDA. Only a new dispatch receipt confirms the next stage is running.';
}

export function installRunProgress(ctx,store,{reattach,now}={}) {
  const chains=new WeakMap();
  const observers=new WeakSet();
  ctx.on?.('agent/created',({agent})=>{
    if(isAnalyst(agent)) return;
    if(observers.has(agent))return;
    observers.add(agent);
    const session=store.forExec({agent});
    const notices=path.join(session.dir,'completion-notices.json');
    const scheduled=new Set();
    const controller=new AbortController();
    const reconcile=supervisedRecovery({agent,session,store,reattach,signal:controller.signal,now});
    let lastNotice;
    let checkedRunId=null,supervised=false;
    const tick=()=>{
      try{
        if(session.currentRunId!==checkedRunId){
          const id=session.currentRunId;
          const record=id && readJson(path.join(session.runDir(id),'run.json'));
          if(id && !record)return;
          checkedRunId=id;
          scheduled.clear();
          const prior=id && readJson(path.join(session.runDir(id),'decision-snapshot.json'));
          lastNotice=prior?.operationId && prior.runId===id ?
            {runId:id,id:prior.operationId,version:prior.progressVersion,boundary:prior.receiptBoundary}:null;
          supervised=Boolean(record?.begin?.model_supervised);
        }
        if(!supervised)return;
        const run=currentRun(session);
        if(!run?.run?.begin?.model_supervised || run.runId!==checkedRunId ||
           (!reviewWindow(run) && run.state?.status!=='interrupted'))return;
        const interrupted=run.state?.status==='interrupted';
        if(interrupted && run.state.closeReason!=='ssh-detached')return;
        if(stopped(run))return;
        const version=progressVersion(run.runId,run.state.engineState);
        const decision=run.state.engineState?.model_decision;
        const unused=decision?.source==='model' && decision.used===false;
        const sameReceipt=unused && lastNotice?.boundary===receiptBoundary(run.runId,run.state.engineState);
        reconcile(run,lastNotice,sameReceipt?lastNotice.version:version);
        const root=path.join(session.dir,'operations');
        if(!fs.existsSync(root))return;
        const sent=readJson(notices,{});
        for(const entry of fs.readdirSync(root)){
          if(scheduled.has(entry) || Object.hasOwn(sent,entry))continue;
          const op=readJson(path.join(root,entry,'operation.json'));
          if(!op || op.id!==entry)continue;
          if(op.source!=='model' || (!drives.has(op.tool) && op.tool!=='eda_recover')){
            scheduled.add(entry);
            continue;
          }
          const link=op.links?.at(-1);
          if(!link?.requestId || link.runId!==run.runId){
            if(op.deliveryStatus!=='pending')scheduled.add(entry);
            continue;
          }
          if(link.directory!=='runs/'+run.runId || !/^[\w.-]+$/.test(link.requestId))continue;
          const result=()=>op.result??readJson(path.join(root,entry,'result.json'));
          const recovery=op.tool==='eda_recover';
          if(recovery){
            // Older hosts marked the asynchronous SSH launch as succeeded. Only the
            // current remote restore may wake this run, never a synchronous restore.
            if(link.action!=='restore' || link.requestId!==run.state?.actionId || run.state.pauseRequested || run.state.batchWait ||
              !['idle','running','interrupted'].includes(run.state.status) || !result()?.reattaching)continue;
          }else if(interrupted)continue;
          else if(!op.reviewOperationId && op.executionStatus!=='running' && !result()?.detached){
            if(op.deliveryStatus==='available')scheduled.add(entry);
            continue;
          }
          const response=readJson(path.join(session.dir,link.directory,'responses',link.requestId+'.json'));
          if(!matchesOperationResponse(response,link.requestId,link.action) || (interrupted && response.ok))continue;
          // A single restore receipt accounts for any action it reconciled.
          if(!recovery && response.executionStatus==='unknown' && run.state?.closeReason==='ssh-detached')continue;
          if(response.reconciledBy || (response.action==='route_probe' && response.result?.reused)){
            scheduled.add(op.id);
            continue;
          }
          if(run.state.actionId && link.requestId!==run.state.actionId &&
             (!response.result?.state || progressVersion(run.runId,response.result.state)!==version)){
            scheduled.add(entry);
            continue;
          }
          const id='eda-completed-'+op.id;
          const delivered=agent.session.snapshotEvents().some(e=>(e.type==='user/message' && e.data?.source?.summary===id) ||
            (e.type==='agent/inbox/spliced' && e.data?.inserted?.some(m=>m.source?.summary===id)));
          if(!delivered){
            if(!mayNotify(agent,session,run))return;
            void store.feedback?.(session,{tool:op.tool,operationId:op.id,receipt:response.id,
              transport:'success',execution:response.ok?'completed':'failed',stage:response.result?.state?.phase})
              ?.catch(error=>session.log('Stage projection failed: '+error.message));
            let snapshot;
            try{snapshot=decisionSnapshot(session,run,op,response);}
            catch(error){
              session.log('Stage evidence unavailable: '+error.message);
              snapshot={schema:1,runId:run.runId,operationId:op.id,receipt:response.id,partial:true,nextAction:'eda_operation'};
            }
            const snapshotFile=path.join(session.runDir(run.runId),'decision-snapshot.json');
            const previous=readJson(snapshotFile);
            const state=response.result?.state??run.state?.engineState;
            snapshot.progressVersion=progressVersion(run.runId,state);
            snapshot.receiptBoundary=receiptBoundary(run.runId,state);
            snapshot.previousReceipt=previous?.receipt??null;
            snapshot.changed=Object.keys(snapshot).filter(key=>!['previousReceipt','receipt','operationId'].includes(key)&&JSON.stringify(snapshot[key])!==JSON.stringify(previous?.[key]));
            atomicJsonWrite(snapshotFile,snapshot);
            if(response.ok)lastNotice={runId:run.runId,id:op.id,version:snapshot.progressVersion,boundary:snapshot.receiptBoundary};
            agent.steer(createUserMessage({
              content:[{type:'text',text:JSON.stringify({operationId:op.id,runId:run.runId,
              event:'execution-completed',ok:response.ok,transportOk:response.ok,operation:response.action,operationStatus:snapshot.result?.status,snapshot:noticeSnapshot(snapshot),
              instruction:completionInstruction(response)})}],
              source:{kind:'eda-execution',form:'notice',summary:id},
            }));
          }
          scheduled.add(op.id);
          if(!sent[op.id]){
            sent[op.id]=new Date().toISOString();
            atomicJsonWrite(notices,sent);
          }
        }
      }catch(error){session.log('completion observer: '+error.message);}
    };
    const timer=setInterval(tick,2000);
    timer.unref?.();
    agent.ctx?.effect?.(()=>()=>{clearInterval(timer);controller.abort();});
  });
  ctx.on?.('agent/pre-step',({agent,messages},next)=>{
    if(messages.some(message=>message.source.kind==='user'))chains.delete(agent);
    const notice=messages.findLast(m=>m.source?.kind==='eda-execution'&&m.source.summary?.startsWith('eda-completed-'));
    if(notice){
      try{
        const payload=JSON.parse(notice.content[0].text);
        if(payload.snapshot&&!payload.snapshot.partial)compactDecisionHistory(agent.session,payload.snapshot);
      }catch(error){store.forExec({agent}).log('Decision context retained: '+error.message);}
    }
    return next();
  });
  ctx.on?.('tools/post-execute',async(exec,result,next)=>{
    const decision=await next();
    if(!exec.agent)return decision;
    // Correct a mistaken wait in the same model turn. A real subagent wait
    // still runs normally and its result is never replaced.
    if(exec.name==='wait_agent' && result.value?.timedOut && !isAnalyst(exec.agent)){
      const session=store.forExec(exec);
      if(!session.currentRunId || session.observeOnly)return decision;
      const run=currentRun(session);
      if(!reviewWindow(run) || !run.run.begin?.model_supervised || run.state.action ||
         !run.state.engineState || stopped(run) || !mayNotify(exec.agent,session,run))return decision;
      return {...decision,additionalContexts:[...decision.additionalContexts??[],createUserMessage({
        content:[{type:'text',text:'wait_agent timed out waiting for agents. '+recoveryInstruction(run.state.engineState)}],
        source:{kind:'repeat-tool-reminder',form:'notice',summary:'EDA executor idle'},
      })]};
    }
    if(!drives.has(exec.name))return decision;
    const value=result.value;
    let run;
    try {
      const session=store.forExec(exec);
      const id=value?.runId ?? exec.arguments?.run;
      run=id?readRun(session,id):currentRun(session);
    } catch {}
    if(value?.running || run?.state?.status==='running' || canResumeRun(run)){
      chains.delete(exec.agent);
      return decision;
    }
    const state=value?.state ?? run?.state?.engineState;
    const {idempotency_key,...args}=exec.arguments ?? {};
    const key=canonical([exec.name,args,progressVersion(run?.runId ?? value?.runId,state),
      value?.executionStatus ?? (result.isError?'failed':null),value?.failure_category ?? null,run?.status]);
    const prior=chains.get(exec.agent);
    const count=prior?.key===key?prior.count+1:1;
    chains.set(exec.agent,{key,count});
    if(count!==3 && count!==6)return decision;
    return {...decision,additionalContexts:[...decision.additionalContexts??[],createUserMessage({
      content:[{type:'text',text:'This EDA action repeated without a stage, checkpoint, or operation-state change. Read its latest status or evidence before retrying.'}],
      source:{kind:'repeat-tool-reminder',form:'notice',summary:exec.name+' × '+count},
    })]};
  });
}
