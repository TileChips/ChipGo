import {isAnalyst} from './collaboration.mjs';
import {createHash} from 'node:crypto';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import fs from 'node:fs';
import path from 'node:path';
import {readJson,atomicJsonWrite} from './state.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {currentRun,readRun,canResumeRun} from './runs.mjs';
import {matchesOperationResponse} from './tool-operations.mjs';

import {compactDecisionHistory,decisionSnapshot,noticeSnapshot} from './decision-context.mjs';

const drives = new Set(['eda_advance','eda_stage','eda_autopilot','eda_restart','eda_begin','eda_verify','eda_route_probe']);
export function progressVersion(runId,state) {
  return createHash('sha256').update(JSON.stringify([runId,state?.attempt,state?.stage_index,state?.physical_stage_index,
    state?.phase,state?.progress_version,state?.checkpoint?.sha256,state?.reviewed,state?.functional_pass,
    state?.failed,state?.current_verdict?.acceptance_id,state?.current_verdict?.passed])).digest('hex').slice(0,16);
}

// Only evidence reads may intervene. Unknown tools may have side effects or ask for consent.
const receiptReads = new Set(['eda_evidence', 'eda_read', 'eda_status', 'eda_state', 'eda_operation', 'design_metrics', 'design_summary']);
export function missedReview(events,run,opId){
  if(!run?.live||run.state?.status!=='idle'||run.state.action||run.state.pauseRequested||run.state.batchWait)return false;
  const last=events.at(-1);
  if(last?.type!=='turn/end'||last.data.reason?.kind!=='completed')return false;
  const notice=events.findLastIndex(e=>e.type==='user/message'||e.type==='agent/inbox/spliced');
  if(notice<0)return false;
  const event=events[notice],summary='eda-completed-'+opId;
  if(event.data?.source?.summary!==summary&&!event.data?.inserted?.some(m=>m.source?.summary===summary))return false;
  return !events.slice(notice+1).some(e=>e.type==='tool/call' && !receiptReads.has(e.data?.name));
}

function completionInstruction(response){
  if(response.action==='restore')return response.ok
    ? 'SSH reattached. Check eda_status and the recovered decision. If idle with an unused approved stage or verification decision, call eda_advance once. Use eda_review only if a review is missing. Do not repeat submitted work.'
    : 'SSH reattachment failed. Check eda_status and eda_operation before deciding on recovery. Do not resubmit the interrupted action.';
  if(response.action==='route_probe')return 'Use the probe receipt and comparable samples for the next decision; repeat only with different settings.';
  return 'This receipt closes only the named operation. No following stage is implied. Review the stage now with eda_review using these measurements and current ev1 evidence IDs. Confirm a new dispatch receipt before waiting.';
}

export function installRunProgress(ctx,store) {
  const chains=new WeakMap();
  const observers=new WeakSet();
  ctx.on?.('agent/created',({agent})=>{
    if(isAnalyst(agent)) return;
    if(observers.has(agent))return;
    observers.add(agent);
    const session=store.forExec({agent});
    const notices=path.join(session.dir,'completion-notices.json');
    const scheduled=new Set();
    let lastNotice;
    function remind(run){
      if(!lastNotice||lastNotice.runId!==run.runId||Date.now()-lastNotice.at<8000)return;
      if(!missedReview(agent.session.snapshotEvents(),run,lastNotice.id))return;
      const {id}=lastNotice;
      lastNotice=null;
      agent.steer(createUserMessage({content:[{type:'text',text:JSON.stringify({event:'review-pending',runId:run.runId,operationId:id,phase:run.state.engineState?.phase,instruction:'No stage is running. Confirm the idle state with eda_status. Review the current receipt with eda_review before claiming progress. Never repeat a submitted action.'})}],source:{kind:'eda-execution',form:'notice',summary:'eda-review-pending-'+id}}));
    }
    let checkedRunId=null,supervised=false;
    const tick=()=>{
      try{
        if(session.currentRunId!==checkedRunId){
          const id=session.currentRunId;
          const record=id && readJson(path.join(session.runDir(id),'run.json'));
          if(id && !record)return;
          checkedRunId=id;
          supervised=Boolean(record?.begin?.model_supervised);
        }
        if(!supervised)return;
        const run=currentRun(session);
        if(!run?.run?.begin?.model_supervised || ['cancelled','cancelling'].includes(run.state?.status))return;
        const interrupted=run.state?.status==='interrupted';
        if(interrupted && run.state.closeReason!=='ssh-detached')return;
        remind(run);
        const root=path.join(session.dir,'operations');
        if(!fs.existsSync(root))return;
        const sent=readJson(notices,{});
        for(const entry of fs.readdirSync(root)){
          const op=readJson(path.join(root,entry,'operation.json'));
          if(!op || op.source!=='model' || scheduled.has(op.id))continue;
          const link=op.links?.at(-1);
          if(!link?.requestId || link.runId!==run.runId)continue;
          const result=()=>op.result??readJson(path.join(root,entry,'result.json'));
          const recovery=op.tool==='eda_recover';
          if(recovery){
            // Older hosts marked the asynchronous SSH launch as succeeded. Only the
            // current remote restore may wake this run, never a synchronous restore.
            if(link.action!=='restore' || link.requestId!==run.state?.actionId || run.state.pauseRequested || run.state.batchWait ||
              !['idle','running','interrupted'].includes(run.state.status) || !result()?.reattaching)continue;
          }else if(interrupted || !drives.has(op.tool) ||
            (!op.reviewOperationId && op.executionStatus!=='running' && !result()?.detached))continue;
          const response=readJson(path.join(session.dir,link.directory,'responses',link.requestId+'.json'));
          if(!matchesOperationResponse(response,link.requestId,link.action) || (interrupted && response.ok))continue;
          // A single restore receipt accounts for any action it reconciled.
          if(!recovery && response.executionStatus==='unknown' && run.state?.closeReason==='ssh-detached')continue;
          if(response.reconciledBy || (response.action==='route_probe' && response.result?.reused)){
            scheduled.add(op.id);
            continue;
          }
          const id='eda-completed-'+op.id;
          const delivered=agent.session.snapshotEvents().some(e=>(e.type==='user/message' && e.data?.source?.summary===id) ||
            (e.type==='agent/inbox/spliced' && e.data?.inserted?.some(m=>m.source?.summary===id)));
          if(!delivered){
            void store.feedback?.(session,{tool:op.tool,operationId:op.id,receipt:response.id,
              transport:'success',execution:response.ok?'completed':'failed',stage:response.result?.state?.phase})
              ?.catch(error=>session.log('Stage projection failed: '+error.message));
            let snapshot;
            try{snapshot=decisionSnapshot(session,run,op,response);}
            catch(error){
              session.log('Stage evidence unavailable: '+error.message);
              snapshot={schema:1,runId:run.runId,receipt:response.id,partial:true,nextAction:'eda_operation'};
            }
            const snapshotFile=path.join(session.runDir(run.runId),'decision-snapshot.json');
            const previous=readJson(snapshotFile);
            snapshot.progressVersion=progressVersion(run.runId,response.result?.state??run.state?.engineState);
            snapshot.previousReceipt=previous?.receipt??null;
            snapshot.changed=Object.keys(snapshot).filter(key=>!['previousReceipt','receipt','operationId'].includes(key)&&JSON.stringify(snapshot[key])!==JSON.stringify(previous?.[key]));
            atomicJsonWrite(snapshotFile,snapshot);
            if(!recovery&&response.ok&&snapshot.designState&&!snapshot.partial)lastNotice={runId:run.runId,id:op.id,at:Date.now()};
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
    agent.ctx?.effect?.(()=>()=>clearInterval(timer));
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
    if(!exec.agent || !drives.has(exec.name))return decision;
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
