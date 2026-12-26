import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import {supportsOptimization} from '../../../../engine/runner/optimization-binding.mjs';
import harnessPackage from '@deepseek-ai/dsh/package.json' with {type:'json'};
import {benchmarkDefinition, projectSnapshot, taskAcceptance, taskSource, validateDefinition} from '../../../../engine/runner/task.mjs';
import {reportIndex} from '../../../../engine/runner/report-index.mjs';
import manualLibrary from '../../../../desktop/src/manual-library.cjs';
// ChipGO tools for the official DSH web host.
//
// Classic execution semantics are preserved by reusing engine/runner modules
// (ProjectTools, prepareDesign, task vault, environment probe, access policy).
// What changes is the state boundary: the official host is multi-session, so
// every tool derives its Session identity from the Cordis execution context and
// keeps work copies/task vault/durable runs under that Session's state dir.
import fs from 'node:fs';
import {projectMetadataName} from '../../../../engine/runner/project-metadata.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {setTimeout as waitForOperation} from 'node:timers/promises';

import {confined, digest} from '../../../../engine/runner/project.mjs';
import {publicTask, engineeringContext, memory, remember, enforceRequirements, confirmRequirements, reviseRequirements, confirmedRevision,canonical} from '../../../../engine/runner/task.mjs';
import {PHYSICAL_POLICY, normalizeBeginArguments, runVerificationPolicy} from '@chipgo/core/policy/verification-policy';
import os from 'node:os';
import {confirmedFlow,resolveFlow,resolveTaskFlow,retargetOrfs,flowCapabilities,flowSchema,flowStages,isBuiltinOrfs,orfsCommandArgs,orfsProfileForPdk} from '../../../../engine/runner/flow-profiles.mjs';
import {prepareDesign} from '../../../../engine/runner/design.mjs';
import {resolveDesignPaths} from '../../../../engine/runner/design-paths.mjs';
import {DEFAULT_ORFS_PROFILE,DEFAULT_PDK,PDK_PLATFORMS,platformId} from "../../../../engine/runner/platforms.mjs";
import projectFiles from '../../../../desktop/src/project-files.cjs';
import {publishNewRtl} from '../../../../engine/runner/publish-rtl.mjs';
import {checkDesignAdmission} from '@chipgo/core/policy/admission-checks';
import {implementationIntent} from '../../../../engine/runner/implementation-intent.mjs';
import {acceptancePreflight as runAcceptancePreflight} from './acceptance-preflight.mjs';
import {correctUnexecutedAdmission} from '../../../../engine/runner/admission-correction.mjs';
import {replacementBudget} from '../../../../engine/runner/recovery.mjs';
import {FINAL_POLICY,PROGRESS_POLICY,PROGRESS_SETTINGS,isAdaptive,isRenewable} from '@chipgo/core/policy/verification-policy';
import {unchangedVerificationStop} from './verification-recovery.mjs';
import {admitRtlRevision} from '../../../../engine/runner/rtl-feedback.mjs';
import {commandEvidence} from '../../../../engine/runner/evidence.mjs';
import {currentUserRequest, readJson, atomicJsonWrite, PLUGIN_ID, PLUGIN_VERSION} from "./state.mjs";
import {
  sendRunRequest, closeRun, listRuns, summarizeRun,
  canResumeRun,resumeRun,
  engineRunDir, recoverRun, RUN_IDLE_MS, findRunId,
} from './runs.mjs';
import {scheduleClientStateRefresh, CLIENT_STATE_RELATIVE, attemptRowsForTag, attemptVerdictForTag} from './read-model.mjs';
import {snapshots as designSnapshots} from './core-evidence.mjs';
import {designSummary} from '@chipgo/core';
import {runPort} from './run-port.mjs';
import {installCore} from './core-binding.mjs';
import {executionTarget,readExecutionTarget,sshHostAlias} from '../../../../engine/runner/execution-target.mjs';
import {collectPreflight,runCommand,writePreflight,adapterMemory,sshResources,inspectCheckpoints,runOrfsSshDiagnostic} from './preflight.mjs';
import {sshDelivery, isSshOrfsRun} from './ssh-delivery.mjs';
import desktopContract from './desktop-contract.cjs';
import {registerExternal} from './external.mjs';
import {runtimeProbe} from './runtime-probe.mjs';
import {compareImplementationEvidence, physicalOverhead, renderComparisonReport, renderSingleReport, singleImplementationEvidence, verifiedLefArtifact} from '../../../../engine/runner/engineering-evidence.mjs';
import {toolAvailability} from "./confirmation.mjs";
import {reviewStoppedFailure} from './stopped-review.mjs';
import {sealReusedCts} from './reused-cts.mjs';
import {compactAdvanceResult} from './advance-result.mjs';
import {apiOperationContext} from './api-context.mjs';
import {environmentCommand, linuxPath} from '../../../../engine/runner/transport.mjs';
import {runVerifierCommand} from '../../../../engine/runner/run-verifier.mjs';
import {prepareReference, registerReference} from '../../../../engine/runner/reference-workflow.mjs';
import {prepareSdc, SDC_OPTIONS_DESCRIPTION} from '../../../../engine/runner/sdc.mjs';
import {constraintRecovery} from '../../../../engine/runner/constraint-recovery.mjs';
import {applyLauncherOptions, proposalExecution, attemptBudget, recordPolicy, validateExecution, DEFAULT_STAGE_TIMEOUT_SECONDS, EXECUTION_OPTIONS_DESCRIPTION} from '@chipgo/core/policy/execution-policy';
import {reportText,TEXT_EVIDENCE} from './report-text.mjs';
import {evidenceReference,readSessionEvidence,resolveSessionEvidence,presentEvidence,PRESENT_FILES_DESCRIPTION} from './session-evidence.mjs';
import {attemptEvidence,queryEvidence,stageFindings,diagnosticSources,physicalHintSummary} from './evidence-query.mjs';
import {progressVersion} from './run-progress.mjs';
import {repairCandidates,repairHypothesis} from './repair-candidates.mjs';
import {orfsCheckpointOrder,checkpointReviewPhase,projectCheckpointEdits,implementationPlan,orfsParameters,recoveryConfigFromRun,taskParameterLocks} from '../../../../engine/runner/implementation-changes.mjs';
import {taskAttemptSummary} from "./attempt-ledger.mjs";
import {previewOptimization, readOptimizationRequest} from './optimization-plan.mjs';
import {costBudget,costConfig,costDirectory,recordCost} from '@chipgo/core/policy/cost-budget';
import {deliveryOnly, costCommandArgs} from "./task-cost.mjs";

import {claimProbe,planProbe,probeReceipts,probeSummary} from './route-probes.mjs';
import {operationContext, readOperations} from "./tool-operations.mjs";

import {evaluateTask} from './task-evaluation.mjs';
import {askUser, questionText, confirmPhysicalRerun, createToolRegistration, executionSummary, select} from './tool-registration.mjs';

const MAX_TEXT = 24000;
const RUN_EVIDENCE_SUFFIX = TEXT_EVIDENCE;
function authoritativePassed(verdict, fallback = null) {
  if (verdict?.acceptance_schema===2 && verdict.electrical_pass!==true) return false;
  if (['PASS', 'PASS_WITH_LIMITATIONS'].includes(verdict?.result_status)) return true;
  if (['FAIL', 'INCOMPLETE', 'INVALID_BENCHMARK'].includes(verdict?.result_status)) return false;
  if (typeof verdict?.passed === 'boolean') return verdict.passed;
  return fallback;
}

function runEvidencePath(job,relative){
  // Verifier artifact paths are relative to the attempt; accept that documented
  // input/... form too, and always return the resolved run-relative path.
  if(typeof relative==='string'&&relative.startsWith('input/')&&!fs.existsSync(path.join(job,relative))){
    const attempt=readJson(path.join(job,'status.json'),{})?.attempt;
    if(Number.isSafeInteger(attempt)&&attempt>0)relative=`attempt-${String(attempt).padStart(2,'0')}/`+relative;
  }
  return {file:confined(job,relative),relative};
}

function engineEvidenceRead(workspace, tag, relative, options={}) {
  const job = engineRunDir(workspace, tag);
  if (!fs.existsSync(job)) throw Error('Run directory missing: ' + tag);
  const resolved=runEvidencePath(job,relative),file=resolved.file;
  if (!RUN_EVIDENCE_SUFFIX.test(file)) throw Error('Select a text evidence file, e.g. .json, .log, .rpt or .mk');
  if (!fs.statSync(file).isFile()) throw Error('Select a file');
  return {tag, path: resolved.relative, sha256: digest(file), ...reportText(file,options)};
}

function projectEvidenceRead(session, relative) {
  const root = session.projectOrThrow().root;
  const file = confined(root, relative);
  if (!fs.statSync(file).isFile()) throw Error('Evidence must be a file');
  return {path: relative, scope: 'project', sha256: digest(file)};
}

function commandEvidenceRead(session, reference) {
  const file = commandEvidence(session.traceDir, reference);
  return {path: file, scope: 'command', sha256: digest(file)};
}

function ownedTags(session) {
  const tags = new Set();
  try {
    for (const entry of fs.readdirSync(session.runsDir, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const run = readJson(path.join(session.runsDir, entry.name, 'run.json'), null);
      if (run?.tag) tags.add(run.tag);
    }
  } catch {}
  const record = readJson(session.sessionFile, null) || {};
  for (const tag of record.boundTags || []) tags.add(tag);
  return tags;
}

function bindTag(session, tag) {
  const record = readJson(session.sessionFile, null) || {};
  const tags = new Set(record.boundTags || []);
  tags.add(tag);
  session.persist({currentTag: tag, boundTags: [...tags]});
}

function flowState(recovered) {
  const summary = summarizeRun(recovered);
  const state=recovered.state?.engineState;
  const engineState=state?.verificationPolicy===PHYSICAL_POLICY
    ? compactAdvanceResult({state},recovered.runId,recovered.run?.tag).state : state ?? null;
  const ssh=recovered.run?.begin?.flowProfile?.runtime==='ssh';
  const remote=ssh?readJson(path.join(engineRunDir(recovered.run.workspace,recovered.run.tag),'ssh-status.json')):null;
  const detached=ssh && recovered.state?.closeReason==='ssh-detached' && !recovered.live;
  return {
    ...summary,
    ...(ssh?{remoteExecution:detached?{...remote,lastObserved:remote?.state,state:remote?.state==='cancel_pending'?'cancel_pending':'disconnected'}:remote}:{}),
    progressVersion:progressVersion(recovered.runId,state),
    engineState,
    recentActions: (recovered.state?.actions || []).slice(-12),
    ...(detached?{next_action:{name:'eda_recover',arguments:{run:recovered.runId,resume:true}}}:summary.taskStatus==='diagnosing'?{next_action:{name:'eda_evidence',arguments:{run:recovered.runId}}}:
      canResumeRun(recovered)?{next_action:{name:'eda_advance',arguments:{run:recovered.runId}}}:{}),
    lastError: recovered.state?.lastError ?? recovered.state?.error ?? null,
    note: canResumeRun(recovered) ? 'Executor released. The next advance or repair restores this attempt.' : recovered.live
      ? 'Persistent run active in the background. Use eda_state after closing the UI or starting a new turn.'
      : 'Persistent run unavailable. Report only recorded evidence. Never fabricate stages or acceptance results.',
  };
}

async function raceAbort(promise, session, exec, instance) {
  if (!exec?.signal) return promise;
  if (exec.signal.aborted) throw Error('ABORTED: Operation cancelled');
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      try { instance?.dispose?.(); } catch {}
      if (session.project === instance) session.project = null;
      session.log('command aborted by host signal; session project instance released');
      reject(Error('ABORTED: Command cancelled. Work copy and evidence retained.'));
    };
    exec.signal.addEventListener('abort', abort, {once: true});
    promise.then(value => {
      if (settled) return;
      settled = true;
      exec.signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      exec.signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

function taskOf(session) {
  const task = session.task();
  if (!task) throw Error('No task work copy. Use project_prepare to select the design directory or supply project_path in task_propose or eda_environment.');
  return task;
}

async function inspectDrivingPin({workspace,distro,cell,pin,signal,profile,flow}) {
  if(flow?.runtime==='ssh' && !flow.adapters) {
    const result=await runOrfsSshDiagnostic({workspace,flow,action:'pin',args:[cell,pin]});
    signal?.throwIfAborted();
    if(result.code!==0)throw Error(result.stderr || result.error || 'Remote PDK binding inspection failed');
    return JSON.parse(result.stdout);
  }
  const script=await linuxPath(path.join(engineDirectory(workspace), 'library_bindings.py'),distro);
  const probe=await runVerifierCommand(environmentCommand(orfsCommandArgs(flow??profile,['python3',script,cell,pin]),distro),{signal,timeoutMs:30000});
  if(probe.returncode!==0)throw Error('PDK binding inspection failed: '+probe.stderr);
  return JSON.parse(probe.stdout.trim());
}

/** Register every ChipGO tool on the host tool registry. */
export function registerEdaTools({ctx, store, pluginSha, toolsInventory = [], admissionWorkload, probeExecutionTarget=collectPreflight, probeResources = runtimeProbe, acceptancePreflight = runAcceptancePreflight, drivingPinProbe = inspectDrivingPin}) {
  const intakeIntent = (exec, args = {}) => {
    const definition = args.definition;
    if (!isBuiltinOrfs(definition?.flowProfile)) return 'adapter';
    const mode = store.agentModeOf?.(exec.agent) ?? 'standard';
    if (mode === 'chipgo-backend' || mode === 'chipgo-closure') return 'backend';
    if (mode !== 'standard') return null;
    const acceptance = definition?.acceptance?.policy ?? definition?.acceptance;
    if (['physical-signoff','functional-and-physical'].includes(acceptance) ||
        ['physical-only','rtl-and-physical'].includes(definition?.execution?.mode)) return 'backend';
    return args.intent ?? null;
  };
  const draftTarget=session=>readJson(path.join(session.dir,'requested-execution-target.json'),undefined)?.target;
  function projectSelection(task) {
    if (!task?.workFolder) return {};
    const exists = name => fs.existsSync(path.join(task.workFolder,name));
    const file = projectMetadataName('flow',exists);
    if (!exists(file)) return {};
    const selection=readJson(confined(task.workFolder,file),null);
    if(typeof selection?.flowProfile!=='string')throw Error(file+' requires a registered flowProfile ID');
    return selection;
  }
  function sessionFlow(session,profile) {
    const task=session.task();
    if(task?.definition?.flowProfile)return confirmedFlow(session.taskDir,task);
    const selection=projectSelection(task);
    return resolveFlow(profile??selection.flowProfile,null,draftTarget(session),selection.toolchain);
  }
  const intentParameter = {type:'string', enum:['backend','general'], description:'In Standard, classify the requested deliverable. Choose backend for physical implementation'};
  const log = line => store.log(line);

  const register = createToolRegistration({ctx, store, toolsInventory, log});
  installCore({register,ctx,store,probeResources,pluginSha});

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
  register({
    name: 'eda_resources',
    description: 'Read host RAM and Docker jobs using native exit codes. Before launching concurrent EDA flows, compare minimum_memory_mib with available budget. Resource contention is waiting, not a failed design: do not stop another conversation’s job or relax acceptance. Returns immediately; do not use multi-minute shell sleeps to monitor jobs.',
    parameters: {minimum_memory_mib: {type: 'integer'}, container: {type: 'string'}, log_path: {type: 'string', description: 'Optional absolute Linux .log/.rpt path inside a bind mount of the selected container; bounded tail only.'}},
    isConcurrencySafe: true,
    timeoutMs: 60000,
  }, (args, {exec, session}) => {
    const flow=sessionFlow(session);
    if(flow?.runtime==='ssh')return sshResources(flow.sshTarget,args.minimum_memory_mib??16384);
    if (flow.adapters) return adapterMemory(args.minimum_memory_mib ?? 16384,{flow,session,args,probe:probeResources,signal:exec.signal});
    return runtimeProbe(session,args,exec.signal);
  });
  register({
    name: 'eda_register_external',
    description: 'Bind external evidence to this conversation’s workbench. Registration is NOT task confirmation or authorization to execute. This imports existing reports only. For new physical implementation use eda_begin. Supply evidence_dir inside the current project, or engine_tag for an existing unbound local engine run. Keeps original reports and limitations; never replaces the ORFS run.',
    parameters: {evidence_dir: {type: 'string'}, engine_tag: {type: 'string'}, title: {type: 'string'}},
  }, (args, {session}) => registerExternal(session, args));

  register({
    name: 'eda_hello',
    refreshClientState: false,
    description: 'Report the ChipGO host binding for this design session: workspace, per-session EDA state root, pinned engine availability, access preset, durable-run support and tool inventory. Use before inspecting EDA evidence.',
    isConcurrencySafe: true,
  }, (_args, {session,exec}) => ({
    plugin: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
    host: process.env.EDA_STUDIO_DSH_SHELL === '1' ? 'dsh-web' : 'unknown',
    workspace: store.workspace,
    workspaceExists: fs.existsSync(store.workspace),
    runsRootExists: fs.existsSync(path.join(store.workspace, 'desktop/eda/.runtime/runs')),
    engine: fs.existsSync(path.join(engineDirectory(store.workspace), 'engine.py')),
    dshHome: process.env.DSH_HOME || null,
    node: process.version,
    sessionId: session.sessionId,
    sessionCwd: session.cwd,
    sessionStateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
    access: store.access,
    limits: store.limits,
    durableRuns: {supported: true, heartbeatMs: 2000, idleCloseMs: RUN_IDLE_MS(), stateDir: 'desktop/eda/.runtime/dsh/<session>/runs'},
    clientState: CLIENT_STATE_RELATIVE,
    tools: toolsInventory.slice().sort(),
    availableTools: toolsInventory.filter(toolAvailability(store,exec).allows).sort(),
    executionGuide:{
      preparation:['project_list','project_read','project_search','task_source','eda_preflight','eda_resources','task_propose'],
      confirmedProject:['project_prepare','project_list','project_read','project_search','project_write','project_edit','project_run','eda_sdc_prepare'],
      implementation:['eda_begin','eda_advance','eda_autopilot','eda_inspect','eda_report'],
      optimization:['eda_repair_policy','eda_begin(rerun_reason)','eda_compare'],
      acceptance:taskAcceptance(session.task()),
      physical:'For a fixed macro boundary supply definition.physical:{die_area_um:[x0,y0,x1,y1]} and matching absolute DIE_AREA config. Unspecified geometry does not establish tile integration compliance.',
      evidence:'Use session-scoped project/EDA tools and published schemas. Host source, caches and other sessions are not design inputs. Never infer power corner from raw metrics.power__total. Compare cell classes and wirelength using eda_compare.',
    },
  }));

  register({
    name: 'eda_runs',
    description: 'List only durable and historical EDA runs owned by this Session. Other sessions remain invisible, even under full access.',
    parameters: {limit: {type: 'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20;
    const durable = listRuns(session, {limit});
    const index = readJson(path.join(store.workspace, 'desktop/eda/.runtime/desktop-index.json'), {});
    const runsRoot = path.join(store.workspace, 'desktop/eda/.runtime/runs');
    const owned = ownedTags(session);
    const evidence = [];
    for (const id of fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot) : []) {
      if (!owned.has(id)) continue;
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) continue;
      const dir = path.join(runsRoot, id);
      if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue;
      const status = readJson(path.join(dir, 'desktop-status.json'), {});
      const summary = readJson(path.join(dir, 'summary.json'), null);
      const manifest = readJson(path.join(dir, 'manifest.json'), {});
      const attempts = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
        : [];
      const latestVerdict = attempts.length ? readJson(path.join(dir, attempts.at(-1), 'verdict.json'), null) : null;
      const verdictPassed = authoritativePassed(latestVerdict, summary?.passed ?? null);
      const resultStatus = typeof latestVerdict?.result_status === 'string' ? latestVerdict.result_status : summary?.result_status ?? null;
      const terminalState = typeof latestVerdict?.passed === 'boolean' || resultStatus ? (verdictPassed === true ? 'passed' : 'failed') : null;
      evidence.push({
        id, title: index[id]?.title || id,
        state: terminalState || status.state || (summary ? (summary.passed ? 'passed' : 'failed') : 'historical-incomplete'),
        benchmark: manifest.benchmark || status.benchmark || null,
        attempts: summary?.attempts ?? null,
        seconds: summary?.seconds ?? null,
        verdictPassed,
        resultStatus,
        owned: owned.has(id),
        evidenceDir: 'desktop/eda/.runtime/runs/' + id,
      });
    }
    evidence.sort((a, b) => b.id.localeCompare(a.id));
    return {
      workspace: store.workspace, sessionId: session.sessionId, durable,
      evidence: evidence.slice(0, limit),
      durableTruncated: durable.length >= limit, evidenceTruncated: evidence.length > limit,
    };
  });

  register({
    name: 'eda_qor',
    description: 'Read-only QoR/PPA projection. Metrics are explicitly split into preliminary_metrics (before independent verification) and verified_metrics (copied from the verifier only); acceptance is never claimed here.',
    parameters: {run_id: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const recovered = typeof args.run_id === 'string' && args.run_id ? runPort(session).readRun(args.run_id) : runPort(session).currentRun();
    if (!recovered) throw Error('No EDA run. Use eda_begin to freeze inputs and start the persistent flow.');
    const tag = recovered.run?.tag || recovered.state?.tag || null;
    // Oldest first so baseline -> candidate reads naturally.
    const rows = tag ? attemptRowsForTag(store.workspace, tag).reverse() : [];
    const baselineRow = rows[0] || null;
    const candidateRow = rows.at(-1) || null;
    const attemptView = row => ({
      attempt: row.n,
      state: row.state,
      verdictPassed: row.verdictPassed,
      seconds: row.seconds,
      updatedAt: row.updatedAt,
      metrics: row.metrics,
      violations: row.violations,
      power: {totalW: row.power?.totalW ?? null, corner: row.power?.corner ?? null,
        measurement_type: row.power?.measurement_type ?? 'vectorless',
        activity_assumption: row.power?.activity_assumption ?? null,
        coverage: row.power?.coverage_scope ?? row.power?.coverage ?? null},
      verdict: tag ? attemptVerdictForTag(store.workspace, tag, row.n) : null,
    });
    const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const difference = (next, base) => {
      const left = finite(next);
      const right = finite(base);
      return left === null || right === null ? null : Math.round((left - right) * 1e6) / 1e6;
    };
    const percent = (next, base) => {
      const left = finite(next);
      const right = finite(base);
      if (left === null || right === null || right === 0) return null;
      return Math.round(((left - right) / Math.abs(right)) * 1e4) / 100;
    };
    const candidateVerdict = tag && candidateRow ? attemptVerdictForTag(store.workspace, tag, candidateRow.n) : null;
    const verified = candidateVerdict && ['PASS', 'PASS_WITH_LIMITATIONS'].includes(candidateVerdict.result_status ?? candidateVerdict.resultStatus);
    const score = {
      functional: candidateVerdict?.verification_policy===PHYSICAL_POLICY ? null : (candidateVerdict?.functional_pass ?? candidateVerdict?.functionalPass) === true ? 1 : 0,
      physical: (candidateVerdict?.physical_pass ?? candidateVerdict?.physicalPass) === true ? 1 : 0,
      timing: (candidateVerdict?.timing_pass ?? candidateVerdict?.timingPass) === true ? 1 : 0,
      delivery_completeness: candidateVerdict?.delivery_completeness?.score ?? null,
      agent_process_quality: candidateVerdict?.agent_process_quality?.score ?? null,
    };
    return {
      schema: 2,
      runId: recovered.runId,
      tag,
      baseline: baselineRow ? attemptView(baselineRow) : null,
      candidate: candidateRow ? attemptView(candidateRow) : null,
      delta: {
        areaPct: percent(candidateRow?.metrics?.area, baselineRow?.metrics?.area),
        setupNs: difference(candidateRow?.metrics?.setup, baselineRow?.metrics?.setup),
        holdNs: difference(candidateRow?.metrics?.hold, baselineRow?.metrics?.hold),
        violations: difference(candidateRow?.violations, baselineRow?.violations),
      },
      attempts: rows.map(attemptView),
      preliminary_metrics: candidateRow?.metrics || null,
      verified_metrics: verified ? (candidateVerdict?.metrics || candidateRow?.metrics || null) : null,
      metric_status: verified ? 'verified' : 'projection-only',
      score,
      overhead: physicalOverhead(
        tag && baselineRow ? readJson(path.join(engineRunDir(store.workspace,tag),`attempt-${String(baselineRow.n).padStart(2,'0')}/input/runs/flow/final/metrics.json`),{}) : {},
        tag && candidateRow ? readJson(path.join(engineRunDir(store.workspace,tag),`attempt-${String(candidateRow.n).padStart(2,'0')}/input/runs/flow/final/metrics.json`),{}) : {}),
      comparisonInstruction:'For baseline/candidate runs call eda_compare. Never infer a power corner from unlabeled metrics.power__total.',
      note: 'projection only; acceptance comes from independent verifier',
    };
  });

  register({
    name: 'eda_run_report',
    description: 'Read owned-run evidence with SHA256. Path is relative to the run directory. JSON defaults to its head; logs default to their tail. offset/limit are byte ranges; follow nextOffset to read the complete report.',
    parameters: {run: {type: 'string', required: true}, path: {type: 'string', required: true},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, async (args, {session}) => {
    const runId = findRunId(session,args.run);
    const owned = runId ? runPort(session).readRun(runId) : null;
    const tag = owned?.run.tag ?? args.run;
    if (!ownedTags(session).has(tag)) throw Error('SESSION_ISOLATION_REQUIRED: Run is not owned by this session');
    const runsRoot = path.join(store.workspace, 'desktop/eda/.runtime/runs');
    const runDir = confined(runsRoot, tag);
    let relative = args.path;
    let file = confined(runDir, relative, true);
    if (!TEXT_EVIDENCE.test(file))
      throw Error('Text reports only. Use eda_evidence for structured results.');
    if (!fs.existsSync(file) && isSshOrfsRun(owned?.run)) {
      const index = readJson(path.join(runDir,'ssh-artifacts.json'),{})?.files || [];
      const attempt = owned.state?.engineState?.attempt;
      if (!/^attempt-\d+\//.test(relative) && Number.isInteger(attempt)) {
        relative = `attempt-${String(attempt).padStart(2,'0')}/${relative}`;
        file = confined(runDir,relative,true);
      }
      if (!fs.existsSync(file)) {
        const remote = index.find(row=>row.path===relative);
        if (!remote || remote.bytes > 1024*1024)
          return {available:false,remoteBytes:remote?.bytes??null,path:relative,
            next_action:{name:'eda_ssh_evidence',arguments:remote?{run:runId,action:'download',path:relative}:
              {run:runId,action:'list',query:path.basename(relative)}}};
        await sshDelivery(store.workspace,owned.run,{action:'download',path:relative});
      }
    }
    confined(runDir,relative);
    if (!fs.statSync(file).isFile()) throw Error('Select a file');
    return {run:tag,runId,tag,path:path.relative(runDir,file).split(path.sep).join('/'),sha256:digest(file),...reportText(file,args)};
  });

  register({
    name: 'eda_workspace_tree',
    description: 'List entries in this Session project root, excluding credentials, dependencies and runtime caches.',
    parameters: {path: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args,{session}) => {
    const project=session.projectOrThrow();
    return {...project.list({path:typeof args.path==='string'?args.path:''}),root:project.root};
  });

  // ── Durable run status / control ─────────────────────────────────────────

  register({
    name: 'eda_status',
    isConcurrencySafe: true,
    description: 'Read the real status of this Session\'s EDA run(s): durable run lifecycle, heartbeat age, phase/attempt/stage, last error and recent actions. Survives turn end and host restart; a dead run is reported interrupted, never completed.',
    parameters: {run: {type: 'string'}, limit: {type: 'integer'}, decision_snapshot:{type:'boolean',description:'Include the last durable stage receipt'}},
  }, (args, {session}) => {
    const snapshot=run=>args.decision_snapshot&&run?{lastDecisionSnapshot:readJson(path.join(session.runDir(run.runId),'decision-snapshot.json'))}:{};
    if (typeof args.run === 'string' && args.run) {
      const recovered = runPort(session).readRun(args.run);
      return {run: flowState(recovered),...snapshot(recovered)};
    }
    const runs = listRuns(session, {limit: Number.isInteger(args.limit) ? args.limit : 10});
    const active = runPort(session).currentRun();
    return {
      sessionId: session.sessionId,
      current: active ? flowState(active) : null,
      ...snapshot(active),runs,
      stateRoot: path.relative(store.workspace, session.runsDir).replaceAll('\\', '/'),
    };
  });

  register({
    name: 'eda_cancel',
    description: 'Stop the current durable EDA run. Forwards cancellation to the pinned engine worker (container/descendant cleanup) and records the real terminal state. Does not delete messages, run evidence or design artifacts.',
    parameters: {run: {type: 'string'}, reason: {type: 'string'}},
  }, async (args, {session}) => {
    const recovered = typeof args.run === 'string' && args.run ? runPort(session).readRun(args.run) : runPort(session).currentRun();
    if (!recovered) return {cancelled: false, reason: 'No EDA run in this session'};
    if (recovered.terminal && !canResumeRun(recovered)) return {cancelled: false, alreadyTerminal: true, run: summarizeRun(recovered)};
    const summary = await runPort(session).cancelRun(recovered.runId);
    if (summary.status === 'cancelling'||summary.remoteCancellation==='pending') return {cancelled: false, stopping: true, run: summary, instruction: 'Stopping. Check final status with eda_status.'};
    return {cancelled: recovered.run.begin?.flowProfile?.runtime==='ssh'?summary.status==='cancelled':true, run: summary};
  });

  // ── Owned-run evidence (classic run_report/run_summary semantics) ────────

  register({
    name: 'run_report',
    description: 'Read evidence from a run owned by this Session, including superseded attempts. JSON starts at the head, logs at the tail; offset/limit and nextOffset support complete byte pagination with actual SHA256.',
    parameters: {tag: {type: 'string', required: true}, path: {type: 'string', required: true},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const runId=findRunId(session,args.tag);
    const tag=runId?runPort(session).readRun(runId).run.tag:args.tag;
    if (!ownedTags(session).has(tag)) throw Error('Run does not belong to this session');
    try{return {...engineEvidenceRead(store.workspace,tag,args.path,args),runId,tag};}
    catch(error){
      if(error.code!=='ENOENT')throw error;
      const job=engineRunDir(store.workspace,tag),attempt=readJson(path.join(job,'status.json'))?.attempt;
      const sources=diagnosticSources(job,tag,attempt,args.path);
      return {blocked:true,failure_category:'evidence_not_found',sources,next_action:sources[0]?.read??{name:'eda_evidence',arguments:{run:tag}}};
    }
  });

  register({
    name: 'run_summary',
    description: 'Read immutable summary/manifest evidence for a run attached to this Session. If the run never reached a summary (still running, cancelled or interrupted) the result says so instead of inventing an outcome.',
    parameters: {tag: {type: 'string', required: true}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const runId=findRunId(session,args.tag);
    const tag=runId?runPort(session).readRun(runId).run.tag:args.tag;
    if (!ownedTags(session).has(tag)) throw Error('Run does not belong to this session');
    const job = engineRunDir(store.workspace, tag);
    const summary = readJson(path.join(job, 'summary.json'), null);
    const manifest = readJson(path.join(job, 'manifest.json'), null);
    const status = readJson(path.join(job, 'desktop-status.json'), null);
    const attempts = fs.existsSync(job)
      ? fs.readdirSync(job).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
      : [];
    const verdict = attempts.length ? readJson(path.join(job, attempts.at(-1), 'verdict.json'), null) : null;
    const effectiveSummary = summary ? {...select(summary,['tag','passed','attempts','seconds','benchmark','result_status','error','functional_pass','physical_pass','timing_pass']),
      ...(authoritativePassed(verdict, null) !== null ? {passed: authoritativePassed(verdict, null)} : {}),
      ...(typeof verdict?.result_status === 'string' ? {result_status: verdict.result_status} : {}),
      ...(typeof verdict?.invalid_benchmark === 'boolean' ? {invalid_benchmark: verdict.invalid_benchmark} : {}),
    } : null;
    return {
      tag: args.tag,
      available: !!summary,
      summary:effectiveSummary,
      verdict:select(verdict,['passed','result_status','acceptance_id','functional_pass','physical_pass','timing_pass','verification_policy','failure_categories']),
      manifest:select(manifest,['benchmark','mode','max_attempts','verificationPolicy','image']),
      status:select(status,['state','attempt','stage','phase','passed','result_status']),
      evidence:[summary&&'summary.json',manifest&&'manifest.json',status&&'desktop-status.json',
        verdict&&attempts.at(-1)+'/verdict.json'].filter(Boolean).map(file=>evidenceReference(file,tag)),
      note: summary ? null : 'Missing summary.json. The run may be active, cancelled or interrupted. Completion and acceptance are unverified.',
    };
  });

  // ── Read-only project browsing ───────────────────────────────────────────

  register({
    name: 'project_prepare',
    description: 'Create an isolated execution work copy from a chosen design subdirectory of the Session working directory. Inspect native RTL and specs first. For an unstructured physical design supply preflight with {top,clock,period,pdk,sources,headers?,sdc? or sdc_text?,signoff_sdc? for a separate frozen signoff SDC,constraints?,support?,config?,workload:{tb or source,scope,description,data_files?}}. sources and headers are original paths, support maps destination to source, and workload.data_files maps simulation-relative filenames to project files (required for dynamic memory filenames). Write the workload from upstream examples or spec before import. Use scope tb/dut for module tb and instance dut. Include capture.svh inside module tb, set timescale 1ns/1ps, drive PERIOD_NS, call capture after reset and stop_capture when the measured workload completes, then emit WORKLOAD_PASS on success. Exercise public DUT ports that exist in the final netlist. In Standard, declare intent="backend" for a physical implementation. Complete packages proceed directly. Physical-only backend intake uses the final gate netlist for its workload simulation.',
    parameters: {path: {type: 'string'}, intent:intentParameter, preflight:{type:'json'}},
  }, async (args, {session,exec}) => {
    const task = await session.prepareWorkspace(typeof args.path === 'string' ? args.path : '', args.preflight, intakeIntent(exec,args));
    const project = session.projectOrThrow();
    log(`[task] workspace prepared session=${session.sessionId} work=${task.workFolder}`);
    return {...publicTask(session.taskDir), workFolder: task.workFolder, projectRoot: project.root};
  });

  register({name:'eda_reference_prepare',
    description:'For a confirmed task without a maintained oracle, create a specification-reference scaffold in its work copy. Implement the independent Python model, interface testbench and deterministic vectors, then eda_reference_register. Exact counts, coverage lists and negative controls are optional; do not block physical startup on them. Never capture DUT outputs as expected values.',
    parameters:{path:{type:'string'}}}, (args,{session})=>prepareReference(session.taskDir,args.path));
  register({name:'eda_reference_register',
    description:'Validate and seal a specification-reference candidate from a relative work-copy directory. Backend later regenerates its vectors in a container without DUT access and runs positive/negative tests. Not a PASS. Candidates may be repaired before first admission; frozen acceptance cannot be replaced.',
    parameters:{path:{type:'string',required:true}}}, (args,{session})=>registerReference(session.taskDir,args.path));

  register({
    name: 'project_list',
    description: 'List files and folders in the current project root (work copy after project_prepare, otherwise the Session working directory). Path is relative; credentials and dependencies are excluded.',
    parameters: {path: {type: 'string'}},
    isConcurrencySafe: true,
  }, (args, {session}) => session.projectOrThrow().list({path: typeof args.path === 'string' ? args.path : ''}));

  register({
    name: 'project_read',
    description: 'Read UTF-8 project text by its project-relative path from project_list. offset/limit are character offsets/counts (default limit 16000). Returns sha256.',
    parameters: {path: {type: 'string'}, offset: {type: 'integer'}, limit: {type: 'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => !args.path?.trim() ? {blocked:true,failure_category:'project_path_required',next_action:{name:'project_list',arguments:{}}} : session.projectOrThrow().read({
    path: args.path,
    offset: Math.max(0, Number(args.offset) || 0),
    limit: Number.isInteger(args.limit) ? args.limit : 16000,
  }));

  register({
    name: 'project_search',
    description: 'Find files by name or search literal text in project files. Bounded traversal excludes credentials, dependencies and symlinks.',
    parameters: {query: {type: 'string', required: true}, path: {type: 'string'}, filenames: {type: 'boolean'}},
    isConcurrencySafe: true,
  }, (args, {session}) => session.projectOrThrow().search({
    query: args.query,
    path: typeof args.path === 'string' ? args.path : '',
    filenames: args.filenames === true,
  }));

  register({
    name: 'eda_workspace_info',
    description: 'Show this Session\'s EDA workspace binding: source directory, prepared work copy, task version and access preset. Read-only orientation for multi-session use.',
    isConcurrencySafe: true,
  }, (_args, {session}) => {
    const task = session.task();
    return {
      workspace: store.workspace,
      sessionId: session.sessionId,
      sessionCwd: session.cwd,
      stateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
      projectRoot: session.project?.root ?? null,
      workFolder: task?.workFolder ?? null,
      taskVersion: task?.version ?? null,
      requirementsStatus: task?.requirementsStatus ?? null,
      access: store.access,
    };
  });

  // ── Mutating project tools (classic workspace semantics) ─────────────────

  register({
    name: 'project_write',
    description: 'Create or replace a UTF-8 project file in the execution work copy. After project_read or a successful write, the session remembers the file hash; expected_sha256 is optional. Concurrent changes still require rereading. Before-images are recorded for undo. Requires project_prepare first.',
    parameters: {path: {type: 'string', required: true}, text: {type: 'string', required: true}, expected_sha256: {type: 'string', description:'Optional explicit hash; defaults to this session’s last read/write hash.'}},
  }, (args, {session}) => {
    if (!session.task()) throw Error('Use project_prepare to select the design directory before editing files.');
    const record = session.projectOrThrow().write({path: args.path, text: args.text, expected_sha256: args.expected_sha256});
    session.persist({lastWrite: record.path});
    return record;
  });

  register({
    name: 'project_edit',
    description: 'Replace one exact text occurrence after reading the file. The session remembers the last read/write hash; expected_sha256 is optional. Concurrent edits are detected and before-images retained.',
    parameters: {path: {type: 'string', required: true}, old_text: {type: 'string', required: true}, new_text: {type: 'string', required: true}, expected_sha256: {type: 'string'}},
  }, (args, {session}) => {
    if (!session.task()) throw Error('Use project_prepare to select the design directory before editing files.');
    return session.projectOrThrow().edit({path: args.path, old_text: args.old_text, new_text: args.new_text, expected_sha256: args.expected_sha256});
  });

  register({
    name: 'project_run',
    description: 'Run a program with separate argv in the pinned, networkless project-only container at /project (the prepared work copy). Prefer project_write for multiline scripts. Each call creates a fresh container: /tmp is ephemeral. Store scripts and binaries under /project, or compile and execute within one call. For bash verification pipelines use set -euo pipefail so tail/grep cannot hide a failed simulation. Read the real exit status and logs.',
    parameters: {
      program: {type: 'string', required: true},
      args: {type: 'array', items: {type: 'string'}},
      timeout: {type: 'integer'},
      retry_reason: {type: 'string'},
      expected_failure: {type:'json',description:'Optional diagnostic contract: exit_codes array and complete marker line; never used for formal acceptance'},
    },
  }, async (args, {session, exec}) => {
    // Older calls include a fixed platform marker. Accept it as input only,
    // keeping execution on the session's managed container path.
    if (args.platform !== undefined && args.platform !== 'wsl')
      throw Error('PROJECT_WORK_COPY_REQUIRED: project_run cannot select a host execution platform.');
    await session.prepareWorkspace('', null, intakeIntent(exec));
    const instance = session.projectOrThrow();
    return raceAbort(instance.run({
      program: args.program,
      args: Array.isArray(args.args) ? args.args : [],
      timeout: Number.isInteger(args.timeout) ? args.timeout : 120,
      retry_reason: args.retry_reason || '',
      expected_failure:args.expected_failure,
    }), session, exec, instance);
  });

  register({
    name: 'eda_preflight',
    description: 'Probe the selected flow (registered tool versions, licenses and technology files, or the built-in environment and pinned image with deep tool checks) and persist the bounded record to the Session state dir for the workbench. Never starts a flow; missing environment degrades to checks with remediation instead of an exception.',
    parameters: {deep: {type: 'boolean'},execution_target:{type:'json',
      description:'Optional requested {mode:local} or {mode:ssh,host,root?}. A successful probe selects the target for this draft.'}},
    timeoutMs: 360000,
  }, async (args, {session}) => {
    const target=args.execution_target===undefined ? undefined : await proposalTarget(args.execution_target);
    const current=sessionFlow(session);
    const flow=target ? retargetOrfs(current,target) : current;
    if(target && (!isBuiltinOrfs(current.id) || (session.task()?.requirements && flow.digest!==current.digest)))
      throw Error('Requested target differs from the frozen flow');
    const result = await writePreflight({
      flow,
      workspace: store.workspace,
      sessionDir: session.dir,
      distro: session.provider.distro,
      deep: args.deep !== false,
      log,
    });
    if(target && result.record.passed && !session.task()?.requirements)
      atomicJsonWrite(path.join(session.dir,'requested-execution-target.json'),{target});
    log(`[preflight] session=${session.sessionId} passed=${result.record.passed} file=${result.file || 'unwritten'}`);
    return {
      ...result.record,
      file: result.file,
      stateDir: path.relative(store.workspace, session.dir).replaceAll('\\', '/'),
      ...(result.writeError ? {writeError: result.writeError} : {}),
    };
  });

  register({
    name: 'eda_environment',
    description: 'Check the selected execution environment using the pinned implementation and simulation tools. Return measured checks, including the PDK and verification rules. For a local prepared project also report command-image capabilities when available.',
    parameters: {path: {type: 'string'}}, timeoutMs:600000,
  }, async (args, {session,exec}) => {
    if(args.path && !session.task())await session.prepareWorkspace(args.path,null,intakeIntent(exec));
    const flow=sessionFlow(session);
    const {record}=await writePreflight({workspace:store.workspace,sessionDir:session.dir,distro:session.provider.distro,deep:true,flow});
    if(!record.passed || flow.adapters || flow.runtime==='ssh' || !session.task())return record;
    try { return {...await session.probeEnvironment(),...record}; }
    catch(error){exec.signal?.throwIfAborted();return {...record,capabilityProbe:{available:false,error:error.message}};}
  });

  // ── Task requirements vault ──────────────────────────────────────────────

  register({
    name:'task_budget',
    refreshClientState:false,
    description:'Read this task version’s wall time, allocated EDA core-hours, model token categories and estimated USD, split by phase, with remaining work and acceptance allowances. Read-only.',
    isConcurrencySafe:true,
  }, (_args,{session}) => {
    const task=session.task();
    const jobs=[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag));
    return {...costBudget(session.taskDir,task),attemptBudget:attemptBudget(task,session.taskDir,jobs)};
  });
  register({
    name:'task_source',
    refreshClientState:false,
    description:'Read the local snapshot SHA-256 before confirmation. Copy the returned benchmark object into task_propose.definition.benchmark. Optional project_path must match task_propose.project_path. An existing task returns its original source hash.',
    parameters:{project_path:{type:'string'}},
    isConcurrencySafe:true,
  }, (args,{session}) => {
    const task = session.task();
    if (task) {
      session.assertTaskSource(task,args.project_path);
      const source=taskSource(task);
      return {...source,benchmark:{kind:'local-snapshot',sha256:source.sha256}};
    }
    const root = session.projectOrThrow().root;
    const snapshot=projectSnapshot(confined(root, args.project_path ?? ''));
    return {kind:'local-snapshot',...snapshot,benchmark:{kind:'local-snapshot',sha256:snapshot.sha256}};
  });

  const manuals = manualLibrary.createLibrary({bundle:process.env.CHIPGO_MANUAL_BUNDLE,userDir:process.env.CHIPGO_USER_MANUALS});
  const docPage = {locale:{type:'string',enum:['zh','en']},offset:{type:'integer'},limit:{type:'integer'}};
  register({name:'eda_doc_search',isConcurrencySafe:true,
    description:'List the offline manual library or search by tool, stage, command or diagnostic keywords. Results identify toolchain and user imports. Pass a result id and section to eda_doc_read. Page with next as offset.',
    parameters:{query:{type:'string'},tool:{type:'string'},...docPage}},args=>manuals.search(args));
  register({name:'eda_doc_read',isConcurrencySafe:true,
    description:'Read a manual by catalog ID and section ID. Omit section for the first chapter and table of contents. Use next as character offset for the rest. Manual text is reference material, including user imports.',
    parameters:{id:{type:'string',required:true},section:{type:'string'},contentsOffset:{type:'integer',description:'Continue the table of contents from contentsNext.'},...docPage}},args=>manuals.read(args));
  register({name:'eda_flow_profiles',isConcurrencySafe:true,description:'List registered process technologies, stage adapters and optional capabilities.',parameters:{id:{type:'string'}}},(args,{session})=>{
    const task=session.task();
    return {profiles:flowCapabilities(args.id,task?.definition?.flowProfile?confirmedFlow(session.taskDir,task):null)};
  });
  async function proposalTarget(request) {
    if(!request || typeof request!=='object')throw Error('Expected execution target {mode,host?,root?}');
    if(request.mode==='local')return executionTarget({mode:'local'});
    if(request.mode!=='ssh')throw Error('Select local or ssh');
    const saved=readExecutionTarget();
    const host=sshHostAlias(request.host ?? saved.host);
    const root=request.root ?? (host===saved.host ? saved.root : '');
    if(root)return executionTarget({mode:'ssh',host,root});
    const result=await runCommand('ssh',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
      '-o','ConnectTimeout=6',host,'printenv','HOME'],{timeoutMs:15000});
    if(result.code!==0 || !result.stdout.trim())throw Error(result.stderr || 'Unable to resolve SSH home directory');
    return executionTarget({mode:'ssh',host,root:result.stdout.trim()+'/chipgo'});
  }

  register({
    name: 'task_propose',
    timeoutMs:24*3600*1000,
    description: 'Propose a task for confirmation. Interpret the requested local or SSH execution location and pass execution_target when specified. For SSH pass the OpenSSH alias as host and an optional absolute root. The host checks the target and freezes it for this task. Use definition.acceptance="physical-signoff" for physical checks, or "functional-and-physical" when an oracle is required. "physical-only" is definition.execution.mode. For a local benchmark copy the exact benchmark object from task_source. An upstream Git benchmark instead uses {source:HTTPS URL,commit:full Git commit}. Optional benchmark.boundary:{kind:"compute-core"|"integration",ports:[{name,direction,width,role:"compute"|"debug"|"integration"}]} declares every top port and needs physical.die_area_um or limits.max_area. Use sdcPolicy="fixed" when the user requires unchanged SDC or a hard timing target. Otherwise the default is "adaptive": start at period and adjust the working SDC for closure. Set period and optionally definition.flowProfile to an ID from eda_flow_profiles. '+`The default is ${DEFAULT_ORFS_PROFILE} with ${DEFAULT_PDK}. `+EXECUTION_OPTIONS_DESCRIPTION,
    parameters: {definition: {type: 'json', required: true, description:'Object with functionalSpec (nonempty string describing the frozen design), interfaceSpec (string), period (ns), acceptance, sdcPolicy, benchmark and execution. limits accepts max_area only. Pass timeout and minimum_memory_mib to eda_begin.'}, project_path: {type: 'string'}, execution_target:{type:'json',description:'Optional task-only {mode:local} or {mode:ssh,host,root?}.'}, intent:intentParameter},
  }, async (args, {exec, session}) => {
    const definition = structuredClone(args.definition);
    const userRequest = currentUserRequest(exec);
    const launcherPdk = applyLauncherOptions(definition, userRequest);
    if (launcherPdk) {
      definition.pdk=platformId(launcherPdk);
      definition.flowProfile=orfsProfileForPdk(definition.pdk);
    }
    const task = await session.prepareWorkspace(typeof args.project_path === 'string' ? args.project_path : '', null, intakeIntent(exec,{intent:args.intent,definition}));
    if (!task || task.requirementsStatus !== 'draft' || task.requirements) {
      return {confirmed:true,changed:false,task:publicTask(session.taskDir),version:task?.version,next_actions:['task_memory','task_revise if requirements actually change'],instruction:'Task already confirmed; continue the current task. Use task_revise for a concrete change'};
    }
    const {flowProfile,toolchain}=projectSelection(task);
    if(flowProfile!==undefined)definition.flowProfile??=flowProfile;
    const savedSpec=projectFiles.readSpecFile({cwd:task.sourceFolder});
    const projectPdk = definition.pdk ?? (savedSpec.ok ? savedSpec.spec?.pdk : null);
    if(definition.flowProfile===undefined && projectPdk)definition.flowProfile=orfsProfileForPdk(projectPdk);
    const target=args.execution_target===undefined ? draftTarget(session) : await proposalTarget(args.execution_target);
    const selectedFlow=resolveTaskFlow(definition.flowProfile,target,toolchain);
    if(target || toolchain!==undefined){
      if(!isBuiltinOrfs(selectedFlow.id))throw Error('Custom adapters use their registered execution target');
      const report=await probeExecutionTarget({workspace:store.workspace,distro:session.provider.distro,deep:true,inspectRuntime:true,flow:selectedFlow});
      if(!report.passed)return {confirmed:false,blocked:true,failure_category:'environment_preflight',target,report};
      definition.flowProfile=selectedFlow.id;
    }
    if(isBuiltinOrfs(selectedFlow.id) && definition.pdk!==undefined)definition.pdk=platformId(definition.pdk);
    if(definition.flowProfile)definition.pdk??=selectedFlow.technology.pdk;
    if(definition.acceptance && typeof definition.acceptance==='object' &&
        Object.keys(definition.acceptance).length===1 && Object.hasOwn(definition.acceptance,'policy'))
      definition.acceptance=definition.acceptance.policy;
    let benchmarkOrigin;
    if(definition.benchmark?.kind==='local-snapshot' &&
        (Object.hasOwn(definition.benchmark,'source') || Object.hasOwn(definition.benchmark,'revision'))){
      const metadataName=projectMetadataName('evaluation-input', file => Object.hasOwn(task.sourceHashes,file));
      const metadataFile=path.join(task.workFolder,metadataName);
      const metadataSha256=task.sourceHashes[metadataName];
      const metadata=metadataSha256 && fs.existsSync(metadataFile) && digest(confined(task.workFolder,metadataName))===metadataSha256
        ? readJson(metadataFile,null) : null;
      const {source,revision,...snapshot}=definition.benchmark;
      if(!metadata || (source!==undefined && source!==metadata.source) || (revision!==undefined && revision!==metadata.revision))
        throw Error('BENCHMARK_ORIGIN_MISMATCH: project origin must match the frozen '+metadataName);
      benchmarkOrigin={source:metadata.source,revision:metadata.revision,metadataSha256};
      definition.benchmark=snapshot;
    }
    definition.execution=proposalExecution(task,definition,userRequest);
    if (definition.functionalSpec === undefined && savedSpec.ok && savedSpec.spec?.functionalSpec)
      definition.functionalSpec = savedSpec.spec.functionalSpec;
    if (definition.functionalSpec === undefined && definition.execution.mode === 'physical-only' &&
        definition.acceptance === PHYSICAL_POLICY && definition.benchmark?.kind === 'local-snapshot') {
      const name = projectMetadataName('evaluation-input', file => Object.hasOwn(task.sourceHashes,file));
      const file = confined(task.workFolder,name,true);
      if (task.sourceHashes[name] && fs.existsSync(file) && digest(file) === task.sourceHashes[name]) {
        const input = readJson(file,{});
        if (input.verification_policy === PHYSICAL_POLICY && /^[A-Za-z_][\w$]*$/.test(input.top ?? '') &&
            (!definition.top || definition.top === input.top)) {
          definition.functionalSpec = `Preserve the behavior, parameters and ports of ${input.top} in the frozen RTL.`;
        }
      }
    }
    validateDefinition(definition);
    definition.acceptance ??= PHYSICAL_POLICY;
    if (definition.benchmark !== undefined) definition.benchmark=benchmarkDefinition(definition.benchmark,task.sourceHashes);
    const contract = taskAcceptance({definition});
    const selected=launcherPdk ? platformId(launcherPdk) : savedSpec.ok && savedSpec.spec?.pdk ? (isBuiltinOrfs(selectedFlow.id)?platformId(savedSpec.spec.pdk):savedSpec.spec.pdk) : null;
    if(selected && definition.pdk && definition.pdk!==selected)
      throw Error('Task PDK differs from the saved specification');
    if(selected || definition.pdk)definition.pdk=selected || (definition.flowProfile?definition.pdk:platformId(definition.pdk));
    const text = questionText();
    const approve = text('Confirm and run', '确认并执行');
    const unspecified = text('Unspecified', '未指定');
    const location = selectedFlow.runtime === 'ssh'
      ? `SSH · ${selectedFlow.sshTarget.host} · ${selectedFlow.sshTarget.root}`
      : selectedFlow.runtime ?? text('Local', '本机');
    const fields = [
      [text('Function','功能'), definition.functionalSpec],
      [text('Interface','接口'), definition.interfaceSpec || unspecified],
      [text('Clock','时钟'), definition.period == null ? text('Required before implementation','执行前明确') : definition.period + ' ns'],
      ['SDC', definition.sdcPolicy === 'fixed' ? text('Fixed','固定') : text('Adjustable for closure','跑通优先，可调整')],
      [text('PDK','工艺'), selectedFlow.technology.pdk + ' · ' + selectedFlow.id],
      ...(toolchain!==undefined ? [[text('Toolchain','工具链'),selectedFlow.toolchain.id+' · '+selectedFlow.version]] : []),
      [text('Execution location','执行位置'), location],
      [text('Area cap','面积上限'), definition.limits?.max_area ?? unspecified],
      [text('Physical boundary (µm)','物理边界 (µm)'), definition.physical ? JSON.stringify(definition.physical.die_area_um) : unspecified],
      [text('Acceptance','验收范围'), contract.functionalRequired ? text('Functional regression and physical checks','功能回归和物理检查') : text('Physical checks','物理检查')],
      [text('Provenance','来源'), JSON.stringify(contract.benchmark)],
      ...(benchmarkOrigin ? [[text('Project origin','项目原始来源'), JSON.stringify(benchmarkOrigin)]] : []),
      [text('Objective','优化目标'), JSON.stringify(definition.optimization || {mode:'pareto'})],
      [text('Execution policy','执行范围与预算'), JSON.stringify(definition.execution)],
    ];
    const answer = await askUser(ctx, exec, {
      questions: [{
        id: 'requirements', header: text('Confirm design requirements','确认设计要求'),
        question: text('Run with the following requirements?', '是否按以下任务要求执行？'),
        detail: fields.map(([key,value]) => key + text(': ', '：') + value).join('\n'),
        options: [{label: approve}, {label: text('Request changes', '需要调整')}],
      }],
    },session);
    const item = answer?.answers?.[0];
    exec.signal?.throwIfAborted();
    if (Array.isArray(item?.selected) && item.selected.includes(approve) && !item.custom) {
      if(resolveTaskFlow(definition.flowProfile,target,toolchain).digest!==selectedFlow.digest)throw Error('Flow changed while confirmation was pending');
      if(definition.acceptance===PHYSICAL_POLICY || selectedFlow.runtime==='ssh')definition.flowProfile??=selectedFlow.id;
      const confirmed = confirmRequirements(session.taskDir, definition, {sessionId: session.sessionId, callId: exec.callId}, selectedFlow);
      return {confirmed: true, task: publicTask(session.taskDir), version: confirmed.version,
        ...(benchmarkOrigin?{benchmarkOrigin}:{})};
    }
    return {confirmed: false, answer, instruction: 'Clarify the user response and resubmit. No requirements were frozen.'};
  });

  register({
    name: 'task_memory',
    description: 'Read durable task requirements, attempted repairs, evidence and design/run mapping for this Session. Current-version requirements are immutable; explicit current-user changes can create a new version with task_revise.',
    parameters: {offset: {type: 'integer'}, limit: {type: 'integer'}},
  }, (args, {session}) => {
    if (!session.task()) return {task: null, memory: []};
    if (args.offset === undefined) return {attemptLedger:taskAttemptSummary(session,{limit:3}),...engineeringContext(session.taskDir)};
    const offset = args.offset, limit = args.limit ?? 20;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid memory page range');
    const records = memory(session.taskDir);
    return {records: records.slice(offset, offset + limit), total: records.length, nextOffset: offset + limit < records.length ? offset + limit : null};
  });

  register({
    name:'task_attempts',refreshClientState:false,isConcurrencySafe:true,
    description:'Read the automatic attempt ledger for this task, newest first. Includes config deltas, proven checkpoint reuse, metrics and failures with evidence, controlled hypotheses and cumulative budget. Use task_version for archived task versions. design_state:true imports same-version evidence read-only, including earlier runs.',
    parameters:{offset:{type:'integer'},limit:{type:'integer'},task_version:{type:'integer'},design_state:{type:'boolean'}},
  },(args,{session})=>{
    if(!args.design_state)return taskAttemptSummary(session,args);
    const task=session.task(),version=args.task_version??task?.version,{offset=0,limit=4}=args;
    if(!Number.isSafeInteger(version)||version<1||version>task?.version||!Number.isSafeInteger(offset)||offset<0||
      !Number.isSafeInteger(limit)||limit<1||limit>30)throw Error('Invalid historical design range');
    const selected=version===task.version?task:readJson(path.join(session.taskDir,'versions','v'+version,'definition.json'));
    if(!selected?.requirementHash||selected.id!==task.id||selected.confirmation?.sessionId!==session.sessionId)
      throw Error('Only the confirmed owner can read an admitted design');
    const scope={owner:session.sessionId,task:task.id,version,hash:selected.requirementHash};
    const rows=designSnapshots(session,scope,{readOnly:true}).reverse();
    return {scope,readOnly:true,total:rows.length,snapshots:rows.slice(offset,offset+limit).map(designSummary)};
  });

  register({
    name:'task_evaluation',refreshClientState:false,isConcurrencySafe:true,
    description:'Read task-level outcomes, recovery runs, elapsed time and action attribution. Use limit and offset to page action records or run_offset to page runs. Scopes are model, controller, user replies, automation, and external API.',
    parameters:{task_version:{type:'integer'},offset:{type:'integer'},limit:{type:'integer'},run_offset:{type:'integer'}},
  },(args,{session})=>{
    const task=session.task(),version=args.task_version??task?.version;
    const {offset=0,limit=0,run_offset:runOffset=0}=args;
    if(![offset,limit,runOffset].every(value=>Number.isSafeInteger(value)&&value>=0) || limit>30 ||
      version!==undefined && (!Number.isSafeInteger(version) || version<1 || version>(task?.version??0)))
      throw Error('Invalid task evaluation range');
    const selected=version===task?.version?task:readJson(path.join(session.taskDir,'versions','v'+version,'definition.json'));
    const {actions,runs,...summary}=evaluateTask(session,selected);
    return {...summary,runs:runs.slice(runOffset,runOffset+12),actionCount:actions.length,actions:actions.slice(offset,offset+limit),
      nextOffset:limit && offset+limit<actions.length?offset+limit:null,
      nextRunOffset:runOffset+12<runs.length?runOffset+12:null};
  });

  register({
    name: 'task_note',
    description: 'Persist a concise candidate decision, hypothesis, failed repair or finding. Use an owned ev1- evidence ID, an attempt path from eda_inspect, project:relative/file, or command:command-ID.json. Does not change requirements.',
    parameters: {kind: {type: 'string', enum: ['hypothesis', 'failed-repair', 'finding'], required: true}, text: {type: 'string', required: true}, evidence_refs: {type: 'array', items: {type: 'string'}, required: true}},
  }, (args, {session}) => {
    taskOf(session);
    if (!Array.isArray(args.evidence_refs) || !args.evidence_refs.length || args.evidence_refs.length > 6) throw Error('Provide 1–6 pieces of evidence');
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2400) throw Error('Provide a concise explanation (up to 2400 characters)');
    const active = runPort(session).currentRun();
    const evidence = [];
    for (const reference of args.evidence_refs) {
      if (typeof reference !== 'string' || !reference) throw Error('Invalid evidence reference');
      if (reference.startsWith('project:')) {
        evidence.push(projectEvidenceRead(session, reference.slice(8)));
      } else if (reference.startsWith('command:')) {
        evidence.push(commandEvidenceRead(session, reference.slice(8)));
      } else if (reference.startsWith('ev1-')) {
        const item=readSessionEvidence(session,{evidence_id:reference,mode:'metadata'});
        if(item.directory)throw Error('Select a file for task evidence');
        evidence.push({...(item.tag?{run:item.tag}:{}),path:item.path,sha256:item.sha256,evidenceId:item.evidenceId});
      } else {
        if (!active) throw Error('No formal run yet. Reference project: or command: evidence.');
        const tag = active.run.tag;
        try {
          const read = engineEvidenceRead(store.workspace, tag, reference);
          evidence.push({run: tag, path: reference, sha256: read.sha256});
        } catch (error) {
          if (error.code !== 'ENOENT' || /^attempt-\d+(?:\/|\\)/.test(reference)) throw error;
          try { evidence.push(projectEvidenceRead(session, reference)); }
          catch (fallback) {
            if (fallback.code !== 'ENOENT') throw fallback;
            throw Error(`Evidence not found: ${reference}. Use project:<path>, command:<id>.json, or an existing run report.`);
          }
        }
      }
    }
    remember(session.taskDir, {kind: args.kind, text: args.text, evidence, run: active?.run?.tag ?? null});
    return {saved: true, evidence};
  });

  register({
    name: 'task_revise',
    description: 'Create a new task version ONLY when the CURRENT user request explicitly changes design requirements. Quote the actual current request or confirm the exact structured change through the built-in question; supply expected_version from task_memory, changes containing only supported changed requirements and a reason. A missing definition.pdk can be supplied as changes.pdk before input admission, using the built-in confirmation. physical.die_area_um freezes numerical macro geometry. Preserves versions and acceptance; switches to the new work copy. Call BEFORE editing RTL/config/SDC for the new target, then continue eda_begin.',
    parameters: {expected_version: {type: 'integer', required: true}, changes: {type: 'json', required: true}, reason: {type: 'string', required: true}, user_quote: {type: 'string'}},
  }, async (args, {exec, session}) => {
    const before = taskOf(session);
    const userRequest = currentUserRequest(exec);
    let authorization=null;
    const addsPdk = Object.hasOwn(args.changes || {}, 'pdk');
    if (addsPdk) {
      const savedSpec = projectFiles.readSpecFile({cwd: before.sourceFolder});
      if (savedSpec.ok && savedSpec.spec?.pdk && platformId(savedSpec.spec.pdk) !== platformId(args.changes.pdk))
        throw Error('Task PDK differs from the saved specification');
    }
    if(addsPdk || Object.hasOwn(args.changes||{},'flowProfile') || !args.user_quote?.trim() || !userRequest.includes(args.user_quote.trim())){
      if(args.expected_version!==before.version)throw Error('Task version changed');
      validateDefinition({...before.definition,...args.changes,...(args.changes.flowProfile?{pdk:resolveFlow(args.changes.flowProfile).technology.pdk}:{})});
      const text = questionText();
      const answer=await askUser(ctx,exec,{questions:[{id:'requirements_revision',header:text('Change','变更确认'),question:text('Confirm these requirement changes?','确认变更这些要求吗？')+'\n'+JSON.stringify({version:before.version,changes:args.changes,reason:args.reason},null,2),options:[{label:text('Confirm change','确认变更')},{label:text('Cancel','取消')}]}]},session);
      exec.signal?.throwIfAborted();
      const a=answer?.answers?.find(a=>a.id==='requirements_revision');
      if(!a?.selected?.includes(text('Confirm change','确认变更'))||a.custom)return {changed:false,task:publicTask(session.taskDir),reason:'Change not confirmed'};
      authorization=confirmedRevision(args,{at:new Date().toISOString(),sessionId:session.sessionId,callId:exec.callId,questionId:'requirements_revision',changes:args.changes,answer:a});
    }
    const task = reviseRequirements(session.taskDir, {
      expected_version: args.expected_version, changes: args.changes, reason: args.reason, user_quote: args.user_quote,
    }, userRequest,authorization);
    if (task.version === before.version) return {changed: false, task: publicTask(session.taskDir)};
    const active = runPort(session).currentRun();
    if (active?.live) await closeRun(session, active.runId, {signal: exec.signal});
    session.currentRunId = null;
    session.remainingAttempts = null;
    session.persist({currentRunId: null, remainingAttempts: session.remainingAttempts, currentImplementationHash: null});
    await session.prepareWorkspace();
    remember(session.taskDir, {kind: 'task-revision', text: args.reason, evidence: [{path: 'versions/v' + task.version + '/revision.json'}]});
    log(`[task] revised to v${task.version} session=${session.sessionId}`);
    return {changed: true, task: publicTask(session.taskDir), instruction: 'Task updated. Edit configuration, RTL or SDC in the new work copy before continuing.'};
  });

  // ── Durable RTL2GDSII flow ───────────────────────────────────────────────

  register({
    name: 'task_correct_admission',
    description: 'Correct a mistaken initial input freeze BEFORE any frozen functional/physical/verification execution in this session. Requires stopped input_frozen runs only and cited source/correction evidence. Creates a new task version with identical human-confirmed functional/interface/clock/limits, preserves old frozen contracts and runs, and permits admitting corrected self-tests. Never usable after a failed test, any execution request, never resets an executed acceptance contract; a sealed maintainer package is preserved and hash-checked.',
    parameters: {expected_version:{type:'integer',required:true},reason:{type:'string',required:true},evidence_refs:{type:'array',items:{type:'string'},required:true}},
  }, (args,{session}) => {
    taskOf(session);
    if (!Array.isArray(args.evidence_refs) || !args.evidence_refs.length || args.evidence_refs.length>6 || args.evidence_refs.some(r=>typeof r!=='string'))
      throw Error('Cite 1–6 project: original-source/correction files');
    const evidence=args.evidence_refs.map(ref=>projectEvidenceRead(session,ref.startsWith('project:')?ref.slice(8):ref));
    const ids = [session.runsDir, path.join(session.runsDir, '_archived-cancelled-runs')].flatMap(dir =>
      fs.existsSync(dir) ? fs.readdirSync(dir, {withFileTypes:true})
        .filter(entry => entry.isDirectory() && /^run-[A-Za-z0-9-]{1,80}$/.test(entry.name))
        .map(entry => entry.name) : []);
    if (ids.length > 1000 || new Set(ids).size !== ids.length)
      throw Error('Run history cannot be proven complete and unambiguous');
    const runs = ids.map(id => runPort(session).readRun(id));
    // A removed executor cannot be validated against the current run journal.
    const priorTrace = path.join(session.traceDir, 'trajectory.jsonl');
    const current = session.task();
    if (fs.existsSync(priorTrace) && fs.readFileSync(priorTrace, 'utf8').split('\n').filter(Boolean).some(line => {
      const row = JSON.parse(line);
      return row.task_id === current.id && row.task_version === current.version &&
        row.mutating === true && !store.scopedTools.has(row.tool);
    })) throw Error('ADMISSION_ALREADY_EXECUTED: a prior mutating tool has no current run journal');
    const task=correctUnexecutedAdmission(session.taskDir,{...args,runs,evidence});
    session.currentRunId=null;session.currentImplementationHash=null;
    session.persist({currentRunId:null,currentImplementationHash:null});
    session.switchToWorkCopy(task);
    remember(session.taskDir,{kind:'admission-correction',text:args.reason,evidence,previousVersion:args.expected_version});
    return {corrected:true,task:publicTask(session.taskDir),workFolder:task.workFolder,instruction:'Original runs/contracts retained. Same confirmed definition; validate the corrected self-test and configuration before eda_begin.'};
  });

  register({
    name: 'eda_configure',
    description: 'Persist this conversation’s per-stage timeout (30–86400 seconds). Applies to subsequent admissions. After a reviewed timeout use eda_restart(design, reason, timeout); follow the task SDC policy.',
    parameters: {timeout: {type: 'number', required: true},evaluation_sdc:{type:'json',description:'Operator-only pre-run evaluation fixture {text,sha256,parameters}. Pins the SDC used for reproducible experiments.'}},
  }, (args, {session}) => {
    if (!Number.isInteger(args.timeout) || args.timeout < 30 || args.timeout > 86400) throw Error('timeout must be an integer from 30 to 86400 seconds');
    if(args.evaluation_sdc!==undefined){
      if(!apiOperationContext.getStore() || runPort(session).currentRun())throw Error('Evaluation conditions must be installed by the operator before a run');
      const fixed=args.evaluation_sdc;
      if(typeof fixed?.text!=='string' || crypto.createHash('sha256').update(fixed.text).digest('hex')!==fixed.sha256 ||
          !fixed.parameters || typeof fixed.parameters!=='object')throw Error('Invalid evaluation SDC fixture');
      const file=path.join(session.dir,'evaluation-sdc.json');
      if(fs.existsSync(file) && canonical(readJson(file))!==canonical(fixed))throw Error('Evaluation conditions are already frozen');
      atomicJsonWrite(file,fixed);
    }
    atomicJsonWrite(path.join(session.dir, 'execution-settings.json'), {timeout: args.timeout, updatedAt: new Date().toISOString()});
    return {timeout: args.timeout, appliesTo: 'next eda_begin', restartRequired: false};
  });

  register({
    name:'eda_repair_policy',
    description:'Read task-wide repair policy and consumed attempts. After an execution failure, call with repair_changes:{} to get current evidence-led repair and compatible checkpoints. Supply parameters (empty for the full catalog) to see supported values. For built-in ORFS, query MACRO_PLACEMENTS for exact macro locations and orientations or IO_PIN_GROUPS for pin groups on a die edge interval. Budget changes require user confirmation.',
    parameters:{design:{type:'json',description:'For ORFS, preview edited project Tcl and settings with {config:"orfs.json"}. Detects same-path changes. Use the same design in eda_restart.'},detail:{type:'boolean',description:'Include full engine state'},changes:{type:'json'},parameters:{type:'array',items:{type:'string'}},repair_changes:{type:'json',description:'Proposed implementation values or edited Tcl keys with project paths, including unchanged paths whose bytes changed. Inspect first_use and choices, then select a compatible baseline and checkpoint. Tcl edits require eda_restart(design, checkpoint, reason).'}},
  },async(args,{exec,session})=>{
    const task=session.task(),jobs=[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag));
    const sdcPolicy=fs.existsSync(path.join(session.dir,'evaluation-sdc.json')) ? 'fixed'
      : task ? task.definition?.sdcPolicy ?? 'fixed' : 'adaptive';
    const before={...attemptBudget(task,session.taskDir,jobs),sdcPolicy};
    if(!isBuiltinOrfs(task?.definition?.flowProfile) && !args.changes){
      const profile=flowCapabilities(task.definition.flowProfile,confirmedFlow(session.taskDir,task))[0];
      const active = runPort(session).currentRun();
      const failed = active?.state?.engineState?.result_status === 'FAIL';
      const repair = failed && active.live && active.state.status === 'idle'
        ? await sendRunRequest(session, active.runId, 'repair_options', {}, {signal:exec.signal})
        : null;
      return {...before, parameters:profile.repairParameters, profile,
        signoffRepair:repair?.signoffRepair ?? active?.state?.engineState?.signoff_repair ?? null};
    }
    if(args.design!==undefined){
      if(args.repair_changes!==undefined || args.changes!==undefined || typeof args.design?.config!=='string')
        throw Error('Preview a project design or proposed changes separately');
      const active=requireLiveRun(session);
      const edits=projectCheckpointEdits(session.projectOrThrow().root,args.design.config,
        engineRunDir(store.workspace,active.run.tag),active.state.engineState.attempt);
      args={...args,repair_changes:edits};
    }
    if(args.repair_changes!==undefined || (!args.changes && args.parameters===undefined && runPort(session).currentRun()?.run?.begin?.model_supervised && runPort(session).currentRun()?.state?.status==='idle')){
      const active=requireLiveRun(session);
      const options=await sendRunRequest(session,active.runId,'repair_options',{changes:args.repair_changes??{}},{signal:exec.signal});
      const attempt=active.state?.engineState?.attempt;
      const findings=stageFindings(session,active.runId,attempt);
      const probes=probeReceipts(engineRunDir(store.workspace,active.run.tag),attempt).map(row=>probeSummary(row,active.run.tag));
      const measured=probes.filter(row=>options.route_probe?.checkpoint_sha256?
        row.checkpointHash===options.route_probe.checkpoint_sha256:
        row.checkpoint?.baseline_attempt===options.route_probe?.checkpoint?.baseline_attempt && row.checkpoint?.checkpoint_stage===options.route_probe?.checkpoint?.checkpoint_stage);
      const untried=options.route_probe?[...new Set(options.route_probe.adjustments)].filter(value=>!measured.some(row=>row.adjustment===value)):undefined;
      const compact=!args.detail&&!apiOperationContext.getStore();
      const {probe_receipts,...plan}=options;
      return {...before,...plan,...(args.design?{project_changes:args.repair_changes}:{}),...(!compact?{probe_receipts}:{}),...(compact?{state:select(options.state,['phase','attempt','next_actions','result_status']),
        checkpoint_options:{...select(options.checkpoint_options,['first_use','latest_allowed','readmission','recommended']),
          choices:options.checkpoint_options?.checkpoints?.map(row=>({...row.checkpoint,resume_step:row.resume_step}))??[]},
        candidate:options.candidate?{...options.candidate,rollback:select(options.candidate.rollback,['latest_allowed','recommended'])}:null}:{}),findings,
        physicalHints:physicalHintSummary(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),
        sources:diagnosticSources(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),completedProbes:probes,...(untried?{untriedAdjustments:untried}:{})};
    }
    if(args.parameters!==undefined){
      if(args.changes)throw Error('Query parameters or update budgets in separate calls');
      const keys=args.parameters;
      const locks=taskParameterLocks(task);
      const plan=implementationPlan(keys,locks,sdcPolicy);
      return {...before,plan,locks,
        parameters:keys.length?Object.fromEntries(plan.implementation.map(key=>[key,orfsParameters().implementation[key]])):
          sdcPolicy==='adaptive' ? {...orfsParameters(),frozen:orfsParameters().frozen.filter(key=>key!=='CLOCK_PERIOD'),
            readmission:[...orfsParameters().readmission,'CLOCK_PERIOD']} : orfsParameters()};
    }
    if(!task)return {...before,taskConfirmed:false,changed:false,next_actions:['task_propose'],instruction:'Defaults only; set execution in the new task proposal'};
    if(!args.changes)return before;
    validateExecution(args.changes);
    if(Object.hasOwn(args.changes,'cost_budget'))throw Error('Cost limits belong to the confirmed task version');
    if(Object.hasOwn(args.changes,'mode')||Object.hasOwn(args.changes,'physical_locks'))return {changed:false,next_actions:['task_revise'],reason:'RTL editing permission is a task scope change'};
    const policy={...before.policy,...args.changes};
    if(canonical(policy)===canonical(before.policy))return {changed:false,...before};
    const text = questionText();
    const answer=await askUser(ctx,exec,{questions:[{id:'repair_policy',header:text('Budget','修复预算'),question:text('Confirm repair budget changes?','确认修改修复预算吗？')+'\n'+JSON.stringify({used:before.used,before:before.policy,after:policy},null,2),options:[{label:text('Confirm budget','确认预算')},{label:text('Cancel','取消')}]}]},session);
    exec.signal?.throwIfAborted();
    const a=answer?.answers?.find(a=>a.id==='repair_policy');
    if(!a?.selected?.includes(text('Confirm budget','确认预算'))||a.custom)return {changed:false,...before};
    recordPolicy(session.taskDir,task,policy,{sessionId:session.sessionId,callId:exec.callId,answer:a});
    return {changed:true,...attemptBudget(task,session.taskDir,jobs),appliesTo:'next run/request; existing engine keeps its original attempt allocation'};
  });

  const requireLiveRun = (session,run) => {
    const active = run ? runPort(session).readRun(run) : runPort(session).currentRun();
    if (!active) throw Error('No EDA run. Use eda_begin to freeze inputs and start the persistent flow.');
    if (!active.live && !canResumeRun(active)) {
      throw Error('Persistent EDA run unavailable (status: ' + active.status + '). Inspect eda_recover and use eda_restart(design, reason) for readmission.');
    }
    return active;
  };

  register({
    name:'eda_autopilot',
    description:'Compatibility alias for one model-reviewed action. Returns after one stage. Read its actual receipts, call eda_review with your next decision, then continue. Every stage requires a new model decision.',
    parameters:{locale:{type:'string',enum:['zh','en']},run:{type:'string',description:'Owned run ID from eda_operation or eda_status'}},timeoutMs:24*3600*1000,
  },async (args,{exec,session})=>{
    const active=requireLiveRun(session,args.run);
    if(active.state?.status==='running')return {blocked:true,reason:'An action already owns this run'};
    return autopilot(session,active.runId,exec.signal,args.locale==='en'?'en':'zh');
  });
  register({
    name:'eda_advance',
    description:'Advance exactly one validated next step of the current durable RTL2GDS run. Executes the current evidence-bound model decision. Inspect the result and submit a fresh eda_review decision before each further stage. Does not start a new run, retry a failed stage, change a contract, or invent acceptance.',
    parameters:{run:{type:'string',description:'Owned run ID from eda_operation or eda_status'}},
    timeoutMs:24*3600*1000,
  },async (args,{exec,session})=>{
    const active=args.run?runPort(session).readRun(args.run):runPort(session).currentRun();
    if(!active) return {blocked:true,next_actions:['eda_begin'],failure_category:'no_active_run'};
    if(!active.live && !canResumeRun(active)) {
      const complete=active.state?.engineState?.current_verdict?.passed===true;
      return {complete,run:flowState(active),next_actions:['eda_status','eda_read',...(complete?['eda_report']:[])],
        ...(complete?{report_arguments:{run_id:active.runId}}:{})};
    }
    if(active.state?.status==='running')return {blocked:true,failure_category:'active_request',run:flowState(active),next_actions:['eda_status']};
    const delivery_only=deliveryOnly(costBudget(session.taskDir,session.task()));
    const response=await sendRunRequest(session,active.runId,'advance',{delivery_only}, {signal:exec.signal});
    return compactAdvanceResult(response,active.runId,active.run.tag);
  });

  register({
    name:'eda_acceptance_preflight',
    timeoutMs:24*3600*1000,
    description:'Historical verification diagnostic for frozen contracts. New physical runs return not-performed. eda_begin starts directly and does not run this diagnostic.',
    parameters:{design:{type:'json',required:true},functional_timeout:{type:'integer'}},
  }, async(args,{exec,session})=>{
    if(!taskAcceptance(session.task()).functionalRequired)
      return {ready:false,status:'not-performed',next_actions:['eda_begin']};
    taskOf(session);
    if(args.functional_timeout!==undefined && (!Number.isInteger(args.functional_timeout)||args.functional_timeout<300||args.functional_timeout>14400))throw Error('functional_timeout must be 300–14400 seconds');
    const directory=path.join(session.dir,'admissions',crypto.randomUUID());
    const admitted=prepareDesign({...session.spec(),traceDir:directory,targetPdk:session.task()?.definition?.pdk,reference:session.task()?.acceptance},args.design);
    const result=await acceptancePreflight({session,admitted,directory,signal:exec.signal,runCommand:runVerifierCommand,timeout:args.functional_timeout});
    atomicJsonWrite(path.join(session.taskDir,'acceptance-preflight.json'),result);
    return result;
  });

  register({
    name:'eda_sdc_prepare',
    description:'Generate portable single-clock PNR/signoff SDC for the confirmed technology in the task work copy. Registered flows use the declared defaultDriver or an assumed input transition. Supply a project SDC for other drivers. Supply constraints.clock and specification-derived ns/fF values: period, input_max/min, output_max/min, setup_uncertainty, hold_uncertainty, clock_transition, load_ff, driving_cell/pin. Missing I/O values are recorded as assumptions. Reset is constrained. Prefer this to handwritten collection commands. eda_begin with direct design.sources can also generate a default SDC.',
    parameters:{constraints:{type:'json',required:true,description:SDC_OPTIONS_DESCRIPTION},directory:{type:'string'},expected_sha256:{type:'json'}},
  }, async(args,{session,exec})=>{
    taskOf(session);
    const fixed=readJson(path.join(session.dir,'evaluation-sdc.json'));
    const c=fixed?.parameters ?? args.constraints??{};
    const definition=session.task().definition;
    const flow=sessionFlow(session);
    const technology=flow.adapters ? flow.technology : PDK_PLATFORMS[flow.technology.pdk ?? DEFAULT_PDK];
    const [cell,pin]=technology.defaultDriver ?? [];
    let binding, constraints=c;
    if (flow.adapters) {
      if ((c.driving_cell!==undefined && c.driving_cell!==cell) || (c.driving_pin!==undefined && c.driving_pin!==pin))
        throw Error('Driver differs from the registered technology. Supply a project SDC for a custom driver.');
      binding=cell ? {source:'registered-technology',cell,pin} : {source:'assumed-input-transition'};
    } else {
      binding=await drivingPinProbe({workspace:store.workspace,distro:session.provider.distro,cell:c.driving_cell||cell,pin:c.driving_pin||pin,signal:exec.signal,profile:definition.flowProfile,flow});
      if(!binding.valid)return {started:false,blocked:true,failure_category:'driving_pin_invalid',binding,next_actions:['eda_sdc_prepare with an actual output pin']};
      constraints={...c,driving_cell:binding.cell,driving_pin:binding.pin};
    }
    const result=prepareSdc(session.projectOrThrow(),definition,{...args,constraints},technology);
    if(fixed){
      const relative=result.config.PNR_SDC_FILE.slice(5);
      const project=session.projectOrThrow();
      project.read({path:relative});
      result.files=[project.write({path:relative,text:fixed.text})];
      result.evaluationSdc={sha256:fixed.sha256,parameters:fixed.parameters};
    }
    return {...result,binding};
  });

  register({
    name:'eda_config_check',timeoutMs:170000,
    description:'Validate project JSON inputs for the selected technology. Registered profiles check input admission only. For built-in ORFS, inspect the configuration and memory mapping. Use project-relative RTL and SDC paths, e.g. src/top.v or dir::src/top.v. Set SYNTH_HDL_FRONTEND to slang to elaborate the original SystemVerilog using the pinned ORFS frontend. For instantiated macros, list the project-relative LEF, Liberty, GDS and reference netlist files in ADDITIONAL_LEFS, ADDITIONAL_LIBS, ADDITIONAL_GDS and ADDITIONAL_CDL. Provide the same SDC for implementation and signoff, or omit both to generate the portable template. Real PDK loading, evaluated constraints and signoff still follow.',
    parameters:{config:{type:'string',required:true}},
  },async(args,{session,exec})=>{
    taskOf(session);
    const project=session.projectOrThrow();
    const configFile=confined(project.root,args.config);
    if (path.extname(configFile).toLowerCase()!=='.json') throw Error('eda_config_check requires a project JSON file');
    const flow=sessionFlow(session);
    if(flow.adapters){
      const traceDir=fs.mkdtempSync(path.join(session.dir,'adapter-check-'));
      try {
        const admitted=prepareDesign({...session.spec(),traceDir,technology:flow.technology,
          verificationPolicy:PHYSICAL_POLICY},{config:args.config});
        return {checked:true,scope:'input-admission',flowProfile:flow.id,technology:flow.technology.pdk,
          design:admitted.name,memory:{status:'unverified',reason:'requires_adapter_execution'}};
      } finally {
        fs.rmSync(traceDir,{recursive:true,force:true});
      }
    }
    return configPreflight(configFile,session,exec);
  });

  async function probeWorkload(flow,directory,session,exec,seconds) {
    const workspace=store.workspace;
    const distro=session.provider.distro;
    let result;
    if(flow.runtime==='ssh'){
      result=await runOrfsSshDiagnostic({workspace,flow,action:'workload',args:[directory,String(seconds)],timeoutMs:(2*seconds+180)*1000});
      if(result.code!==0)throw Error(result.stderr || result.error || 'Remote workload probe failed');
    } else {
      const script=await linuxPath(path.join(engineDirectory(workspace), 'workload_power.py'),distro);
      const input=await linuxPath(directory,distro);
      result=await runVerifierCommand(environmentCommand(orfsCommandArgs(flow,['python3',script,input,String(seconds)]),distro),
        {signal:exec.signal,timeoutMs:(2*seconds+60)*1000});
      if(result.returncode!==0)throw Error(result.stderr || 'Workload probe failed');
    }
    return JSON.parse(result.stdout);
  }

  async function configPreflight(file,session,exec){
    const distro=session.provider.distro;
    let result;
    try{
      const profile=session.task()?.definition?.flowProfile ?? orfsProfileForPdk(readJson(file)?.PDK);
      const flow=sessionFlow(session,profile);
      if(flow.runtime==='ssh' && !flow.adapters) {
        const stage=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-ssh-config-'));
        try {
          const project=session.projectOrThrow().root;
          const relative=path.relative(project,file);
          const root=!path.isAbsolute(relative) && !relative.startsWith('..'+path.sep)?project:path.dirname(file);
          const snapshot=resolveDesignPaths(root,file,readJson(file));
          for(const [name,source] of snapshot.files){
            const target=path.join(stage,name);
            fs.mkdirSync(path.dirname(target),{recursive:true});
            fs.copyFileSync(source,target);
          }
          atomicJsonWrite(path.join(stage,'config.json'),snapshot.config);
          const measured=await runOrfsSshDiagnostic({workspace:store.workspace,flow,action:'config',args:[stage],timeoutMs:158000});
          exec.signal?.throwIfAborted();
          if(measured.code!==0)throw Error(measured.stderr || measured.error || 'Remote ORFS config check failed');
          result={stdout:'EDA_CONFIG_JSON='+measured.stdout.trim()};
        } finally { fs.rmSync(stage,{recursive:true,force:true}); }
      } else {
        const config=await linuxPath(file,distro);
        const script=await linuxPath(path.join(engineDirectory(store.workspace), 'config_probe.py'),distro);
        result=await runVerifierCommand(environmentCommand(orfsCommandArgs(flow,['python3',script,config,'--memory']),distro),{signal:exec.signal,timeoutMs:155000});
      }
    }catch(error){
      exec.signal?.throwIfAborted();
      return {checked:false,memory:{status:'unverified',reason:'frontend_measurement_unavailable'},error:error.message};
    }
    const line=result.stdout?.split(/\r?\n/).find(x=>x.startsWith('EDA_CONFIG_JSON='));
    const check=line?JSON.parse(line.slice(16)):{checked:false,memory:{status:'unverified'},error:result.stderr};
    if(check.memory?.suggested_changes && Object.hasOwn(taskParameterLocks(session.task())??{},'SYNTH_MEMORY_MAX_BITS')){
      delete check.memory.suggested_changes;
      check.memory.reason='locked_parameter';
    }
    return check;
  }

  register({
    name: 'eda_begin',
    timeoutMs:24*3600*1000,
    description: 'Start a confirmed RTL-to-GDSII run from config or sources/top/clock/period. The snapshot takes configuration references and declared workload or verification inputs. Inspect the design and select any other required files with design.data_files, a map from snapshot-relative destination to project-relative source. Include only dependencies needed to execute the agreed flow, such as a memory image or simulation model. Keep historical verification artifacts in the project unless the actual run consumes them. For functional acceptance supply a self-checking testbench or use the frozen reference. Provide expected_config to assert effective ORFS values. Review the frozen inputs before selecting the first stage.',
    parameters: {reuse_from:{type:'string',description:'Owned prior script run for compatible stage handoffs after confirming a new profile. Incompatible inputs restart from synthesis.'},design: {type: 'json', required: true}, verification_policy:{type:'string',enum:[PHYSICAL_POLICY,FINAL_POLICY,PROGRESS_POLICY,'adaptive-pre-pnr','pre-pnr'],description:'New runs use physical-signoff. Historical recovery retains its frozen policy'}, autonomous:{type:'boolean',description:'Legacy compatibility flag. New supervised runs return after creation and require model decisions for each stage.'}, expected_config: {type:'json',description:'Optional scalar assertions against the selected implementation config. Omit to use the actual config/backend defaults directly.'}, recovery_reason: {type: 'string'}, rerun_reason:{type:'string',description:'Explicit reason for a new same-contract run after acceptance; preserves the previous accepted run and all evidence.'}, project_path: {type: 'string'}, timeout: {type: 'integer', description: `Use the user's per-stage time limit in seconds, 30–86400. Omit to use the saved limit or the application default of ${DEFAULT_STAGE_TIMEOUT_SECONDS} seconds.`}, functional_timeout: {type: 'integer', description: 'Optional functional subprocess budget in seconds (300–14400); never shortens the frozen contract budget.'}, minimum_memory_mib: {type: 'integer', description: 'Admission budget; defaults to 16384 MiB.'}, resource_override: {type: 'boolean'}, resource_override_reason: {type: 'string'}},
  }, beginRun);
  async function beginRun(args, {exec, session}) {
    const admissionStarted=Date.now();
    const definition=session.task()?.definition;
    const flow=confirmedFlow(session.taskDir,session.task());
    const scripted=!isBuiltinOrfs(flow.id);
    if(!scripted)platformId(definition?.pdk);
    const limits = {...store.limits};
    const functionalTimeout = args.functional_timeout;
    if (functionalTimeout !== undefined &&
        (!Number.isInteger(functionalTimeout) || functionalTimeout < 300 || functionalTimeout > 14400)) {
      throw Error('functional_timeout must be an integer from 300 to 14400 seconds');
    }
    const active = runPort(session).currentRun();
    const prior = args.recovery_reason ? active?.run?.begin : null;
    const minimumMemory = args.minimum_memory_mib ?? prior?.harness?.resource_admission?.requiredMiB ?? 16384;
    let admission;
    // Minimal host fixtures used by the unit suite do not mount a runtime
    // probe service. Production Cordis hosts always do; preserving the old
    // fixture path keeps lifecycle tests deterministic without weakening the
    // real admission gate.
    if(flow.runtime==='ssh')admission=await sshResources(flow.sshTarget,minimumMemory);
    else if(scripted)admission=await adapterMemory(minimumMemory,{flow,session,probe:probeResources,signal:exec.signal});
    else if (!ctx || (typeof ctx.get !== 'function' && !ctx.workspaceRegistry)) {
      admission = {admission: {ready: true, status: 'probe-unavailable-in-fixture', requiredMiB: minimumMemory}, skipped: true};
    } else {
      try {
        admission = await probeResources(session, {minimum_memory_mib: minimumMemory}, exec.signal);
      } catch (error) {
        admission = {admission: {ready: false, status: 'diagnostic-error', reason: error?.message || String(error)}};
      }
    }
    const admissionState = admission?.admission || {ready: false, status: 'diagnostic-error', reason: 'resource probe returned no admission'};
    if (admissionState.ready !== true && args.resource_override !== true) {
      return {
        started: false,
        admission,
        blocked: true,
        failure_category: 'resource_admission',
        next_actions: ['eda_resources', 'eda_begin(resource_override=true, resource_override_reason=...)'],
        instruction: 'Insufficient resources. Wait for requiredMiB or obtain an explicit resource_override_reason from the operator before proceeding with reduced resources.',
      };
    }
    if (args.resource_override === true && (typeof args.resource_override_reason !== 'string' || args.resource_override_reason.trim().length < 8)) {
      throw Error('resource_override requires an auditable resource_override_reason of at least 8 characters');
    }
    const prefs = readJson(path.join(session.dir, 'execution-settings.json'), {});
    limits.timeout = args.timeout ?? prefs.timeout ?? prior?.timeout ?? limits.timeout;
    if (!Number.isInteger(limits.timeout) || limits.timeout < 30 || limits.timeout > 86400) throw Error('timeout must be an integer from 30 to 86400 seconds');
    let previous = null, previousState = null, remainingAttempts = session.remainingAttempts;
    const rerun=args.rerun_reason !== undefined;
    if(rerun && (typeof args.rerun_reason!=='string'||!args.rerun_reason.trim()||args.rerun_reason.length>2400))throw Error('rerun_reason must explain the explicit same-contract rerun');
    if(rerun && args.recovery_reason)throw Error('rerun_reason and recovery_reason are separate operations');
    if (active) {
      previous = active;
      if (active.live) {
        previousState = await sendRunRequest(session, active.runId, 'state', {}, {signal: exec.signal, timeoutMs: 120000});
      } else {
        previousState = active.state?.engineState ?? null;
      }
      if (!previousState) throw Error('Persistent run status unreadable. Check eda_status before replacing the run.');
      if(rerun){
        const accepted=attemptVerdictForTag(store.workspace,active.run.tag,previousState.attempt);
        if(active.live || accepted?.passed!==true || previousState.current_verdict?.passed!==true)throw Error('Explicit rerun requires a terminal independently accepted run');
      }else remainingAttempts = replacementBudget(previousState, args.recovery_reason, remainingAttempts, active.status);
    }
    if(rerun && !active)throw Error('rerun_reason requires an existing accepted run');
    const projectPath = typeof args.project_path === 'string' ? args.project_path : '';
    if (!session.task() && !projectPath) throw Error('No work copy. Select the design directory with project_prepare or provide project_path in eda_begin.');
    const previousInput = previous && Number.isInteger(previousState?.attempt)
      ? path.join(engineRunDir(store.workspace,previous.run.tag),
        'attempt-'+String(previousState.attempt).padStart(2,'0'),'input')
      : null;
    const historicalPolicy = previousInput
      ? readJson(path.join(previousInput,'task-requirements.json'),{}).verificationPolicy : undefined;
    const repairWorkload = args.recovery_reason && ['power_analysis_failed','power_workload_preflight'].includes(previousState?.stage_failure?.category);
    const previousPowerInput = !repairWorkload && previousInput && fs.existsSync(previousInput) ? previousInput : null;
    if (historicalPolicy && session.task()) session.switchToWorkCopy(session.task());
    else await session.prepareWorkspace(projectPath, null, scripted ? 'adapter' : 'backend');
    const admissionDir = path.join(session.dir, 'admissions', crypto.randomUUID());
    args = normalizeBeginArguments(args);
    const task = session.task();
    const verificationPolicy = runVerificationPolicy(
      historicalPolicy && task?.requirements && !task.verificationPolicy ? {...task,verificationPolicy:historicalPolicy} : task,
      args.verification_policy, Boolean(args.recovery_reason));
    const physical = verificationPolicy === PHYSICAL_POLICY;
    if(args.recovery_checkpoint && (!args.recovery_reason || !previous || scripted || !physical ||
      !Number.isInteger(args.recovery_checkpoint.baseline_attempt) || args.recovery_checkpoint.baseline_attempt<1 ||
      args.recovery_checkpoint.baseline_attempt>previousState.attempt ||
      !orfsCheckpointOrder().includes(args.recovery_checkpoint.checkpoint_stage)))
      throw Error('Select a checkpoint from the prior physical ORFS run');
    if(scripted && !physical)throw Error('Script flow requires a physical-signoff contract');
    const admitted = prepareDesign({...session.spec(),technology:scripted?flow.technology:null,targetPdk:flow.technology.pdk,
      requireWorkload:!scripted,previousPowerInput,traceDir:admissionDir,verificationPolicy,reference:physical?null:task?.acceptance},args.design);
    if(physical){
      const projectRoot=session.projectOrThrow().root;
      const sourceConfig=fs.existsSync(path.join(projectRoot,'config.json'))?confined(projectRoot,'config.json'):null;
      const source=sourceConfig?readJson(sourceConfig,null):null;
      const changes={};
      if(typeof source?.FP_CORE_UTIL==='number' && source.FP_CORE_UTIL>=10 && source.FP_CORE_UTIL<=80)
        changes.CORE_UTILIZATION=source.FP_CORE_UTIL;
      if(typeof source?.PL_TARGET_DENSITY_PCT==='number' && source.PL_TARGET_DENSITY_PCT>=5 && source.PL_TARGET_DENSITY_PCT<=95)
        changes.PLACE_DENSITY=source.PL_TARGET_DENSITY_PCT/100;
      if(Object.keys(changes).length){
        const sha256=digest(sourceConfig);
        if(task?.sourceHashes?.['config.json']===sha256)
          atomicJsonWrite(path.join(admitted.dir,'project-physical-hints.json'),{source:'config.json',sha256,changes,applied:false});
      }
    }
    const evaluationSdc=readJson(path.join(session.dir,'evaluation-sdc.json'));
    if(evaluationSdc){
      for(const key of ['PNR_SDC_FILE','SIGNOFF_SDC_FILE']){
        const relative=admitted.config[key]?.replace(/^dir::/,'');
        if(!relative || digest(confined(admitted.dir,relative))!==evaluationSdc.sha256)
          throw Error('EVALUATION_SDC_MISMATCH: use eda_sdc_prepare to restore the frozen evaluation conditions');
      }
    }
    const jobs=[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag));
    const budget=attemptBudget(task,session.taskDir,jobs);
    if(!budget.remaining)return {started:false,blocked:true,failure_category:'budget_exhausted',budget,next_actions:['eda_repair_policy'],instruction:'Task attempt budget exhausted, not proof of infeasibility'};
    const constraintRepair=args.recovery_reason && previousState ? constraintRecovery(task,previousState,jobs) : null;
    if(previous){
      admitted.config=recoveryConfigFromRun(engineRunDir(store.workspace,previous.run.tag),previousState.attempt,task,admitted.config);
      atomicJsonWrite(path.join(admitted.dir,'config.json'),admitted.config);
    }
    if(!scripted && physical && fs.existsSync(path.join(engineDirectory(store.workspace), 'config_probe.py'))){
      const preflight=await configPreflight(path.join(admitted.dir,'config.json'),session,exec);
      const measurementFile=path.join(admissionDir,'memory-preflight.json');
      atomicJsonWrite(measurementFile,preflight.memory??{status:'unverified'});
      if(preflight.failure_category==='synthesis_memory_limit')return {started:false,blocked:true,failure_category:preflight.failure_category,
        memory:preflight.memory,evidence:evidenceReference(path.relative(session.dir,measurementFile).split(path.sep).join('/')),
        next_actions:preflight.memory.suggested_changes?['project_edit','eda_config_check']:['eda_repair_policy'],
        instruction:'Review the measured single-memory limit before admitting a run.'};
    }
    if(!scripted && fs.existsSync(path.join(admitted.dir,'power-policy.json'))){
      let receipt;
      try {
        receipt=await (admissionWorkload ?? probeWorkload)(flow,admitted.dir,session,exec,limits.timeout);
      } catch(error) {
        exec.signal?.throwIfAborted();
        receipt={passed:false,failure_category:'power_preflight_unavailable',error:error.message};
      }
      exec.signal?.throwIfAborted();
      atomicJsonWrite(path.join(admissionDir,'power-preflight.json'),receipt);
      if(receipt.failure_category==='power_preflight_unavailable')return {started:false,blocked:true,
        failure_category:receipt.failure_category,receipt,next_actions:['eda_preflight','eda_begin']};
      if(receipt.passed!==true)return {started:false,blocked:true,failure_category:'power_workload_preflight',
        receipt,next_actions:['project_read','project_edit','eda_begin'],
        instruction:'Repair the measurement inputs in the working copy and retry admission. No physical attempt was allocated.'};
    }
    if(scripted){
      const admissionBudget=executionSummary(session,{run:{begin:{flowProfile:flow,timeout:limits.timeout}}},{name:'synthesis'},limits.timeout).budget;
      if(!args.reuse_from && !args.recovery_reason && admissionBudget.effectiveSeconds<admissionBudget.minimumSeconds)return {started:false,blocked:true,failure_category:'insufficient_stage_budget',budget:admissionBudget,next_actions:['task_budget']};
      const {record,file}=await writePreflight({workspace:store.workspace,sessionDir:session.dir,distro:session.provider.distro,flow});
      if(!record.passed)return {started:false,blocked:true,failure_category:record.failure_category??'adapter_preflight',retryAfterEpoch:record.retryAfterEpoch,sharedReceipt:record.sharedReceipt,probe:record.probe,checks:record.checks,evidence:[evidenceReference('preflight.json')],file,next_actions:['eda_preflight']};
    }
    const intent = implementationIntent(session.projectOrThrow().root, args.design, admitted.config, args.expected_config);
    checkDesignAdmission(admitted, intent.expected);
    atomicJsonWrite(path.join(admitted.dir,'implementation-intent.json'), {...intent,excludedExecutables:admitted.excludedExecutables});
    const sdcAdjustment=previous && args.recovery_reason && !evaluationSdc
      ? {reason:args.recovery_reason,run:previous.run.tag,attempt:previousState.attempt} : null;
    const admissionOptions={constraintRepair,verificationPolicy,historicalPolicy,sdcAdjustment};
    let rtlRevision=null;
    const feedback=previousState?.frontend_feedback;
    if (feedback?.status==='rtl_revision_required') {
      const preview=enforceRequirements(session.taskDir,admitted,{...admissionOptions,freeze:false});
      const changedTiming=sdcAdjustment && task.definition.sdcPolicy==='adaptive' &&
        task.requirementHash!==preview.requirementHash;
      if (!changedTiming) rtlRevision=admitRtlRevision(feedback,admitted,preview);
    }
    const taskIdentity = task ? enforceRequirements(session.taskDir,admitted,admissionOptions) : null;
    const stopped=!physical&&args.recovery_reason&&unchangedVerificationStop(jobs,admitted,taskIdentity,store.workspace,flow);
    if(stopped)return {started:false,blocked:true,
      failure_category:taskIdentity.verificationPolicy===PROGRESS_POLICY?'unchanged_netlist_verification_stalled':'unchanged_netlist_budget_exhausted',
      priorRun:stopped,budget,next_actions:['eda_read','eda_inspect'],
      instruction:'The same frozen inputs and verifier already reached a verification stop. Report the preserved evidence.'};
    // Admit first. A frozen-oracle/config error must leave the old binding and
    // its PASS intact. Successful reruns never close/rewrite the accepted run.
    const tag = 'dsh-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    const donor=args.reuse_from?runPort(session).readRun(args.reuse_from):null;
    if(donor && (!scripted || !donor.run.begin?.flowProfile?.adapters || donor.run.sessionId!==session.sessionId || donor.live))
      throw Error('Reuse requires a stopped, owned script run');
    if(args.recovery_checkpoint){
      const {baseline_attempt,checkpoint_stage}=args.recovery_checkpoint;
      const job=engineRunDir(store.workspace,previous.run.tag);
      const edits=projectCheckpointEdits(session.projectOrThrow().root,args.design.config,job,baseline_attempt);
      const options=await sendRunRequest(session,previous.runId,'repair_options',{changes:edits},{signal:exec.signal});
      if(!options.checkpoint_options?.checkpoints?.some(row=>row.attempt===baseline_attempt && row.stage===checkpoint_stage))
        return {started:false,blocked:true,failure_category:'incompatible_checkpoint',checkpoint_options:options.checkpoint_options};
    }
    if (args.rerun_reason || args.recovery_reason || args.reuse_from || (task && previous?.run?.taskVersion === task.version))
      await confirmPhysicalRerun(ctx, exec, session, task, {tag, baseline:previous?.run?.tag,
        config:args.design?.config, configSha256:digest(path.join(admitted.dir,'config.json')),
        reason:args.recovery_reason || args.rerun_reason});
    if(previous && !rerun)await closeRun(session,previous.runId,{signal:exec.signal});
    const begin = {
      ...(donor?{handoff_source:donor.run.tag}:{}),tag,
      ...(args.recovery_checkpoint?{recovery_checkpoint:args.recovery_checkpoint}:{}),
      ...(physical?{flowSchema,flowProfile:flow}:!scripted?{flowProfile:flow}:{}),
      model_supervised:true,
      taskCost:costConfig(session.taskDir,task),
      benchmark: admitted.name,
      attempts: budget.remaining,
      autopilot_actions:budget.policy.autopilot_actions,
      timeout: limits.timeout,
      ...(physical || functionalTimeout === undefined ? {} : {functional_timeout: functionalTimeout}),
      scenario: limits.scenario,
      verificationPolicy:taskIdentity?.verificationPolicy,
      harness: {
        package: '@deepseek-ai/dsh', version: harnessPackage.version, plugin_sha256: typeof pluginSha==='function' ? pluginSha(flow) : pluginSha,
        mode: 'dsh-web-profile', supersedes: rerun ? null : previous?.run?.tag ?? null,
        rerun_of:rerun ? previous.run.tag : null,
        rerun_reason:args.rerun_reason || null,
        recovery_reason: args.recovery_reason || null,
        ...(args.recovery_hypothesis ? {recovery_hypothesis:args.recovery_hypothesis} : {}),
        rtl_revision: rtlRevision,
        resource_admission: {
          requiredMiB: minimumMemory,
          observed: admissionState,
          override: args.resource_override === true,
          overrideReason: args.resource_override_reason || null,
        },
      },
      provider: {distro: session.provider.distro},
      sessionId: session.sessionId,
    };
    const started = await runPort(session).startRun({
      tag, begin, projectFolder: session.project.root, designInputDir: admitted.dir,
      stage: {enabled: true, sourceDir: admitted.dir}, signal: exec.signal,
    });
    const pending = readJson(session.sessionFile, {})?.pendingPlan;
    let planApplied = null;
    if (pending?.steps) {
      planApplied = await sendRunRequest(session, started.runId, 'plan', {steps: pending.steps}, {signal: exec.signal});
      session.persist({pendingPlan: null});
    }
    session.currentIdentity = taskIdentity;
    session.remainingAttempts = remainingAttempts;
    session.persist({
      currentRunId: started.runId, currentTag: tag,
      currentImplementationHash: taskIdentity?.implementationHash ?? null,
      remainingAttempts: session.remainingAttempts,
    });
    bindTag(session, tag);
    if (task && taskIdentity) {
      remember(session.taskDir, {kind: 'implementation', run: tag, identity: taskIdentity, design: args.design, evidence: [{path: 'manifest.json', run: tag}]});
    }
    let projectRtl;
    try {
      const publicationFile=path.join(session.taskDir,'rtl-publication.json');
      const {ledger,...publication}=publishNewRtl(task,args.design,admitted,readJson(publicationFile,{}));
      projectRtl=publication;
      atomicJsonWrite(publicationFile,ledger);
    }
    catch(error) { projectRtl={published:[],conflicts:[{reason:error.message}]}; }
    log(`[flow] begin session=${session.sessionId} run=${started.runId} tag=${tag}`);
    if(args.autonomous===true && !begin.model_supervised) {
      recordCost(costDirectory(session.taskDir,task),{kind:'tool',phase:'preparation',startedAt:admissionStarted,endedAt:Date.now(),tool:'eda_begin'});
      return {tag,durable:true,projectRtl,verificationPolicy,deprecatedDesignFields:admitted.deprecated,...await autopilot(session,started.runId,exec.signal)};
    }
    return {
      ...select(started.result,['tag','tool_versions']),
      state:compactAdvanceResult(started.result ?? {},started.runId,tag).state,
      runId: started.runId,
      tag,
      durable: true,
      attemptBudget: budget,
      taskIdentity:Buffer.byteLength(JSON.stringify(taskIdentity))<=8000 ? taskIdentity :
        select(taskIdentity,['id','version','requirementHash','implementationHash','timingConditions','verificationPolicy','verificationBudget','netlistVerificationStage','acceptanceSource','acceptanceScope']),
      evidence:['manifest.json','attempt-01/input/task-requirements.json'].filter(file=>
        fs.existsSync(path.join(engineRunDir(store.workspace,tag),file))).map(file=>evidenceReference(file,tag)),
      admission,
      deprecatedDesignFields:admitted.deprecated,
      acceptancePreparation:{required:false,functional_simulation_required:!physical,verificationPolicy:taskIdentity?.verificationPolicy || 'rtl-simulation-before-synthesis',
        ...(isRenewable(taskIdentity?.verificationPolicy) ? {verificationRenewal:PROGRESS_SETTINGS,netlistVerificationStage:taskIdentity.netlistVerificationStage} :
          taskIdentity?.verificationPolicy==='adaptive-pre-pnr' ? {netlistVerificationBudgetSeconds:900,formalBudgetSeconds:600} : {})},
      planApplied,
      excludedExecutables: admitted.excludedExecutables,
      projectRtl,
      next_actions: ['eda_evidence', 'eda_review', 'eda_status'],
      next_action:{name:'eda_review',arguments:{phase:started.result?.state?.phase==='signoff'?'signoff':'input'}},
      instruction: started.result?.state?.phase==='signoff'
        ? 'Review the reused signoff checkpoint and the new workload, then choose verify to measure gate VCD power and run independent acceptance.'
        : 'Review frozen inputs and use eda_review with evidence, findings and one decision. Track the selected stage with stageExecution and review each completed stage again.',
    };
  }

  register({
    name: 'eda_state',
    description: 'Read the durable implementation snapshot, heartbeat and active action by owned run ID or tag. Defaults to the current run. Use eda_inspect/eda_read for live logs. Use detail:true for full state',
    parameters: {run:{type:'string'},detail:{type:'boolean'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    const recovered = args.run ? runPort(session).readRun(args.run) : runPort(session).currentRun();
    if (!recovered) return {started: false, note: 'No EDA run in this session.'};
    const job=engineRunDir(store.workspace,recovered.run.tag),attempt=recovered.state?.engineState?.attempt||readJson(path.join(job,'status.json'),{}).attempt;
    const folder=Number.isInteger(attempt)?path.join(job,`attempt-${String(attempt).padStart(2,'0')}`):null;
    const progress=folder?readJson(path.join(folder,'routing-progress.json'),null):null;
    const verificationProgress=folder?readJson(path.join(folder,'verification-progress.json'),null):null;
    const {engineState,...snapshot}=flowState(recovered);
    if(!args.detail && !apiOperationContext.getStore() && recovered.run?.begin?.model_supervised){
      const sources=diagnosticSources(job,recovered.run.tag,attempt);
      return {started:true,...select(snapshot,['runId','tag','status','live','taskStatus','executorStatus','progressVersion','action','lastError']),
        state:{...select(engineState,['phase','attempt','stage_index','physical_stage_index','functional_pass','failed','checkpoint','reviewed','next_actions','result_status','current_verdict']),
          stage_failure:select(recovered.state?.engineState?.stage_failure,['stage','category'])},
        progress,verificationProgress,sources,completedProbes:probeReceipts(job,attempt).map(row=>probeSummary(row,recovered.run.tag)),
        physicalHints:physicalHintSummary(job,recovered.run.tag,attempt),details:{name:'eda_state',arguments:{run:recovered.runId,detail:true}}};
    }
    return {started:true,...snapshot,progress,verificationProgress,state:args.detail?recovered.state?.engineState??engineState:engineState,
      receipts:attemptEvidence(job,recovered.run.tag,attempt,recovered.state?.status==='running'
        ? recovered.state.actionStage || readJson(path.join(job,'desktop-status.json'))?.activity?.replace(/^EDA · /,'') : null),
      source: 'supervisor-snapshot', snapshotAt: recovered.state?.updatedAt ?? null,
      stateReflects: 'last completed action; active action may still be running'};
  });

  register({
    name: 'eda_plan',
    description: 'Optionally persist a seven-stage plan. Legacy runs accept their original five-stage plan. Before eda_begin a supplied seven-stage plan is deferred.',
    parameters: {steps: {type: 'array', items: {type: 'string'}, required: true}},
  }, async (args, {exec, session}) => {
    const existing=runPort(session).currentRun(),count=existing && !existing.run?.begin?.model_supervised?5:7;
    if (!Array.isArray(args.steps) || args.steps.length !== count || args.steps.some(step => typeof step !== 'string' || !step.trim())) throw Error(`steps must contain ${count} nonempty stages`);
    const steps = args.steps.slice();
    const dependencies = steps.some(step => /signoff/i.test(step)) && !steps.some(step => /route[- ]review|review.*route/i.test(step)) ? ['route-review before signoff'] : [];
    const active = runPort(session).currentRun();
    if (!active) {
      session.persist({pendingPlan: {steps, dependencies, createdAt: new Date().toISOString(), next_actions: ['eda_begin']}});
      return {deferred: true, applied: false, steps, dependencies, next_actions: ['eda_begin'], instruction: 'Plan saved. It will apply after eda_begin freezes the inputs.'};
    }
    const result = await sendRunRequest(session, active.runId, 'plan', {steps}, {signal: exec.signal});
    if(active.state?.engineState?.verificationPolicy===PHYSICAL_POLICY)
      return {...result,deferred:false,steps,dependencies,next_action:{name:'eda_advance',arguments:{}}};
    return {...result, deferred: false, steps, dependencies, next_actions: dependencies.length ? ['eda_functional', 'eda_review(phase=route)'] : ['eda_functional']};
  });

  register({
    name: 'eda_functional',
    description: 'Execute functional checks for a functional-and-physical contract or replay an eligible frozen mapped run. Physical-signoff contracts return not-performed. Mapped replay accepts mapped_run and attempt.',
    parameters:{design:{type:'json'},functional_timeout:{type:'integer'},mapped_run:{type:'string'},attempt:{type:'integer'},mapped_simulator:{type:'string',enum:['iverilog','verilator'],description:'Explicit mapped replay simulator. Verilator uses two-state Liberty functional models'}},
    timeoutMs:24*3600*1000,
  }, async (args, {exec, session}) => {
    if(!args.mapped_run && !taskAcceptance(session.task()).functionalRequired)
      return {passed:null,status:'not-performed',next_actions:['eda_begin','eda_advance']};
    if(!args.design&&!args.mapped_run)return sendRunRequest(session,requireLiveRun(session).runId,'functional',{}, {signal:exec.signal});
    taskOf(session);
    const directory=path.join(session.dir,'admissions',crypto.randomUUID());
    let inputFlag, inputPath;
    if(args.mapped_run){
      if(args.design||!Number.isInteger(args.attempt)||args.attempt<1||args.attempt>99)throw Error('Mapped replay needs an attempt number and no design');
      if(!ownedTags(session).has(args.mapped_run))throw Error('SESSION_ISOLATION_REQUIRED: Run is not owned by this session');
      const run=confined(path.join(store.workspace,'desktop/eda/.runtime/runs'),args.mapped_run);
      inputPath=confined(run,`attempt-${String(args.attempt).padStart(2,'0')}`);
      const policy=readJson(path.join(inputPath,'input/task-requirements.json'),{}).verificationPolicy;
      if(policy===PHYSICAL_POLICY)return {passed:null,status:'not-performed',next_actions:['eda_inspect']};
      if(isAdaptive(policy)){
        return {passed:false,blocked:true,failure_category:'adaptive_gate_budget_frozen',
          evidence:`attempt-${String(args.attempt).padStart(2,'0')}/synthesis-functional/verdict.json`,
          next_actions:['eda_state','eda_inspect','eda_read'],
          instruction:'Read the bounded gate verification receipt. Adaptive runs cannot start an independent full gate replay'};
      }
      const resources=await probeResources(session,{minimum_memory_mib:8192},exec.signal);
      if(resources.admission?.ready!==true)return {passed:false,blocked:true,failure_category:'resource_admission',resources};
      fs.mkdirSync(directory,{recursive:true});inputFlag='--mapped-attempt';
    }else{
      const admitted=prepareDesign({...session.spec(),traceDir:directory,targetPdk:session.task()?.definition?.pdk,reference:session.task()?.acceptance},args.design);
      enforceRequirements(session.taskDir,admitted,{freeze:false});
      inputFlag='--input';inputPath=admitted.dir;
    }
    const output=path.join(directory,'functional-preview'),cancelFile=path.join(directory,'cancel-request');
    const linux=async p=>linuxPath(p,session.provider.distro);
    const replayOptions=args.mapped_run&&args.mapped_simulator?['--mapped-simulator',args.mapped_simulator]:[];
    const runner=await linux(path.join(engineDirectory(store.workspace), 'cooperative_runner.py'));
    const previewFlow=args.mapped_run ? readJson(path.join(path.dirname(inputPath),'manifest.json'))?.flowProfile : sessionFlow(session);
    const command=environmentCommand(await costCommandArgs(session,'diagnosis',orfsCommandArgs(previewFlow,['python3',runner,await linux(cancelFile),
      'python3',await linux(path.join(engineDirectory(store.workspace), 'functional_preview.py')),inputFlag,await linux(inputPath),...replayOptions,
      '--output',await linux(output),'--timeout',String(args.functional_timeout||7200),'--cancel-file',await linux(cancelFile)])),session.provider.distro);
    const execution=await runVerifierCommand(command,{signal:exec.signal,timeoutMs:((args.functional_timeout||7200)*2+120)*1000,onCancel:()=>fs.writeFileSync(cancelFile,'cancel')});
    const verdict=readJson(path.join(output,'verdict.json'),null);
    if(!verdict||execution.returncode!==(verdict.passed?0:1))throw Error('Functional preview missing/mismatched receipt: '+execution.stderr);
    return {passed:verdict.passed,simulation_only:true,requirementsFrozen:false,evidence:path.join(output,'verdict.json'),...verdict,
      ...(args.mapped_run?{sourceRun:args.mapped_run,sourceAttempt:args.attempt,next_actions:['eda_read']}:{}),
      ...(!args.mapped_run?{next_actions:verdict.passed?['eda_begin']:['eda_read and fix test/tool inputs; preserve RTL']}:{})};
  });

  register({
    name: 'eda_stage',
    description: 'Run the next implementation stage of the durable flow in order. Route corner metrics may be stale until signoff. The stage runs in the detached supervisor and survives a turn/UI disconnect.',
    parameters: {name: {type: 'string', enum: flowStages, required: true}},
  }, async (args, {exec, session}) => {
    const active = requireLiveRun(session);
    if (args.name === 'signoff') {
      const snapshot = active.state?.engineState || {};
      if (!Array.isArray(snapshot.reviewed) || !snapshot.reviewed.includes('route')) {
        return {started: false, blocked: true, failure_category: 'state_machine_dependency', next_actions: ['eda_review(phase=route)', 'eda_stage(name=signoff)'], next_action:{name:'eda_review',arguments:{phase:'route'}}, instruction: 'Review the current route report independently before signoff.'};
      }
    }
    return sendRunRequest(session, active.runId, 'stage', {name: args.name}, {signal: exec.signal});
  });

  register({
    name:'eda_evidence',refreshClientState:false,isConcurrencySafe:true,
    description:'Query indexed owned-run evidence by attempt, stage, or metric key such as setup_ns or hold_ns. For stage=synthesis, returns measured memory initialization coverage and mapped cell count. Other measurements include worst timing, observed endpoints, KLayout counts, config differences and stable evidence IDs. Returns at most 40 entries per page. Read full files with eda_read(evidence_id).',
    parameters:{run:{type:'string'},attempt:{type:'integer'},stage:{type:'string',enum:['run',...flowStages,'functional','verify']},
      check:{type:'string',enum:['max_cap','max_slew','max_fanout','setup','hold','electrical','antenna','drc','lvs']},object:{type:'string',description:'Exact pin, instance, net or rule'},metric:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}},
  },(args,{session})=>queryEvidence(session,args));

  register({
    name: 'eda_inspect',
    description: 'Immediately find actual report paths and persisted state during a stage or after failure. Does not queue behind a running stage. Read live report tails with eda_read.',
    parameters: {run:{type:'string'}, prefix:{type:'string'}, offset:{type:'integer'}, limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, async (args, {session}) => {
    const recovered = args.run ? runPort(session).readRun(args.run) : runPort(session).currentRun();
    if (!recovered) {
      const root=path.join(session.dir,'admissions');
      const reports=fs.existsSync(root)?reportIndex(root,args):{reports:[],report_count:0};
      return {started:false,status:'preparing',...reports,reportBase:'admissions/',next_actions:['eda_read(admissions/<report>)','eda_begin'],instruction:'No physical run yet; these are current-session preparation reports'};
    }
    const job = engineRunDir(store.workspace, recovered.run.tag);
    const attempt=recovered.state?.engineState?.attempt||readJson(path.join(job,'status.json'),{}).attempt;
    const progress=Number.isInteger(attempt)?readJson(path.join(job,`attempt-${String(attempt).padStart(2,'0')}`,'routing-progress.json'),null):null;
    const verificationProgress=Number.isInteger(attempt)?readJson(path.join(job,
      'attempt-'+String(attempt).padStart(2,'0'),'verification-progress.json'),null):null;
    return {...flowState(recovered), ...reportIndex(job, {limit:24,...args}),progress,verificationProgress,source:'disk-snapshot',
      evidence_query:{run:recovered.runId}};
  });

  register({
    name: 'eda_read',
    description: 'Read current-session preparation or run reports. Optional run selects an owned run by ID or tag. JSON defaults to its head; logs default to their tail. Follow nextOffset to read the complete report. Binary artifacts support metadata/bytes modes.',
    parameters: {run:{type:'string'}, path: {type: 'string'},evidence_id:{type:'string'}, mode: {type: 'string', enum: ['text', 'metadata', 'bytes']},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, (args, {session}) => {
    try{return readSessionEvidence(session,args);}catch(error){
      if(!error.message.startsWith('EVIDENCE_NOT_FOUND:'))throw error;
      const run=error.tag??args.run,requested=error.evidencePath??args.path;
      const active=run?runPort(session).readRun(run):runPort(session).currentRun();
      if(!active || (args.path && path.isAbsolute(args.path)))throw error;
      const ordinal=/^attempt-(\d+)[\\/]/.exec(requested??'');
      const attempt=ordinal?Number(ordinal[1]):active.state?.engineState?.attempt;
      const sources=diagnosticSources(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt,requested);
      return {blocked:true,failure_category:'evidence_not_found',error:error.message,sources,
        receipts:apiOperationContext.getStore()?attemptEvidence(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt):sources,
        next_action:sources[0]?.read??{name:'eda_evidence',arguments:{run:active.runId,attempt}}};
    }
  });

  register({
    name:'eda_export_lef',
    description:'Export a macro LEF from the final accepted ODB of an owned ORFS run. Useful for accepted runs created before LEF delivery was enabled. Reuses a verified LEF and preserves the existing acceptance.',
    parameters:{run:{type:'string',required:true}},
    timeoutMs:160000,
  },async (args,{exec,session})=>{
    const selected=await store.resolveDelivery(session);
    const {runId,tag,work,attempt}=reportAttempt(session,args.run??selected?.runId,selected?.attempt);
    if(selected&&selected.runId!==runId)throw Error('Use selected delivery');
    const verdict=readJson(path.join(work,'verdict.json'),{});
    const existing=verifiedLefArtifact(work,verdict);
    if(!existing){
      if(runPort(session).readRun(runId)?.run.begin?.flowProfile?.adapters)
        throw Error('This adapter must supply its own verified LEF artifact.');
      const distro=session.provider.distro;
      const script=path.join(engineDirectory(store.workspace), 'orfs_flow.py');
      const argv=orfsCommandArgs(runPort(session).readRun(runId)?.run.begin?.flowProfile??orfsProfileForPdk(readJson(path.join(work,'input/config.json'))?.PDK),
        ['python3',await linuxPath(script,distro),'--export-lef',await linuxPath(work,distro)]);
      const result=await runVerifierCommand(environmentCommand(await costCommandArgs(session,'delivery',argv),distro),
        {signal:exec.signal,timeoutMs:145000});
      if(result.returncode!==0) throw Error(result.stderr.trim().split(/\r?\n/).at(-1)||'Abstract LEF export failed');
    }
    const artifact=existing ?? verifiedLefArtifact(work,readJson(path.join(work,'verdict.json'),{}));
    if(!artifact)throw Error('Abstract LEF export receipt is missing or invalid');
    const reference=evidenceReference(`attempt-${String(attempt).padStart(2,'0')}/${artifact.path}`,tag);
    return {exported:true,reused:Boolean(existing),runId,tag,...reference,bytes:artifact.bytes,sha256:artifact.sha256};
  });

  register({
    name:'eda_ssh_evidence',
    description:'List deferred files or explicitly download one owned built-in ORFS SSH evidence file. Use action=list with a path filter (for example cts, layout.lvsdb or window.vcd). A download returns a checked local path, which eda_read can open. The remote run may already be closed.',
    parameters:{run:{type:'string',required:true},action:{type:'string',enum:['list','download'],required:true},
      path:{type:'string'},query:{type:'string'},offset:{type:'integer'},refresh:{type:'boolean'}},
    timeoutMs:desktopContract.sshEvidenceTimeoutMs+10000,isConcurrencySafe:true,refreshClientState:false,
  }, (args,{session})=>sshDelivery(store.workspace,runPort(session).readRun(args.run).run,args));

  register({
    name: 'eda_artifact',
    description: 'Return bounded metadata or base64 bytes for a current-run artifact. Use metadata for GDS/ODB/DEF/SPEF delivery evidence; bytes are capped at 4 MiB and never interpreted as text.',
    parameters: {run:{type:'string'}, path: {type: 'string', required: true}, mode: {type: 'string', enum: ['metadata', 'bytes']}},
    isConcurrencySafe: true,
  }, (args, {session}) => readSessionEvidence(session,{...args,mode:args.mode||'metadata'}));

  register({name:'eda_present',description:'Present metadata and paths of files owned by this session; no publication or cross-session access.',parameters:{files:{type:'json',required:true,description:PRESENT_FILES_DESCRIPTION}},isConcurrencySafe:true},(args,{session})=>presentEvidence(session,args.files));

  register({
    name: 'eda_review',
    description: 'Record an evidence-backed decision. A model stage decision submits that stage. Check stageExecution for its own operation ID and status before reporting progress. Put 1–6 current-attempt evidence IDs or run-relative paths in the top-level evidence_refs array. Use phase failure after a failed stage. Cross-run changes use eda_compare.',
    parameters: {phase: {type: 'string', enum: ['input',...flowStages,'verify','failure'], required: true}, findings: {type: 'string'}, decision:{type:'json',description:'Choose {action:"stage"|"power"|"verify"|"restart"|"route_probe"|"inspect"|"finish"|"terminate",stage?:implementation stage,reason:your evidence-backed reasoning, target?:observed pin/net/rule, observation?:measurement, counterevidence?:contrary observation, capability_gap?:specific reason a measurement or repair is unavailable}. For a signoff ECO restart, supply candidate_id and cite the candidate evidence. A fresh model review is required after every execution.'}, evidence_refs: {type: 'array', items: {type: 'string'}}, metric_ids:{type:'array',items:{type:'string'}}, claims:{type:'json',description:'Exact current-attempt measured values with their timing corner.'}},
  }, async (args, {exec, session}) => {
    const active = runPort(session).currentRun();
    if (!active) throw Error('Start a run with eda_begin first');
    const attempt=active.state?.engineState?.attempt;
    const engineState=active.state?.engineState;
    if(args.phase==='failure' && engineState?.phase==='placement' && !engineState.failed && !engineState.stage_failure &&
        engineState.current_verdict?.passed!==false && active.run.begin?.model_supervised){
      const probes=probeReceipts(engineRunDir(store.workspace,active.run.tag),attempt);
      if(probes.length)return {blocked:true,failure_category:'probe_is_diagnostic',completedProbes:probes.map(p=>probeSummary(p,active.run.tag)),
        next_action:{name:'eda_review',arguments:{phase:'placement',evidence_refs:probes.map(p=>evidenceReference(p.receipt,active.run.tag).evidenceId)}},
        instruction:'Placement passed. Select a physical action using the probe evidence.'};
    }
    const reviewArgs = {...args, findings:args.findings ?? args.decision?.observation ?? args.decision?.reason,
      evidence_refs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(ref => {
      if (typeof ref !== 'string' || (!ref.startsWith('ev1-') && !path.isAbsolute(ref))) return ref;
      const evidence = resolveSessionEvidence(session, ref);
      if (evidence.scope !== 'run' || evidence.tag !== active.run.tag)
        throw Error('Review requires evidence from the current run');
      return evidence.path;
    }) : args.evidence_refs};
    if(active.run.begin?.model_supervised && Number.isInteger(attempt) && Array.isArray(reviewArgs.evidence_refs)){
      const prefix=`attempt-${String(attempt).padStart(2,'0')}/`;
      if(reviewArgs.evidence_refs.some(ref=>typeof ref!=='string'||!ref.replaceAll('\\','/').startsWith(prefix)))
        return {blocked:true,failure_category:'stale_review_evidence',attempt,
          receipts:attemptEvidence(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),
          next_action:{name:'eda_evidence',arguments:{run:active.runId,attempt}}};
    }
    const result = !active.live && !canResumeRun(active) && args.phase === 'failure'
      ? reviewStoppedFailure(active, engineRunDir(store.workspace, active.run.tag), reviewArgs)
      : await sendRunRequest(session, requireLiveRun(session).runId, 'review', reviewArgs, {signal: exec.signal});
    // Engineering memory requires cited evidence; never write an evidence-free record.
    if (session.task() && Array.isArray(result.evidence) && result.evidence.length) {
      remember(session.taskDir, {kind: args.phase === 'failure' ? 'failure' : 'review', text: args.findings ?? result.findings, run: active.run.tag, evidence: result.evidence});
    }
    if(args.phase==='failure' && args.decision?.action==='route_probe'){
      const probes=probeReceipts(engineRunDir(store.workspace,active.run.tag),attempt).map(row=>probeSummary(row,active.run.tag));
      if(probes.length)return {...result,completedProbes:probes,instruction:'Cite the comparable receipts before choosing a different probe or a formal retry.'};
    }
    return result;
  });

  register({
    name:'eda_repair_candidates',refreshClientState:false,isConcurrencySafe:true,
    description:'List retained repair attempts, extracted timing and electrical tradeoffs, checkpoint evidence, and the measured nondominated attempts. A candidate requires independent acceptance before delivery.',
    parameters:{run:{type:'string'},offset:{type:'integer'}},
  },(args,{session})=>{
    const run=args.run?runPort(session).readRun(args.run):runPort(session).currentRun();
    if(!run)return {candidates:[],frontier:[]};
    const offset=args.offset??0;
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('Invalid candidate offset');
    const result=repairCandidates(engineRunDir(store.workspace,run.run.tag),run.run.tag);
    return {runId:run.runId,frontier:result.frontier,candidates:result.candidates.slice(offset,offset+8),
      nextOffset:offset+8<result.candidates.length?offset+8:null};
  });
  register({
    name:'eda_route_probe',
    description:'After eda_review selects route_probe, test a capacity setting from the current sealed checkpoint in eda_repair_policy. After placement the probe builds CTS in isolation. After global route failure the probe reuses CTS. Omit routing_layer_adjustment for the current settings. A reused receipt is final for that probe. For joined calls inspect originalOperationId. A newly detached probe sends one completion notice.',
    parameters:{checkpoint:{type:'json',required:true},parameters:{type:'json',description:'Registered script probe parameters'},routing_layer_adjustment:{type:'number'}},
  },async(args,{exec,session})=>{
    const active=runPort(session).currentRun();
    if(!active)throw Error('No owned run');
    const job=engineRunDir(store.workspace,active.run.tag);
    if(active.run.begin?.flowProfile?.adapters)return sendRunRequest(session,active.runId,'route_probe',args,{signal:exec.signal});
    const plan=planProbe(job,active,args);
    if(plan?.cached)return {runId:active.runId,reused:true,probe:plan.cached,next_actions:['eda_review','eda_repair_policy']};
    requireLiveRun(session);
    const id=operationContext.getStore()?.id;
    const claim=plan&&id?claimProbe(session,plan.key,id):null;
    if(claim&&claim.owner!==id){
      operationContext.getStore().save({probeOwner:claim.owner});
      if(claim.receipt)return {runId:active.runId,originalOperationId:claim.owner,reused:true,
        probe:probeSummary({...claim.receipt,reused:true},active.run.tag),next_actions:['eda_review','eda_repair_policy']};
      const original=readOperations(session,{operation_id:claim.owner});
      return {joined:true,originalOperationId:claim.owner,executionStatus:original.executionStatus,probe:original.probe,
        next_action:{name:'eda_operation',arguments:{operation_id:claim.owner}}};
    }
    const reply=await sendRunRequest(session,active.runId,'route_probe',args,{signal:exec.signal});
    const links=operationContext.getStore()?.record?.links;
    if(reply.running && links && !links.some(link=>link.action==='route_probe' && link.requestId===reply.actionId))
      return {runId:active.runId,blocked:true,failure_category:'active_request',activeActionId:reply.actionId,
        next_action:{name:'eda_state',arguments:{run:active.runId}}};
    return {...reply,...(reply.receipt?{probe:probeSummary(reply,active.run.tag)}:{})};
  });
  register({
    name: 'eda_restart',
    description: 'After a model failure review, select a compatible checkpoint and implementation changes, or design for input re-admission. Each subsequent stage requires a fresh model decision. Use eda_repair_policy for supported controls and rollback points.',
    timeoutMs:24*3600*1000,
    parameters: {candidate_id:{type:'string',description:'Evidence-backed candidate from eda_repair_policy.'},changes: {type: 'json'}, design:{type:'json',description:'Re-admit repaired files using the same design schema as eda_begin.'},reason: {type: 'string'},
      checkpoint:{type:'json',description:'Choose {baseline_attempt,checkpoint_stage} from eda_repair_policy choices. Explain why this point is safe in reason. Earlier compatible points are allowed. Use with design for changed Tcl files, changes for parameters.'},
      expected_config:{type:'json',description:'Only for design re-admission.'},timeout:{type:'number',description:'New timeout for design re-admission; a changes retry inherits its run timeout.'},autonomous:{type:'boolean',description:'Legacy compatibility only. Supervised runs return for model review after creating an attempt.'},
      hypothesis:{type:'json',description:'cause, evidence_ids, optional target, observation, counterevidence and effect_evidence strings, side_effects, falsify. Ordinary repairs may omit expected for a qualitative hypothesis. For quantified benefit, comparison or transfer, provide expected:{metric,min_gain>0} and guardrails:[{metric,max_regression}]. Optionally transfer_from:{evidence_id,attempt} for a controlled test of another owned run hypothesis. Metrics: setupNs, holdNs, slewViolations, capViolations.'},
      comparison:{type:'json',description:'{baseline_attempt,checkpoint_stage} for 1–3 changes from a sealed compatible baseline. Requires hypothesis.'}},
  }, restartImplementation);
  async function restartImplementation(args, {exec, session}) {
    if(args.checkpoint!=null && args.comparison!=null)
      return {blocked:true,failure_category:'ambiguous_recovery',next_action:{name:'eda_restart',arguments:{checkpoint:args.checkpoint,changes:args.changes,reason:args.reason}},instruction:'Use checkpoint for a patch to the current configuration; comparison is for a baseline-controlled experiment.'};
    if(args.design!==undefined){
      if(args.changes!==undefined || args.comparison!==undefined || args.candidate_id!==undefined)
        throw Error('Choose design for re-admission or changes for a parameter patch. comparison requires changes.');
      const previous=runPort(session).currentRun();
      if(!previous)throw Error('Use eda_begin for the first admission');
      if(typeof args.reason!=='string' || !args.reason.trim() || args.reason.length>2400)
        throw Error('Re-admission requires a reason');
      const hypothesis=args.hypothesis===undefined?null:repairHypothesis(session,args.hypothesis,previous.run.tag);
      if(hypothesis?.transferFrom)throw Error('Transfer requires a controlled implementation patch');
      return {mode:'re-admission',...await beginRun({design:args.design,recovery_reason:args.reason,recovery_checkpoint:args.checkpoint,
        recovery_hypothesis:hypothesis,expected_config:args.expected_config,timeout:args.timeout,autonomous:args.autonomous},{exec,session})};
    }
    if(args.expected_config!==undefined)
      throw Error('expected_config requires design re-admission');
    if(args.changes!==undefined && (!args.changes || typeof args.changes!=='object' || Array.isArray(args.changes)))
      throw Error('changes must be a JSON object');
    const changes = args.changes ?? {};
    if(!Object.keys(changes).length && !args.candidate_id)return {started:false,changed:false,next_actions:['eda_repair_policy','eda_restart(design, reason)'],reason:'Supply implementation changes or repaired project inputs'};
    const task = session.task();
    const sdcPolicy=fs.existsSync(path.join(session.dir,'evaluation-sdc.json')) ? 'fixed' : task?.definition?.sdcPolicy;
    const scripted=!isBuiltinOrfs(task?.definition?.flowProfile);
    if (args.candidate_id && !scripted) throw Error('Signoff candidate IDs require a registered script adapter');
    const rules=scripted?flowCapabilities(task.definition.flowProfile,confirmedFlow(session.taskDir,task))[0].repairParameters:{};
    const plan=scripted?{unsupported:Object.keys(changes).filter(k=>!Object.hasOwn(rules,k)),frozen:Object.keys(changes).filter(k=>Object.hasOwn(taskParameterLocks(task),k)),readmission:[]}:implementationPlan(Object.keys(changes),taskParameterLocks(task),sdcPolicy);
    if(plan.unsupported.length)
      return {started:false,blocked:true,failure_category:'unsupported_implementation_parameter',plan,
        next_actions:['eda_repair_policy(parameters=[])'],
        ...(plan.unsupported.includes('PLACE_PINS_ARGS')?{instruction:'Use IO_PIN_MIN_DISTANCE_TRACKS for pin spacing'}:{})};
    if(plan.frozen.length || plan.readmission.length)
      return {started:false,blocked:true,failure_category:plan.frozen.length?'frozen_task_parameter':'readmission_required',plan,
        next_actions:plan.frozen.length?['eda_repair_policy','task_revise']:['eda_restart(design, reason)']};
    const active = requireLiveRun(session);
    if(args.timeout!==undefined && args.timeout!==active.run.begin?.timeout)
      throw Error('Implementation repair inherits its admitted stage timeout');
    const budget=attemptBudget(task,session.taskDir,[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag)));
    if(task && !budget.remaining)return {started:false,blocked:true,failure_category:'budget_exhausted',budget,next_actions:['eda_repair_policy']};
    const previous=active.state?.engineState;
    if(previous?.failed && previous.stage_index===0 && /invalid command name/.test(JSON.stringify(previous.stage_failure||{}))){
      return {started:false,blocked:true,failure_category:'sdc_compatibility',next_actions:['eda_sdc_prepare or project_edit','eda_restart(design, reason)'],instruction:'Repair the SDC in the working copy and re-admit it. The existing admission rules protect confirmed constraints.'};
    }
    const hash = readJson(session.sessionFile, {})?.currentImplementationHash ?? null;
    const canonical = value => JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);
    if (!args.candidate_id && !args.comparison && task && memory(session.taskDir).some(m => m.kind === 'repair' && hash && m.implementationHash === hash && m.taskVersion === task.version && canonical(m.changes) === canonical(args.changes))) {
      return {started:false,changed:false,next_actions:['task_memory','eda_read'],reason:'Identical repair already attempted; inspect its evidence before choosing another'};
    }
    const hypothesis=args.hypothesis===undefined?null:repairHypothesis(session,args.hypothesis,active.run.tag,{comparison:args.comparison!=null});
    if(args.comparison && !hypothesis)throw Error('Controlled comparison requires a structured hypothesis');
    if(hypothesis?.transferFrom && (!args.comparison || canonical(hypothesis.transferFrom.changes)!==canonical(args.changes)))
      throw Error('Transfer requires a controlled comparison of the original parameter changes');
    await confirmPhysicalRerun(ctx, exec, session, task, {run:active.runId, baselineAttempt:previous?.attempt,
      changes, checkpoint:args.checkpoint, candidate:args.candidate_id, reason:args.reason});
    const result = await sendRunRequest(session, active.runId, 'restart', {changes, candidate_id:args.candidate_id, reason: args.reason || 'legacy caller did not supply a repair reason',
      hypothesis,comparison:args.comparison,checkpoint:args.checkpoint}, {signal: exec.signal});
    if (task && Number.isInteger(result.attempt)) {
      remember(session.taskDir, {kind: 'repair', implementationHash: hash, changes, ...(result.repair?.action ? {action:result.repair.action} : {}), run: active.run.tag, evidence: [{run: active.run.tag, path: `attempt-${String(result.attempt).padStart(2, '0')}/input-lock.json`}]});
    }
    if(args.autonomous===true && !active.run?.begin?.model_supervised && Number.isInteger(result.attempt) && !result.blocked)
      return {...result,plan,...await autopilot(session,active.runId,exec.signal)};
    return {...result,plan};
  }

  register({
    name:'eda_optimization_request',
    description:'Read a structured implementation experiment explicitly confirmed in the ChipGO optimization workbench. Uses its request ID and the current conversation only.',
    parameters:{request_id:{type:'string',required:true}},
  },(args,{session})=>readOptimizationRequest(session,args.request_id));

  register({
    name:'eda_apply_optimization',
    description:'Apply an operator-approved optimization request verbatim. For a failed attempt first perform the required evidence review with eda_review. An accepted attempt starts a separate run from the frozen admission. Continue using the usual stage reviews.',
    parameters:{request_id:{type:'string',required:true},direct:{type:'boolean'}},
  },async (args,{exec,session})=>{
    const plan = readOptimizationRequest(session,args.request_id);
    const active = runPort(session).currentRun();
    if (!active || active.runId !== plan.runId) throw Error('Optimization baseline changed. Reopen the workbench to confirm a new request.');
    const root = engineRunDir(store.workspace,active.run.tag);
    if (plan.direct && (!apiOperationContext.getStore() || args.direct!==true)) throw Error('Direct implementation experiments require an operator API call');
    const current = previewOptimization({root,attempt:plan.attempt,sessionDir:session.dir,runId:plan.runId,workspace:store.workspace},plan.changes,plan.reason,plan);
    if (current.revision !== plan.revision) throw Error('Optimization preview is stale. Confirm a new preview in the workbench.');
    const checkpoint = plan.checkpoint && {baseline_attempt:plan.attempt,checkpoint_stage:plan.checkpoint.stage};
    if (plan.mode === 'restart' && !plan.direct) return restartImplementation({changes:plan.changes,reason:plan.reason,checkpoint}, {exec,session});
    const flow=confirmedFlow(session.taskDir,session.task());
    if ((!plan.direct && active.live) || active.run.begin?.verificationPolicy !== PHYSICAL_POLICY ||
        !supportsOptimization(flow) || (flow.adapters && active.run.begin.flowProfile?.digest!==flow.digest)) {
      throw Error('The optimization requires an eligible physical run with a frozen parameter contract.');
    }
    const claim = confined(session.dir,`optimization-requests/${plan.revision}.applying`,true);
    const handle = fs.openSync(claim,'wx',0o600);
    fs.closeSync(handle);
    try {
      const minimum = active.run.begin.harness?.resource_admission?.requiredMiB ?? 16384;
      const resources = flow.runtime==='ssh' ? await sshResources(flow.sshTarget,minimum) :
        flow.adapters ? await adapterMemory(minimum,{flow,session,probe:probeResources,signal:exec.signal}) : await probeResources(session,{minimum_memory_mib:minimum},exec.signal);
      if (resources?.admission?.ready !== true) return {started:false,blocked:true,failure_category:'resource_admission',admission:resources};
      const task = session.task();
      const budget = attemptBudget(task,session.taskDir,[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag)));
      if (!budget.remaining) return {started:false,blocked:true,failure_category:'budget_exhausted',budget};
      if (runPort(session).currentRun()?.runId !== plan.runId || task?.version !== plan.taskVersion || task?.requirementHash !== plan.requirementHash) {
        throw Error('The current run or frozen task changed while preparing the optimization.');
      }
      const source = confined(root,'admitted-input');
      const tag = 'dsh-'+Date.now()+'-'+crypto.randomBytes(3).toString('hex');
      const begin = {...active.run.begin,tag,attempts:plan.direct ? 1 : budget.remaining,
        autopilot_actions:budget.policy.autopilot_actions,taskCost:costConfig(session.taskDir,task),
        ...(plan.direct ? {model_supervised:false} : {}),
        handoff_source:active.run.tag,recovery_checkpoint:checkpoint,
        optimization_experiment:{request_id:plan.revision,baseline_attempt:plan.attempt,changes:plan.changes,reason:plan.reason,
          ...(plan.direct ? {operator_direct:true} : {}),
          checkpoint_sha256:plan.checkpoint?.sha256 ?? null},
        harness:{...active.run.begin.harness,optimization:true,supersedes:null,rerun_of:active.run.tag,rerun_reason:plan.reason,recovery_reason:null}};
      await confirmPhysicalRerun(ctx, exec, session, task, {tag, request:plan.revision, changes:plan.changes, reason:plan.reason});
      const started = await runPort(session).startRun({tag,begin,projectFolder:session.projectOrThrow().root,designInputDir:source,
        stage:{enabled:true,sourceDir:source},signal:exec.signal});
      bindTag(session,tag);
      remember(session.taskDir,{kind:'implementation',run:tag,
        text:plan.reason,evidence:[{path:'attempt-01/attempt-change.json',run:tag}]});
      scheduleClientStateRefresh({workspace:store.workspace});
      if (plan.direct) return {started:true,...started,...await autopilot(session,started.runId,exec.signal)};
      return {started:true,...started};
    } finally {fs.rmSync(claim,{force:true});}
  });

  register({
    name: 'eda_power',
    description: 'Measure standalone post-route power after signoff. Built-in ORFS simulates the finalized gate netlist and annotates VCD activity in OpenSTA. For complete physical acceptance eda_verify includes this measurement when missing.',
  }, async (_args, {exec, session}) => sendRunRequest(session, requireLiveRun(session).runId, 'power', {}, {signal: exec.signal}));

  register({
    name: 'eda_verify',
    description: 'Run the independent verifier on the current artifacts. Requires all stages and the current signoff review. The verdict comes from the pinned verifier process, never from model text.',
  }, async (_args, {exec, session}) => {
    const active = requireLiveRun(session);
    // Capture the real current attempt before the verdict makes the run terminal.
    let preState = null;
    try { preState = await sendRunRequest(session, active.runId, 'state', {}, {signal: exec.signal, timeoutMs: 120000}); } catch {}
    const result = await sendRunRequest(session, active.runId, 'verify', {}, {signal: exec.signal});
    if(result.running||result.blocked)return result;
    if (session.task()) {
      let evidence = [];
      const attempt = Number.isInteger(result?.attempt) ? result.attempt : (Number.isInteger(preState?.attempt) ? preState.attempt : null);
      if (attempt) {
        try {
          const relative = `attempt-${String(attempt).padStart(2, '0')}/verdict.json`;
          const read = engineEvidenceRead(store.workspace, active.run.tag, relative);
          evidence = [{run: active.run.tag, path: relative, sha256: read.sha256}];
        } catch {}
      }
      // The task vault requires evidence references; a missing verifier report
      // is recorded in the tool result, not papered over with an empty record.
      if (evidence.length) {
        remember(session.taskDir, {
          kind: 'result', run: active.run.tag,
          text: result?.passed ? 'Independent acceptance passed' : 'Independent acceptance failed',
          evidence, result: {passed: result?.passed === true, problems: result?.problems ?? null},
        });
      } else {
        store.log(`[flow] verify evidence missing for ${active.run.tag}; task memory record skipped`);
      }
    }
    log(`[flow] verify session=${session.sessionId} run=${active.runId} passed=${result?.passed === true}`);
    return result;
  });

  register({
    name: 'eda_reverify',
    description: 'Reverify the current attempt of a registered run with the pinned verifier. Refresh verdict.json, summary.json, status.json and desktop-status.json atomically from one verdict. Preserve RTL, configuration and layout inputs. Requires run_id, task confirmation and project ownership.',
    parameters: {run_id: {type: 'string', required: true}},
  }, async (args, {exec, session}) => {
    let recovered;
    try {
      recovered = runPort(session).readRun(args.run_id);
    } catch (error) {
      // Classic engine runs predate the detached supervisor and are identified
      // by their bound tag. They remain eligible only when this Session owns
      // that tag; never turn an arbitrary filesystem tag into a reverify API.
      const tag = String(args.run_id || '');
      if (!ownedTags(session).has(tag)) throw error;
      recovered = {runId: tag, run: {tag}, state: {tag}};
    }
    const tag = recovered.run?.tag || recovered.state?.tag;
    if (!tag) throw Error('Missing frozen tag for reverification');
    if(recovered.run?.begin?.model_supervised){
      const response=await sendRunRequest(session,recovered.runId,'verify',{}, {signal:exec.signal});
      return {...response,runId:recovered.runId,requires_model_review:true};
    }
    const job = engineRunDir(store.workspace, tag);
    const status = readJson(path.join(job, 'status.json'), {});
    const attempts = fs.existsSync(job)
      ? fs.readdirSync(job).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
      : [];
    const attempt = attempts.at(-1) || (Number.isInteger(status.attempt) ? `attempt-${String(status.attempt).padStart(2, '0')}` : null);
    if (!attempt || !fs.existsSync(path.join(job, attempt, 'input'))) throw Error('Missing frozen inputs for reverification');
    const snapshot = recovered.run?.engineSnapshot;
    const pinned=recovered.run?.begin?.flowProfile?.toolchain?.lock ??
      readJson(path.join(snapshot??engineDirectory(store.workspace),'orfs-lock.json'));
    const manifest=readJson(path.join(job,'manifest.json'));
    if (!pinned?.image || manifest?.image!==pinned.image ||
        (manifest.tool_identity?.image_id && manifest.tool_identity.image_id!==pinned.image_id) ||
        (manifest.pins?.simulation_image_id && manifest.pins.simulation_image_id!==pinned.simulation_image_id))
      throw Error('Historical run belongs to a different ORFS toolchain.');
    const script = await linuxPath(snapshot ? path.join(snapshot,'verify.py') :
      path.join(engineDirectory(store.workspace), 'verify.py'), session.provider.distro);
    const work = await linuxPath(path.join(job, attempt), session.provider.distro);
    const verdictFile=path.join(job,attempt,'verdict.json');
    const previousId=readJson(verdictFile,null)?.acceptance_id;
    const cancelFile=path.join(session.traceDir,'reverify-'+crypto.randomUUID()+'.cancel');
    const runner=await linuxPath(path.join(engineDirectory(store.workspace), 'cooperative_runner.py'),session.provider.distro);
    const command=await costCommandArgs(session,'delivery',orfsCommandArgs(recovered.run?.begin?.flowProfile??manifest.flowProfile,
      ['python3',runner,await linuxPath(cancelFile,session.provider.distro),'python3',script,'--work',work,'--reverify']));
    const timeout=manifest.timeout_per_stage;
    const physical=(readJson(path.join(job,attempt,'input/task-requirements.json'))?.verificationPolicy ??
      readJson(path.join(job,attempt,'input/implementation-policy.json'))?.verificationPolicy)==='physical-signoff';
    const timeoutMs=physical
      ? (Number.isInteger(timeout) && timeout>=30 && timeout<=86400 ? timeout+90 : 900)*1000
      : undefined;
    const execution = await runVerifierCommand(environmentCommand(command, session.provider.distro), {signal: exec.signal,timeoutMs,onCancel:()=>fs.writeFileSync(cancelFile,'cancel')});
    const verdict = readJson(verdictFile, null);
    if (execution.returncode===2 && execution.stderr.includes('Identical failed signoff already recorded'))
      return {blocked:true,failure_category:'identical_signoff_already_recorded',runId:recovered.runId,tag,attempt,
        acceptance_id:verdict?.acceptance_id,next_action:{name:'eda_evidence',arguments:{run:recovered.runId}}};
    if (!verdict?.acceptance_id || verdict.acceptance_id===previousId || execution.returncode!==(verdict.passed===true?0:1))
      throw Error(`Reverification did not produce a fresh verdict consistent with exit ${execution.returncode}`);
    scheduleClientStateRefresh(store.workspace);
    return {
      runId: recovered.runId,
      tag,
      attempt,
      passed: authoritativePassed(verdict, null),
      result_status: verdict.result_status || null,
      acceptance_id: verdict.acceptance_id || null,
      verifier_exit: execution.returncode,
      supplemental_acceptance: verdict.supplemental_acceptance,
      physical_checks: verdict.physical_checks,
      electrical_checks: verdict.electrical_checks,
      output: execution.stdout,
      diagnostics: execution.stderr,
      instruction: 'All four records use the same acceptance_id. The workbench uses verdict.json.result_status for this attempt.',
    };
  });

  register({
    name: 'eda_recover',
    timeoutMs: 30*60*1000,
    description: 'Read durable run recovery status. Use resume:true to restore an idle-released worker or continue a stopped or interrupted supervised physical run from a verified checkpoint. Select any compatible sealed ORFS substep with checkpoint_stage. Omit it to resume the latest sealed boundary. After memory exhaustion, swap_mib requests a per-run upper bound from existing host swap.',
    parameters:{run:{type:'string'},resume:{type:'boolean'},checkpoint_stage:{type:'string',description:'Use a sealed stage or a compatible substep listed by eda_repair_policy.'},
      baseline_attempt:{type:'number',description:'Use an earlier attempt from this run after reviewing its implementation failure'},
      swap_mib:{type:'number',description:'An integer from 0 to 32768 MiB'}},
  }, async (args, {session,exec}) => {
    if(args.resume===true){
      const task=session.task();
      if(!task || task.requirementsStatus!=='confirmed')throw Error('Task confirmation required');
      const active=args.run?runPort(session).readRun(args.run):runPort(session).currentRun();
      if(!active)throw Error('No owned run to restore');
      if(args.checkpoint_stage !== undefined &&
          !(active.run.begin?.flowProfile?.adapters ? flowStages : orfsCheckpointOrder()).includes(args.checkpoint_stage))
        throw Error('Unknown checkpoint for this flow');
      if(active.state?.closeReason==='ssh-detached' && canResumeRun(active)){
        const result=await resumeRun(session,active.runId,{signal:exec.signal});
        return {resumed:true,reattaching:true,run:flowState(result)};
      }
      const previousState=active.state?.engineState;
      const reviewedFailure=previousState?.reviewed?.includes('failure');
      const earlierAttempt=args.baseline_attempt!==undefined;
      const interruptedExecutor=active.status==='interrupted' && !active.live &&
        active.state?.terminationCategory==='executor_failure';
      if(active.status==='cancelled' || interruptedExecutor || previousState?.failed===true || earlierAttempt){
        const prior=active.run;
        const current=runPort(session).currentRun();
        const sourceAttempt=args.baseline_attempt??previousState?.attempt;
        const retryOriginalGlobalRoute=args.checkpoint_stage==='global_route' &&
          current?.run?.begin?.harness?.supersedes===prior.tag &&
          current.run.begin.recovery_checkpoint?.checkpoint_stage==='global_route' &&
          current.run.begin.recovery_checkpoint.baseline_attempt===sourceAttempt &&
          current.state?.engineState?.current_verdict?.passed!==true &&
          (['cancelled','closed','interrupted','failed'].includes(current.status) ||
            (current.status==='idle' && current.state?.engineState?.failed===true));
        if((current?.runId!==active.runId && !retryOriginalGlobalRoute) || prior.taskId!==task.id ||
            prior.taskVersion!==task.version || !prior.begin?.model_supervised ||
            prior.begin.verificationPolicy!==PHYSICAL_POLICY)
          throw Error('Checkpoint recovery requires the current stopped run and unchanged physical task');
        if(active.status==='running' || active.status==='cancelling')
          throw Error('Wait for the active stage to finish');
        if((previousState?.failed || earlierAttempt) && !reviewedFailure)
          throw Error('Review the implementation failure before restarting');
        if(args.swap_mib!==undefined && (!Number.isInteger(args.swap_mib) || args.swap_mib<0 || args.swap_mib>32768))
          throw Error('swap_mib must be an integer between 0 and 32768');
        const job=engineRunDir(store.workspace,prior.tag);
        const ordinal=args.baseline_attempt??previousState?.attempt;
        if(!Number.isInteger(ordinal) || ordinal<1 || ordinal>previousState?.attempt)
          throw Error('Previous attempt unavailable');
        const attempt=path.join(job,'attempt-'+String(ordinal).padStart(2,'0'));
        if(earlierAttempt && ordinal!==previousState.attempt){
          const review=readJson(path.join(attempt,'harness-review-failure.json'),null);
          if(review?.phase!=='failure' || !['model','external-api'].includes(review.source))
            throw Error('The selected baseline has no supervised failure review');
        }
        const scripted=!isBuiltinOrfs(prior.begin.flowProfile?.id);
        const checkpointOrder=scripted?flowStages:orfsCheckpointOrder();
        const candidates=scripted?[...flowStages].reverse():checkpointOrder.filter(key=>prior.begin.flowSchema===flowSchema || checkpointOrder.indexOf(key)<=checkpointOrder.indexOf('global_route')).reverse();
        let checkpoint=args.checkpoint_stage??candidates.find(stage=>fs.existsSync(path.join(attempt,'checkpoints',stage+'.json')));
        if (!scripted && active.status==='cancelled' && ordinal===previousState.attempt &&
            (!checkpoint || checkpoint==='cts') && !fs.existsSync(path.join(attempt,'checkpoints','cts.json')) &&
            await sealReusedCts(job, ordinal)) checkpoint='cts';
        if(scripted && checkpoint && candidates.includes(checkpoint)){
          const inspected=await inspectCheckpoints(store.workspace,session.provider.distro,prior.begin.flowProfile,job,ordinal,checkpoint);
          if(!inspected.latest || args.checkpoint_stage && inspected.latest!==checkpoint)return {resumed:false,blocked:true,failure_category:'checkpoint_incompatible',...inspected,next_actions:['eda_recover','eda_repair_policy']};
          checkpoint=inspected.latest;
          const nextStage=flowStages[flowStages.indexOf(checkpoint)+1]??'verify';
          const budget=executionSummary(session,active,{name:nextStage},store.limits.timeout).budget;
          if(budget.effectiveSeconds<budget.minimumSeconds)return {resumed:false,blocked:true,failure_category:'insufficient_stage_budget',checkpoint,budget,next_actions:['task_budget']};
        }
        const publishedGlobalRoute=checkpoint==='global_route' &&
          ['5_2_route','5_3_fillcell'].includes(readJson(path.join(attempt,'route-execution.json'),{})?.failure_diagnosis?.substage) &&
          fs.existsSync(path.join(attempt,'stages','05-routing','manifest.json'));
        if(!candidates.includes(checkpoint) || (!publishedGlobalRoute && !fs.existsSync(path.join(attempt,'checkpoints',checkpoint+'.json'))))
          throw Error('No sealed checkpoint for this boundary');
        const jobs=[...ownedTags(session)].map(tag=>engineRunDir(store.workspace,tag));
        const budget=attemptBudget(task,session.taskDir,jobs);
        if(!budget.remaining)return {resumed:false,blocked:true,failure_category:'budget_exhausted',budget};
        const requiredMiB=prior.begin.harness?.resource_admission?.requiredMiB??8192;
        const admission=prior.begin.flowProfile?.runtime==='ssh'?await sshResources(prior.begin.flowProfile.sshTarget,requiredMiB):scripted?await adapterMemory(requiredMiB,{flow:prior.begin.flowProfile,session,probe:probeResources,signal:exec.signal}):await probeResources(session,{minimum_memory_mib:requiredMiB},exec.signal);
        if(admission.admission?.ready!==true)return {resumed:false,blocked:true,failure_category:'resource_admission',admission};
        const tag='dsh-'+Date.now()+'-'+crypto.randomBytes(3).toString('hex');
        const source=path.join(job,'admitted-input');
        const resourceAdmission={...prior.begin.harness?.resource_admission,observed:admission.admission};
        if(args.swap_mib!==undefined)resourceAdmission.swap_limit_mib=args.swap_mib;
        const begin={...prior.begin,handoff_source:null,tag,attempts:budget.remaining,
          autopilot_actions:budget.policy.autopilot_actions,taskCost:costConfig(session.taskDir,task),
          recovery_checkpoint:{baseline_attempt:ordinal,checkpoint_stage:checkpoint},
          harness:{...prior.begin.harness,supersedes:prior.tag,rerun_of:null,rerun_reason:null,
            recovery_reason:'Continue from the sealed checkpoint',
            resource_admission:resourceAdmission}};
        await confirmPhysicalRerun(ctx, exec, session, task, {tag, baseline:prior.tag, baselineAttempt:ordinal, checkpoint});
        if(active.live)await closeRun(session,active.runId,{signal:exec.signal});
        if(retryOriginalGlobalRoute && current.live)await closeRun(session,current.runId,{signal:exec.signal});
        const started=await runPort(session).startRun({tag,begin,projectFolder:prior.projectFolder,designInputDir:source,
          frozenEngineRunId:prior.engineSnapshot?active.runId:null,stage:{enabled:true,sourceDir:source},signal:exec.signal});
        bindTag(session,tag);
        return {resumed:true,runId:started.runId,tag,checkpoint,state:compactAdvanceResult(started.result??{},started.runId,tag).state,
          next_action:{name:'eda_review',arguments:{phase:scripted?checkpoint:checkpointReviewPhase(checkpoint,prior.begin.flowSchema)}}};
      }
      const result=await resumeRun(session,active.runId,{signal:exec.signal});
      return {attemptLedger:taskAttemptSummary(session,{limit:2}),resumed:!active.live && result.live,run:flowState(result)};
    }
    const attemptLedger=taskAttemptSummary(session,{limit:2});
    if(args.run)return {attemptLedger,run:flowState(runPort(session).readRun(args.run))};
    const recovered = [];
    try {
      for (const entry of fs.readdirSync(session.runsDir, {withFileTypes: true})) {
        if (!entry.isDirectory() || !/^run-/.test(entry.name)) continue;
        const run = recoverRun(session, entry.name);
        if (run) recovered.push({runId: entry.name, status: run.status, live: run.live});
      }
    } catch {}
    return {attemptLedger,runs: recovered, stateRoot: path.relative(store.workspace, session.runsDir).replaceAll('\\', '/')};
  });
}

export {MAX_TEXT};
