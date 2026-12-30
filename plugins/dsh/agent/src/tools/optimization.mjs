import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {supportsOptimization, implementationPlan, taskParameterLocks} from '../../../../../engine/runner/api/planning.mjs';
import {confined} from '../../../../../engine/runner/api/projects.mjs';
import {memory, remember} from '../../../../../engine/runner/api/tasks.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {confirmedFlow, flowCapabilities, isBuiltinOrfs} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {sendRunRequest, engineRunDir} from '../runs.mjs';
import {scheduleClientStateRefresh} from '../read-model.mjs';
import {runPort} from '../run-port.mjs';
import {adapterMemory, sshResources} from '../preflight.mjs';
import {apiOperationContext} from '../api-context.mjs';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {repairHypothesis} from '../repair-candidates.mjs';
import {previewOptimization, readOptimizationRequest} from '../optimization-plan.mjs';
import {costConfig} from '@chipgo/core/policy/cost-budget';
import {confirmPhysicalRerun} from '../adapters/questions.mjs';

import {ownedTags, bindTag, requireLiveRun} from './support.mjs';

// Free-form diagnoses carry no evidence or quantitative claims. Preserve them
// as the repair reason without fabricating a structured comparison record.
export function normalizeRestart(args) {
  const {evidence_ids:ids,evidence_refs:refs,hypothesis:input}=args;
  const nestedRefs=input?.evidence_refs;
  if (input!=null && (ids!=null || refs!=null || nestedRefs!=null)) {
    const hypothesis=typeof input==='string' ? {cause:input} : {...input};
    const aliases=[nestedRefs,ids,refs];
    if ([hypothesis.evidence_ids,...aliases].some(group=>group!=null && !Array.isArray(group)))
      throw Error('Invalid hypothesis evidence_ids: use an array of ev1 IDs or attempt-relative paths');
    if (!hypothesis.evidence_ids?.length)
      hypothesis.evidence_ids=[...new Set(aliases.flatMap(group=>group ?? []))];
    delete hypothesis.evidence_refs;
    const normalized={...args,hypothesis};
    delete normalized.evidence_ids;
    delete normalized.evidence_refs;
    return normalized;
  }
  if (typeof args.hypothesis !== 'string' || args.comparison != null) return args;
  const note=args.hypothesis.trim();
  if (!note || note.length>1600) throw Error('Invalid hypothesis text');
  const {hypothesis, ...rest}=args;
  const reason=[...new Set([args.reason?.trim(),note].filter(Boolean))].join('\n');
  if (reason.length>2400) throw Error('Keep the combined repair reason and hypothesis within 2400 characters');
  return {...rest,reason};
}

export function registerOptimization({ctx, store, probeResources, register, beginRun, autopilot}) {
  register({
    name: 'eda_restart',
    description: 'Review the failure with eda_review first. Supply reason and exactly one of changes (parameter patch) or design (edited files). Use checkpoint for ordinary retries. Each subsequent stage requires a fresh model decision. Use eda_repair_policy for supported controls and rollback points.',
    timeoutMs:24*3600*1000,
    parameters: {evidence_ids:{type:'array',items:{type:'string'},description:'Fallback for hypothesis.evidence_ids.'},
      evidence_refs:{type:'array',items:{type:'string'},description:'Current-run attempt paths or ev1 IDs.'},candidate_id:{type:'string',description:'Evidence-backed candidate from eda_repair_policy.'},changes: {type: 'json'}, design:{type:'json',description:'Re-admit repaired files using the same design schema as eda_begin.'},reason: {type: 'string'},
      checkpoint:{type:'json',description:'Choose {baseline_attempt,checkpoint_stage} from eda_repair_policy choices. Explain why this point is safe in reason. Earlier compatible points are allowed. Use with design for changed Tcl files, changes for parameters.'},
      expected_config:{type:'json',description:'Only for design re-admission.'},timeout:{type:'number',description:'New timeout for design re-admission; a changes retry inherits its run timeout.'},autonomous:{type:'boolean',description:'Legacy compatibility only. Supervised runs return for model review after creating an attempt.'},
      hypothesis:{type:'json',description:'Optional. Ordinary repairs can use a plain text reason alone or {cause,evidence_ids:["attempt-01/verdict.json"]} with a real current-run path. For quantitative claims include side_effects and falsify. For quantified benefit, comparison or transfer, provide expected:{metric,min_gain>0} and guardrails:[{metric,max_regression}]. Optionally transfer_from:{evidence_id,attempt} for a controlled test of another owned run hypothesis. Metrics: setupNs, holdNs, slewViolations, capViolations.'},
      comparison:{type:'json',description:'{baseline_attempt,checkpoint_stage} for 1–3 changes from a sealed compatible baseline. Requires hypothesis.'}},
  }, restartImplementation);
  async function restartImplementation(raw, context) {
    try {
      return await applyRestart(normalizeRestart(raw), context);
    } catch (error) {
      if (/^Read the report and call eda_review/.test(error.message))
        return {started:false,blocked:true,failure_category:'failure_review_required',
          next_action:{name:'eda_review',arguments:{phase:'failure'}},instruction:error.message};
      if (error.message.includes('TCL_PREFLIGHT:'))
        return {started:false,blocked:true,failure_category:'tcl_preflight_failed',attempt_consumed:false,
          error:error.message,next_actions:['project_edit','eda_restart(design, reason, checkpoint)']};
      if (/^(Provide 1–6 supporting evidence IDs|Invalid hypothesis |Use a supported metric|Guardrails require|Controlled comparison requires)/.test(error.message))
        return {started:false,blocked:true,failure_category:'invalid_repair_hypothesis',error:error.message,
          next_action:{name:'eda_evidence',arguments:{}},
          instruction:'For a normal retry use reason and omit hypothesis. Comparisons need evidence_ids, cause, side_effects, falsify, expected and guardrails.'};
      throw error;
    }
  }
  async function applyRestart(args, {exec, session}) {
    if(args.checkpoint!=null && args.comparison!=null)
      return {blocked:true,failure_category:'ambiguous_recovery',next_action:{name:'eda_restart',arguments:{checkpoint:args.checkpoint,changes:args.changes,reason:args.reason}},instruction:'Use checkpoint for a patch to the current configuration; comparison is for a baseline-controlled experiment.'};
    if(args.design!==undefined){
      if(args.changes!==undefined || args.comparison!==undefined || args.candidate_id!==undefined)
        return {started:false,blocked:true,failure_category:'ambiguous_recovery',
          instruction:'Choose design for edited files or changes for a parameter patch. To combine both, edit the project config and supply design with expected_config assertions.',
          next_actions:['eda_restart(design, reason)','eda_restart(changes, reason)']};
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
}
