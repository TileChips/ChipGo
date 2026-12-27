import path from 'node:path';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {adapterFailureLabel} from './evaluation-events.mjs';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {readJson} from './state.mjs';
import {artifactRoots} from './session-artifacts.mjs';
import {artifactReference} from '../../../../engine/runner/api/results.mjs';
import {repairCandidates} from './repair-candidates.mjs';
import {diagnosticSources,physicalHintSummary,routeFailureReports,synthesisResults} from './report-query.mjs';
import {probeSummary,probeReceipts} from './route-probes.mjs';
import {violationIndex} from './violation-index.mjs';

function operationResult(response, state, probe) {
  const isProbe = response.action === 'route_probe';
  const result = response.result ?? {};
  return {ok:isProbe?Boolean(response.ok && probe && probe.returncode===0):response.ok,transportOk:response.ok,
  status:isProbe?(probe?.status??(result.blocked?'blocked':response.ok?'unknown':'failed')):result.result_status??state.result_status,
  returncode:result.returncode??result.result?.returncode,
  ...(!isProbe?{independentPassed:result.acceptance_id?result.passed:state.current_verdict?.passed,
    acceptanceId:result.acceptance_id??state.current_verdict?.acceptance_id}:{}),
  failure:isProbe?(result.failure_category??response.error):result.failure_category??state.stage_failure?.category};
}

function adapterDetails(receipt, routeFacts, checkedVerdict, reference) {
  return {
    ...(receipt?{tools:receipt.tools,stageMeasurements:receipt.metrics?.slice(0,12),adapterError:receipt.error,stageBudget:receipt.budget??receipt.steps?.at(-1)?.budget,
      failureLabel:adapterFailureLabel(receipt.failure_category),
      vendorObservations:(receipt.diagnostic?.observations??[]).slice(0,4).map(row=>({...row,evidence:reference(row.path),sourceEvidence:row.sourcePath?reference(row.sourcePath):undefined})),
      routing:receipt.steps?.find(step=>step.diagnostic?.routing?.geometry)?.diagnostic.routing}:{}),
    ...(routeFacts?{routing:{...routeFacts,source:reference('route-execution.json')}}:{}),
    ...(checkedVerdict?{checkCoverage:checkedVerdict.checkCoverage,acceptanceEvidence:reference('verdict.json')}:{}),
  };
}

function scopedMonitor(session, task) {
  const monitor=task?.version&&session.taskDir&&
    readJson(path.join(session.taskDir,'design-state','v'+task.version,'monitor.json'));
  const scoped=monitor&&monitor.scope?.owner===session.sessionId&&monitor.scope?.task===task.id&&
    monitor.scope?.hash===task.requirementHash&&monitor.scope?.version===task.version;
  return scoped ? monitor : null;
}

export function decisionSnapshot(session,run,op,response) {
  const task=session.task(), state=response.result?.state??run.state?.engineState??{};
  const roots=artifactRoots(session).filter(row=>row.tag);
  const tag=run.run.tag;
  const root=roots.find(row=>row.tag===tag)?.root;
  const result=response.result??{},isProbe=response.action==='route_probe';
  const attempt=isProbe?(result.checkpoint?.baseline_attempt??state.attempt):state.attempt;
  const dir='attempt-'+String(attempt).padStart(2,'0');
  const probe=isProbe?probeSummary(result,tag):null;
  const probes=root?probeReceipts(root,attempt).map(row=>probeSummary(row,tag)):[];
  const routeFailure=(state.attempt===attempt && state.stage_failure?.stage==='route'?state.stage_failure.category:null)??
    (root&&(isProbe||probes.length)?readJson(path.join(root,dir,'route-execution.json'))?.failure_category:null)??null;
  const stage=isProbe?'route_probe':result.executed?.arguments?.name??result.stage??state.stage_failure?.stage??(response.action==='verify'?'verify':state.checkpoint?.stage);
  const scripted=Boolean(run.run.begin?.flowProfile?.adapters);
  const receipt=scripted && root && stage && Object.hasOwn(run.run.begin.flowProfile.stages,stage)
    ? readJson(path.join(root,dir,stage+'-execution.json'),null):null;
  const routeReceipt=scripted && root && ['route','extracted_sta','signoff','verify'].includes(stage)?readJson(path.join(root,dir,'route-execution.json')):null;
  const routeFacts=routeReceipt?.steps?.find(step=>step.diagnostic?.routing?.geometry)?.diagnostic.routing;
  const checkedVerdict=scripted && root && state.current_verdict?readJson(path.join(root,dir,'verdict.json')):null;
  const index=!scripted&&root&&attempt&&['route','extracted_sta','signoff','verify'].includes(stage)
    ?violationIndex(root,tag,attempt,{stage,limit:1}):null;
  const budget=attemptBudget(task,session.taskDir,roots.map(r=>r.root));
  const taskRuns=new Set(budget.runs.map(r=>r.run));
  const records=scripted?[]:roots.filter(r=>taskRuns.has(r.tag)).flatMap(r=>repairCandidates(r.root,r.tag,{includeFrontier:false})
    .candidates.map(c=>({...c,run:r.tag})));
  const reference=file=>artifactReference(dir+'/'+file,tag);
  const metrics=state.metrics??{};
  const monitor=scopedMonitor(session,task);
  return {schema:1,operationId:op.id,runId:run.runId,attempt,receipt:response.id,
    taskVersion:task?.version,contract:task?.definition,requirementHash:task?.requirementHash,
    ...(monitor?{designState:{sequence:monitor.sequence,lastProjection:monitor.pointers,
      refresh:'design_summary',policy:'Use measured evidence and independent acceptance. Branch only with an evidence-backed hypothesis and remaining budget.'}}:{}),
    budget,phase:state.phase,stage,operation:response.action,
    ...(probes.length||isProbe?{probe,completedProbes:probes,formalRouteFailure:routeFailure}:{}),
    ...(probe && state.attempt===attempt?{nextReview:{phase:state.stage_failure?'failure':state.phase,
      evidence_refs:[probe.evidence.evidenceId]}}:{}),
    reviewed:state.reviewed,nextActions:probe?['eda_review','eda_repair_policy']:state.next_actions,pendingAction:run.state?.action??null,
    result:operationResult(response, state, probe),
    measurements:Object.fromEntries(Object.entries(metrics).filter(([key,v])=>Number.isFinite(v)&&
      ['timing__setup__ws','timing__hold__ws','timing__drv__max_cap','timing__drv__max_slew','power__total','route__drc_errors'].includes(key))),
    ...adapterDetails(receipt, routeFacts, checkedVerdict, reference),
    findings:index?{summary:index.summary,worst:index.worst}:null,
    ...(!scripted&&root&&attempt&&stage==='synthesis'?{synthesis:synthesisResults(root,tag,attempt)}:{}),
    ...(!scripted&&root&&attempt&&stage==='route'&&state.stage_failure?{routing:routeFailureReports(root,tag,attempt)}:{}),
    history:records.filter(r=>r.hypothesis||r.identicalImplementation).map(r=>({run:r.run,attempt:r.attempt,
      changes:r.changes,target:r.hypothesis?.target,observation:r.observed,targetObservation:r.targetObservation,identicalImplementation:r.identicalImplementation,
      evidence:r.repairEvidence})),decision:state.model_decision,repairObservation:state.repair_observation,
    ...(!scripted&&root&&attempt&&(isProbe||state.stage_failure)?{recommendedReads:diagnosticSources(root,tag,attempt),
      physicalHints:physicalHintSummary(root,tag,attempt)}:{}),
    evidence:root&&attempt?[...(probe?[probe.evidence]:[]),reference('input-lock.json'),
      ...(stage&&readJson(path.join(root,dir,stage+'-execution.json'))?[reference(stage+'-execution.json')]:[]),
      ...(state.current_verdict?[reference('verdict.json')]:[])]:[]};
}

// Full state remains available through eda_status(decision_snapshot:true).
export function noticeSnapshot(snapshot){
  if(snapshot.partial)return snapshot;
  const {contract,decision,...rest}=snapshot;
  return {...rest,contract:contract?{period:contract.period,pdk:contract.pdk,sdcPolicy:contract.sdcPolicy,
    acceptance:contract.acceptance?.policy,limits:contract.limits,physicalLocks:contract.execution?.physical_locks}:null,
    decision:decision?{phase:decision.phase,action:decision.decision?.action,stage:decision.decision?.stage,
      attempt:decision.attempt,used:decision.used}:null};
}

// Replace completed EDA-only spans on the model-visible surface. Human messages,
// other tools and provider instructions form boundaries. Original events stay addressable.
export function compactDecisionHistory(session,snapshot) {
  if(!session.surface?.nodes)return;
  const nodes=[...session.surface.nodes];
  let span=[],pending=new Set(),size=0;
  function flush(){
    if(span.length>1&&!pending.size&&size>1600){
      const summary=createUserMessage({source:{kind:'eda-execution',form:'notice',summary:'eda-history'},
        content:[{type:'text',text:JSON.stringify({runId:snapshot.runId,archived:[span[0],span.at(-1)],
          receipt:snapshot.receipt,history:'EDA records available by operation and evidence ID.'})}]});
      session.append('user/message',summary,{surfaceOp:{op:'replace',startSeq:span[0],endSeq:span.at(-1)},sourceEventSeqs:span});
    }
    span=[];pending=new Set();size=0;
  }
  for(const seq of nodes){
    const e=session.eventAt(seq),m=e?.data?.message;
    if(e?.type==='assistant/message'){
      const calls=m.content.filter(b=>b.type==='tool-call');
      if(pending.size||calls.some(c=>!/^(eda_|task_|project_)/.test(c.name))||(!span.length&&!calls.length)){flush();continue;}
      for(const c of calls)pending.add(c.id??c.callId);
    }else if(e?.type==='tool/result'&&pending.has(m.toolCallId)){
      pending.delete(m.toolCallId);
    }else if(e?.type!=='user/message'||!['eda-execution','time-context'].includes(e.data.source?.kind)){
      flush();continue;
    }
    span.push(seq);size+=JSON.stringify(m?.content??e.data.content).length;
  }
  flush();
}
