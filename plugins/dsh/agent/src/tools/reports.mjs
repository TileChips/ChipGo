import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {setTimeout as waitForOperation} from 'node:timers/promises';
import {digest} from '../../../../../engine/runner/api/projects.mjs';
import {readJson, atomicJsonWrite} from '../state.mjs';
import {sendRunRequest, engineRunDir} from '../runs.mjs';
import {runPort} from '../run-port.mjs';
import {compareImplementationEvidence, renderComparisonReport, renderSingleReport, singleImplementationEvidence} from '../../../../../engine/runner/api/evidence.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {evidenceReference} from '../session-evidence.mjs';
import {costBudget, costDirectory, recordCost} from '@chipgo/core/policy/cost-budget';
import {deliveryOnly} from '../task-cost.mjs';
import {operationContext, readOperations} from '../tool-operations.mjs';
import {evaluateTask} from '../task-evaluation.mjs';
import {select} from '../tool-registration.mjs';

export function registerReports({store, register}) {
  // ── Host/evidence inspection (read-only) ─────────────────────────────────
  register({
    name:'eda_operation',refreshClientState:false,isConcurrencySafe:true,
    description:'Query durable tool operations by operation_id or model call_id. wait_ms accepts 0–30000. For long EDA stages end the waiting turn after recording the operation ID; completion wakes this session automatically. Execution and response delivery are independent.',
    parameters:{operation_id:{type:'string'},call_id:{type:'string'},include_result:{type:'boolean'},limit:{type:'integer'},wait_ms:{type:'integer'}},
  },async(args,{session,exec})=>{
    const wait=args.wait_ms??0;
    if(!Number.isInteger(wait)||wait<0||wait>30000)throw Error('wait_ms must be 0–30000');
    const until=Date.now()+wait;
    let result=readOperations(session,args);
    while((args.operation_id||args.call_id) && result.executionStatus==='running' && Date.now()<until){
      await waitForOperation(Math.min(500,until-Date.now()),undefined,{signal:exec.signal});
      result=readOperations(session,args);
    }
    const action=result.actions?.at(-1);
    if(action?.tag && action.attempt){
      const dir=path.join(engineRunDir(store.workspace,action.tag),`attempt-${String(action.attempt).padStart(2,'0')}`);
      const live=readJson(path.join(dir,action.action==='route_probe'?'route-probe-progress.json':'routing-progress.json'),null);
      if(live && live.checked_at*1000>=Date.parse(result.createdAt))result.routeProgress=live;
    }
    return result;
  });
  const reportAttempt=(session,id,pinned)=>{
      const run=runPort(session).readRun(id),job=engineRunDir(store.workspace,run.run.tag);
      const attempt=pinned??readJson(path.join(job,'status.json'),{}).attempt;
      if(!Number.isSafeInteger(attempt)||attempt<1)throw Error('Current attempt identity missing');
      return {attempt,runId:run.runId,tag:run.run.tag, work:path.join(job,`attempt-${String(attempt).padStart(2,'0')}`)};
  };
  const compareRuns=(args,session)=>{
    const baseline=reportAttempt(session,args.baseline_run_id,args.baseline_attempt);
    const candidate=reportAttempt(session,args.candidate_run_id,args.candidate_attempt);
    if(baseline.runId===candidate.runId&&baseline.attempt===candidate.attempt)throw Error('Choose two different implementations');
    return compareImplementationEvidence(baseline.work,candidate.work);
  };
  const reportTask=(session,work)=>{
    const identity=readJson(path.join(work,'input','task-requirements.json'),{});
    const current=session.task();
    const task=identity.version===current?.version ? current : Number.isSafeInteger(identity.version) && identity.version>0
      ? readJson(path.join(session.taskDir,'versions','v'+identity.version,'definition.json'),null) : null;
    return identity.id && identity.id===task?.id?task:null;
  };
  const reportEvaluation=(session,task)=>{
    const {actions,...evaluation}=evaluateTask(session,task);
    return evaluation;
  };
  const singleReport=(session,id,locale,selected)=>{
    const startedAt=Date.now();
    const {attempt,work,runId,tag}=reportAttempt(session,id,selected?.attempt);
    if(selected&&(selected.runId!==runId||selected.tag!==tag))throw Error('Use the selected delivery or compare implementations explicitly');
    id=runId;
    const result=singleImplementationEvidence(work);
    if (!result.accepted) return {generated:false,blocked:true,failure_category:'unaccepted_run',...result};
    const task=reportTask(session,work);
    if (task){
      result.taskCost=costBudget(session.taskDir,task);
      result.evaluation=reportEvaluation(session,task);
    }
    result.designBoundary=readJson(path.join(work,'design-boundary.json'));
    result.acceleratorDiagnosis=readJson(path.join(work,'accelerator-diagnosis.json'));
    const suffix=operationContext.getStore()?.id.slice(3,19) ?? crypto.randomUUID();
    const dir=path.join(session.traceDir,'verified-reports'),name=`baseline-${id}-attempt-${attempt}-${locale}-${suffix}`;
    const json=path.join(dir,name+'.json'),file=path.join(dir,name+'.md');
    atomicJsonWrite(json,{schema:1,runId:id,attempt,locale,selected,...result});
    const markdown=renderSingleReport(result,id,attempt,locale)+(selected?'\n\nSnapshot `'+selected.snapshot+'` · '+(selected.gds?'GDS':'Layout')+' SHA256 `'+(selected.gds??selected.layout).sha256+'`\n':'');
    fs.writeFileSync(file,markdown);
    if (result.taskCost) recordCost(costDirectory(session.taskDir,task),{kind:'tool',phase:'delivery',
      startedAt,endedAt:Date.now(),tool:'single-implementation-report'});
    const refs=[file,json].map(value=>evidenceReference(path.relative(session.dir,value).replaceAll('\\','/')));
    const {rtlHashes,artifacts,checks,stageSeconds,power,verificationScope}=result;
    const inputs=Object.entries(rtlHashes);
    const delivery={selected,attemptDir:work,artifacts,checks,stageSeconds,power,
      functionalStatus:verificationScope?.functional_status ?? null,
      timingCorners:verificationScope?.timing_corners ?? null,
      limitations:verificationScope?.limitations ?? [],
      rtlCount:inputs.length, ...(Buffer.byteLength(JSON.stringify(rtlHashes))<=4000 ? {rtlHashes} : {})};
    return {generated:true,mode:'single-run',runId,tag,file,json,sha256:digest(file),evidence:refs,
      result:select(result,['accepted','status','acceptanceId','verificationPolicy','top','periodNs','timingConditions','metrics']),delivery};
  };
  const autopilot=async(session,runId,signal,locale='zh')=>{
    const delivery_only=deliveryOnly(costBudget(session.taskDir,session.task()));
    const result=await sendRunRequest(session,runId,'autopilot',{delivery_only}, {signal,timeoutMs:23*3600*1000});
    if(result.running)return result;
    if(runPort(session).readRun(runId).run?.begin?.model_supervised)
      return {...compactAdvanceResult(result,runId,result.state?.tag),requires_model_review:true};
    const passed=result.waiting ? null : result.state?.current_verdict?.passed ??
      (result.blocked || result.state?.failed ? false : null);
    const failure=select(result.state?.stage_failure,['stage','category','error','report']);
    let report;
    if (passed) {
      try { const selected=await store.resolveDelivery(session); report=singleReport(session,selected?.runId??runId,locale,selected); }
      catch (error) { report={generated:false,deliveryStatus:'failed',reason:error.message.slice(0,800),next_actions:['eda_report']}; }
      if (!report.generated) report={...report,deliveryStatus:'failed',next_actions:['eda_report','eda_evidence']};
    }
    const delivered=report?.generated===true;
    const state=select(compactAdvanceResult(result,runId,result.state?.tag).state,
      ['phase','verificationPolicy','attempt','stage_index','failed','current_verdict','frontend_feedback','recovery','next_actions']);
    if (delivered && state) state.next_actions=[];
    return {runId,tag:result.state?.tag,passed,blocked:result.blocked??false,
      ...(delivered?{complete:true,next_actions:[],
        instruction:'First acceptance PASS and delivery complete. Use report.result and report.delivery for the final answer. Null means unreported. If the user asked to stop at first PASS, finish the turn now.'}:{}),
      ...(passed===null && !result.waiting?{executionStatus:'unknown'}:{}),
      ...(report?.deliveryStatus==='failed'?{deliveryStatus:'failed'}:{}),
      ...(result.waiting?{waiting:true,attemptsRemaining:result.attemptsRemaining ?? null}:{}),
      failure_category:report?.deliveryStatus==='failed'?'report_delivery_failed':result.failure_category??failure?.category??null,
      next_action:delivered?null:result.next_action,
      reason:failure?.error??result.reason??result.next?.reason??null,
      ...(failure?{failure}:{}),
      steps:result.steps?.slice(-12).map(step=>select(step,['action','stage','attempt'])),stepCount:result.steps?.length,frontend_feedback:result.frontend_feedback??result.state?.frontend_feedback,
      recovery:result.state?.recovery,
      state,
      ...(report?{report}:{})};
  };
  register({
    name:'eda_compare',
    description:'Compare two independently accepted ORFS runs owned by this session. Checks frozen requirements, clock/SDC, toolchain and metric/report hashes. Power improvement requires matched method/activity/coverage/period/corner sets and worst-corner statistic. Returns per-corner power components, physical-overhead deltas, verification limits and baseline-retention decision.',
    parameters:{baseline_attempt:{type:'integer'},candidate_attempt:{type:'integer'},baseline_run_id:{type:'string',required:true},candidate_run_id:{type:'string',required:true}},
    isConcurrencySafe:true,
  }, (args,{session})=>compareRuns(args,session));
  register({
    name:'eda_report',
    description:'Generate verified Markdown and JSON. For the selected SDS delivery omit run_id. For an unselected run pass run_id. For a PPA comparison, pass baseline_run_id and candidate_run_id for two distinct accepted runs. Use one form only.',
    parameters:{baseline_attempt:{type:'integer'},candidate_attempt:{type:'integer'},run_id:{type:'string'},baseline_run_id:{type:'string'},candidate_run_id:{type:'string'},locale:{type:'string',enum:['zh','en']}},
  },async(args,{session})=>{
    const locale=args.locale==='en'?'en':'zh', dir=path.join(session.traceDir,'verified-reports');
    if (args.run_id||!args.baseline_run_id&&!args.candidate_run_id) {
      if (args.baseline_run_id!==undefined || args.candidate_run_id!==undefined) throw Error('Choose single-run or comparison mode');
      const selected=await store.resolveDelivery(session);
      return singleReport(session,args.run_id??selected?.runId,locale,selected);
    }
    if (!args.baseline_run_id || !args.candidate_run_id) throw Error('Provide run_id or both comparison IDs');
    const result=compareRuns(args,session);
    if(result.basis!=='matched')return {generated:false,blocked:true,failure_category:'incomparable_evidence',reasons:result.reasons};
    const task=reportTask(session,reportAttempt(session,args.candidate_run_id,args.candidate_attempt).work);
    if(task)result.evaluation=reportEvaluation(session,task);
    const runIds=[args.baseline_run_id,args.candidate_run_id];
    const suffix=operationContext.getStore()?.id.slice(3,19) ?? crypto.randomUUID();
    const name=`ppa-${runIds.join('-')}-${locale}-${suffix}`;
    const json=path.join(dir,name+'.json'),file=path.join(dir,name+'.md');
    atomicJsonWrite(json,{schema:1,runIds,locale,...result});
    const markdown=renderComparisonReport(result,runIds,locale);
    fs.writeFileSync(file,markdown);
    return {generated:true,file,json,sha256:digest(file),evidence:[file,json].map(value=>evidenceReference(path.relative(session.dir,value).replaceAll('\\','/'))),
      comparison:{delta:result.delta,recommendation:result.recommendation,objectiveDecision:result.objectiveDecision}};
  });
  return {autopilot,reportAttempt};
}
