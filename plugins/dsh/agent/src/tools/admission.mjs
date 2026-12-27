import harnessPackage from '@deepseek-ai/dsh/package.json' with {type:'json'};
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {taskAcceptance, remember, enforceRequirements, admitRtlRevision, prepareSdc, SDC_OPTIONS_DESCRIPTION, constraintRecovery} from '../../../../../engine/runner/api/tasks.mjs';
import {confined, digest, prepareDesign, resolveDesignPaths, publishNewRtl} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY, normalizeBeginArguments, runVerificationPolicy, FINAL_POLICY, PROGRESS_POLICY, PROGRESS_SETTINGS, isRenewable} from '@chipgo/core/policy/verification-policy';
import {confirmedFlow, flowSchema, isBuiltinOrfs, orfsCommandArgs, orfsProfileForPdk, replacementBudget, environmentCommand, linuxPath, runVerifierCommand} from '../../../../../engine/runner/api/execution.mjs';
import {DEFAULT_PDK, PDK_PLATFORMS, platformId} from '../../../../../engine/runner/platforms.mjs';
import {checkDesignAdmission} from '@chipgo/core/policy/admission-checks';
import {implementationIntent, orfsCheckpointOrder, projectCheckpointEdits, recoveryConfigFromRun, taskParameterLocks} from '../../../../../engine/runner/api/evidence.mjs';
import {unchangedVerificationStop} from '../verification-recovery.mjs';
import {readJson, atomicJsonWrite} from '../state.mjs';
import {sendRunRequest, closeRun, engineRunDir} from '../runs.mjs';
import {attemptVerdictForTag} from '../read-model.mjs';
import {runPort} from '../run-port.mjs';
import {writePreflight, adapterMemory, sshResources, runOrfsSshDiagnostic} from '../preflight.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {attemptBudget, DEFAULT_STAGE_TIMEOUT_SECONDS} from '@chipgo/core/policy/execution-policy';
import {evidenceReference} from '../session-evidence.mjs';
import {costConfig, costDirectory, recordCost} from '@chipgo/core/policy/cost-budget';
import {confirmPhysicalRerun, executionSummary, select} from '../tool-registration.mjs';

import {ownedTags, bindTag, taskOf, sessionFlow} from './support.mjs';

export function registerAdmission({ctx, store, pluginSha, admissionWorkload, probeResources, acceptancePreflight, drivingPinProbe, log, register, autopilot}) {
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

  return beginRun;
}
