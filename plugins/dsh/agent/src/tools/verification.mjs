import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {remember} from '../../../../../engine/runner/api/tasks.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {flowSchema, flowStages, isBuiltinOrfs, orfsCommandArgs, environmentCommand, linuxPath, runVerifierCommand} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {canAutomaticallyReattach} from '../supervised-recovery.mjs';
import {sendRunRequest, closeRun, canResumeRun, resumeRun, engineRunDir, recoverRun} from '../runs.mjs';
import {scheduleClientStateRefresh} from '../read-model.mjs';
import {runPort} from '../run-port.mjs';
import {adapterMemory, sshResources, inspectCheckpoints} from '../preflight.mjs';
import {sealReusedCts} from '../reused-cts.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {orfsCheckpointOrder, checkpointReviewPhase} from '../../../../../engine/runner/api/planning.mjs';
import {taskAttemptSummary} from '../attempt-ledger.mjs';
import {costConfig} from '@chipgo/core/policy/cost-budget';
import {costCommandArgs} from '../task-cost.mjs';
import {confirmPhysicalRerun} from '../adapters/questions.mjs';
import {executionSummary} from '../services/execution-summary.mjs';
import {authoritativePassed} from '../../../shared/result-state.mjs';

import {readRunReport, ownedTags, bindTag, flowState, requireLiveRun} from './support.mjs';

async function reverifyRun(store, args, {exec, session}) {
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
      (manifest.pins?.image_id && manifest.pins.image_id!==pinned.image_id))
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
  const execution = await runVerifierCommand(environmentCommand(command, session.provider.distro, process.platform, process.env, {verificationRoot:snapshot}), {signal: exec.signal,timeoutMs,onCancel:()=>fs.writeFileSync(cancelFile,'cancel')});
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
    lvs_mode: verdict.lvs_mode ?? null,
    lvs_pass: verdict.lvs_pass ?? null,
    output: execution.stdout,
    diagnostics: execution.stderr,
    instruction: 'All four records use the same acceptance_id. The workbench uses verdict.json.result_status for this attempt.',
  };
}

function recoverySource(args, session, task, active, store) {
  const previousState=active.state?.engineState;
  const reviewedFailure=previousState?.reviewed?.includes('failure');
  const earlierAttempt=args.baseline_attempt!==undefined;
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
  return {prior, current, retryOriginalGlobalRoute, job, ordinal, attempt};
}

const automaticReattach = Symbol('automatic SSH reattachment');

async function recoverOwnedRuns({ctx, store, probeResources}, args, {session, exec}) {
  if(args.resume===true){
    const task=session.task();
    if(!task || task.requirementsStatus!=='confirmed')throw Error('Task confirmation required');
    const active=args.run?runPort(session).readRun(args.run):runPort(session).currentRun();
    if(!active)throw Error('No owned run to restore');
    // A concurrent manual restore or cancellation must never turn the observer's
    // reconciliation request into a new checkpoint run.
    if(exec[automaticReattach] && !canAutomaticallyReattach(session, active))
      throw Error('SSH action is no longer eligible for automatic reconciliation');
    if(args.checkpoint_stage !== undefined &&
        !(active.run.begin?.flowProfile?.adapters ? flowStages : orfsCheckpointOrder()).includes(args.checkpoint_stage))
      throw Error('Unknown checkpoint for this flow');
    if(active.state?.closeReason==='ssh-detached' && canResumeRun(active)){
      const result=await resumeRun(session,active.runId,{signal:exec.signal});
      // Launching the SSH supervisor does not confirm remote reconciliation.
      return {resumed:true,reattaching:true,detached:true,running:true,runId:active.runId,run:flowState(result),
        next_actions:['eda_status','eda_operation']};
    }
    const previousState=active.state?.engineState;
    const earlierAttempt=args.baseline_attempt!==undefined;
    const interruptedExecutor=active.status==='interrupted' && !active.live &&
      active.state?.terminationCategory==='executor_failure';
    if(active.status==='cancelled' || interruptedExecutor || previousState?.failed===true || earlierAttempt){
      const {prior, current, retryOriginalGlobalRoute, job, ordinal, attempt} =
              recoverySource(args, session, task, active, store);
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
}

export function registerVerification({ctx, store, probeResources, log, register}) {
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
      let verdictRefs = [];
      const attempt = Number.isInteger(result?.attempt) ? result.attempt : (Number.isInteger(preState?.attempt) ? preState.attempt : null);
      if (attempt) {
        try {
          const relative = `attempt-${String(attempt).padStart(2, '0')}/verdict.json`;
          const read = readRunReport(store.workspace, active.run.tag, relative);
          verdictRefs = [{run: active.run.tag, path: relative, sha256: read.sha256}];
        } catch {}
      }
      // The task vault requires evidence references; a missing verifier report
      // is recorded in the tool result, not papered over with an empty record.
      if (verdictRefs.length) {
        remember(session.taskDir, {
          kind: 'result', run: active.run.tag,
          text: result?.passed ? 'Independent acceptance passed' : 'Independent acceptance failed',
          evidence: verdictRefs, result: {passed: result?.passed === true, problems: result?.problems ?? null},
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
  }, (args, env) => reverifyRun(store, args, env));

  const recover = register({
    name: 'eda_recover',
    timeoutMs: 30*60*1000,
    description: 'Read durable run recovery status. Use resume:true to restore an idle-released worker or continue a stopped or interrupted supervised physical run from a verified checkpoint. Select any compatible sealed ORFS substep with checkpoint_stage. Omit it to resume the latest sealed boundary. After memory exhaustion, swap_mib requests a per-run upper bound from existing host swap.',
    parameters:{run:{type:'string'},resume:{type:'boolean'},checkpoint_stage:{type:'string',description:'Use a sealed stage or a compatible substep listed by eda_repair_policy.'},
      baseline_attempt:{type:'number',description:'Use an earlier attempt from this run after reviewing its implementation failure'},
      swap_mib:{type:'number',description:'An integer from 0 to 32768 MiB'}},
  }, (args, env) => recoverOwnedRuns({ctx, store, probeResources}, args, env));
  return (run,exec) => recover.execute({run,resume:true}, {...exec,name:'eda_recover',[automaticReattach]:true});
}
