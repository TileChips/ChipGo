import fs from 'node:fs';
import path from 'node:path';
import {canonical, memory} from '../../../../../engine/runner/api/tasks.mjs';
import {confirmedFlow, flowCapabilities, isBuiltinOrfs} from '../../../../../engine/runner/api/execution.mjs';
import {sendRunRequest, canResumeRun, engineRunDir} from '../runs.mjs';
import {runPort} from '../run-port.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {apiOperationContext} from '../api-context.mjs';
import {attemptBudget, recordPolicy, validateExecution} from '@chipgo/core/policy/execution-policy';
import {stageFindings, diagnosticSources, physicalHintSummary} from '../report-query.mjs';
import {
  projectCheckpointEdits,
  implementationPlan,
  orfsParameters,
  taskParameterLocks,
} from '../../../../../engine/runner/api/planning.mjs';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {deliveryOnly} from '../task-cost.mjs';
import {probeReceipts, probeSummary} from '../route-probes.mjs';
import {askUser, questionText} from '../adapters/questions.mjs';
import {select} from '../select.mjs';

import {ownedTags, flowState, requireLiveRun} from './support.mjs';

export function registerControl({ctx, store, register, autopilot}) {
  register({
    name:'eda_repair_policy',
    description:'Read task-wide repair policy and consumed attempts. After an execution or signoff failure, call with repair_changes:{} for measured repairs and checkpoints. Review strategy_change on consecutive failures before retrying. Review readmission_repair before a parameter retry. It requires a reviewed working-copy config edit and eda_restart(design, reason). Supply parameters (empty for the full catalog) to see supported values. GRT_CAP_MARGIN_PCT and GRT_SLEW_MARGIN_PCT are headroom: 25 targets 75% of the limit. Prefer ["*"] on the first buffer-isolation retry for each affected source class. For built-in ORFS, query MACRO_PLACEMENTS for exact macro locations and orientations or IO_PIN_GROUPS for pin groups on a die edge interval. Budget changes require user confirmation.',
    parameters:{design:{type:'json',description:'For ORFS, preview edited project Tcl and settings with {config:"orfs.json"}. Detects same-path changes. Use the same design in eda_restart.'},detail:{type:'boolean',description:'Include full engine state'},changes:{type:'json'},parameters:{type:'array',items:{type:'string'}},repair_changes:{type:'json',description:'Proposed implementation values or edited Tcl keys with project paths, including unchanged paths whose bytes changed. Inspect first_use and choices, then select a compatible baseline and checkpoint. Tcl edits require eda_restart(design, checkpoint, reason).'}},
  },async(args,{exec,session})=>{
    if (args.changes !== undefined && (args.parameters !== undefined || args.repair_changes !== undefined || args.design !== undefined))
      throw Error('Query parameters or update budgets in separate calls');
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
      if(plan.readmission_repair && task){
        const original=memory(session.taskDir).findLast(row=>row.kind==='implementation' &&
          row.run===active.run.tag && row.taskVersion===task.version)?.design;
        if(typeof original?.config==='string' && original.config)
          plan.readmission_repair.restart_after_review={name:'eda_restart',
            arguments:{design:{config:original.config},reason:plan.readmission_repair.reason}};
      }
      if(plan.exploration)plan.exploration={...plan.exploration,
        results:plan.exploration.results.map(row=>probeSummary(row,active.run.tag))};
      return {...before,...plan,...(args.design?{project_changes:args.repair_changes}:{}),...(!compact?{probe_receipts}:{}),...(compact?{state:select(options.state,['phase','attempt','next_actions','result_status']),
        checkpoint_options:{...select(options.checkpoint_options,['first_use','latest_allowed','readmission','recommended']),
          choices:options.checkpoint_options?.checkpoints?.map(row=>({...row.checkpoint,resume_step:row.resume_step}))??[]},
        candidate:options.candidate?{...options.candidate,rollback:select(options.candidate.rollback,['latest_allowed','recommended'])}:null}:{}),findings,
        physicalHints:physicalHintSummary(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),
        sources:diagnosticSources(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),completedProbes:probes,...(untried?{untriedAdjustments:untried}:{})};
    }
    if(args.parameters!==undefined){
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
    if(Object.hasOwn(args.changes,'require_power_workload'))return {changed:false,next_actions:['task_revise'],reason:'Workload requirements belong to the confirmed task version'};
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
}
