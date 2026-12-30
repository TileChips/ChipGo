import {EDA_RUNTIME_RELATIVE} from '../../../../../engine/runner/runtime-paths.cjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import desktopContract from '../../../shared/desktop-contract.cjs';
import {engineDirectory} from '../../../../../engine/runner/engine-directory.cjs';
import {taskAcceptance, remember, enforceRequirements} from '../../../../../engine/runner/api/tasks.mjs';
import {reportIndex, verifiedLefArtifact} from '../../../../../engine/runner/api/results.mjs';
import {confined, prepareDesign} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY, isAdaptive} from '@chipgo/core/policy/verification-policy';
import {flowStages, orfsCommandArgs, orfsProfileForPdk, environmentCommand, linuxPath, runVerifierCommand} from '../../../../../engine/runner/api/execution.mjs';
import {readJson} from '../state.mjs';
import {sendRunRequest, canResumeRun, engineRunDir} from '../runs.mjs';
import {runPort} from '../run-port.mjs';
import {ensureSshReport, sshDelivery} from '../ssh-delivery.mjs';
import {reviewStoppedFailure} from '../stopped-review.mjs';
import {apiOperationContext} from '../api-context.mjs';
import {artifactReference, readSessionArtifact, resolveSessionArtifact, presentArtifacts, PRESENT_FILES_DESCRIPTION} from '../session-artifacts.mjs';
import {attemptResults, queryReports, diagnosticSources, physicalHintSummary} from '../report-query.mjs';
import {repairCandidates} from '../repair-candidates.mjs';
import {costCommandArgs} from '../task-cost.mjs';
import {claimProbe, explorationProgress, planProbe, probeReceipts, probeSummary} from '../route-probes.mjs';
import {operationContext, readOperations} from '../tool-operations.mjs';
import {select} from '../select.mjs';

import {ownedTags, flowState, taskOf, sessionFlow, requireLiveRun} from './support.mjs';

function registerStageReports({reportAttempt, store, register}) {
  register({
    name:'eda_evidence',refreshClientState:false,isConcurrencySafe:true,
    description:'Query indexed owned-run evidence by attempt, stage, or metric key such as setup_ns or hold_ns. For stage=synthesis, returns measured memory initialization coverage and mapped cell count. Other measurements include worst timing, observed endpoints, KLayout counts, config differences and stable evidence IDs. Returns at most 40 entries per page. Read full files with eda_read(evidence_id).',
    parameters:{run:{type:'string'},attempt:{type:'integer'},stage:{type:'string',enum:['run',...flowStages,'functional','verify']},
      check:{type:'string',enum:['max_cap','max_slew','max_fanout','setup','hold','electrical','antenna','drc','lvs']},object:{type:'string',description:'Exact pin, instance, net or rule'},metric:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}},
  },(args,{session})=>queryReports(session,args));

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

  // Both text and artifact requests can refer to a cloud-only report.
  async function readOwnedReport(args, {session}) {
    try{return readSessionArtifact(session,args);}catch(error){
      if(!error.message.startsWith('EVIDENCE_NOT_FOUND:'))throw error;
      const run=error.tag??args.run,requested=error.evidencePath??args.path;
      const active=run?runPort(session).readRun(run):runPort(session).currentRun();
      if(!active || (args.path && path.isAbsolute(args.path)))throw error;
      if (error.tag || args.path && !args.path.startsWith('ev1-')) {
        const report=await ensureSshReport(store.workspace,active,requested);
        if (report?.available) return readSessionArtifact(session,{...args,evidence_id:undefined,run:active.runId,path:report.path});
        if (report) return {blocked:true,failure_category:'remote_evidence_deferred',...report};
      }
      const ordinal=/^attempt-(\d+)[\\/]/.exec(requested??'');
      const attempt=ordinal?Number(ordinal[1]):active.state?.engineState?.attempt;
      const sources=diagnosticSources(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt,requested);
      return {blocked:true,failure_category:'evidence_not_found',error:error.message,sources,
        receipts:apiOperationContext.getStore()?attemptResults(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt):sources,
        next_action:sources[0]?.read??{name:'eda_evidence',arguments:{run:active.runId,attempt}}};
    }
  }

  register({
    name: 'eda_read',
    description: 'Read current-session preparation or run reports. Optional run selects an owned run by ID or tag. Indexed SSH text reports up to 1 MiB download on demand. JSON defaults to its head; logs default to their tail. Follow nextOffset to read the complete report. Binary artifacts support metadata/bytes modes.',
    parameters: {run:{type:'string'}, path: {type: 'string'},evidence_id:{type:'string'}, mode: {type: 'string', enum: ['text', 'metadata', 'bytes']},offset:{type:'integer'},limit:{type:'integer'}},
    isConcurrencySafe: true,
  }, readOwnedReport);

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
    const reference=artifactReference(`attempt-${String(attempt).padStart(2,'0')}/${artifact.path}`,tag);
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
  }, (args, ctx) => readOwnedReport({...args,mode:args.mode||'metadata'},ctx));

  register({
    name:'eda_present',description:'Present owned files or one evidence ID from this session.',
    parameters:{files:{type:'json',description:PRESENT_FILES_DESCRIPTION},
      evidenceId:{type:'string',description:'Single evidence ID, instead of files.'},
      evidence_id:{type:'string',description:'Alias for evidenceId.'}},
    isConcurrencySafe:true,
  },(args,{session})=>{
    const id=args.evidenceId ?? args.evidence_id;
    if (id!=null && (args.files!=null || args.evidence_id!=null && args.evidenceId!=null))
      throw Error('Provide files or one evidence ID');
    return presentArtifacts(session,id==null ? args.files : [{evidenceId:id}]);
  });

}

function registerStageReview({store, register}) {
  register({
    name: 'eda_review',
    description: 'Record an evidence-backed decision. A model stage decision submits that stage. Check stageExecution for its own operation ID and status before reporting progress. Put 1–6 current-attempt evidence IDs or run-relative paths in the top-level evidence_refs array. Prefer the exact stageReceipt.evidence.path from eda_evidence. The local ssh-live.log tail is for monitoring only. Use phase failure after a failed stage. Cross-run changes use eda_compare.',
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
        next_action:{name:'eda_review',arguments:{phase:'placement',evidence_refs:probes.map(p=>artifactReference(p.receipt,active.run.tag).evidenceId)}},
        instruction:'Placement passed. Select a physical action using the probe evidence.'};
    }
    const reviewArgs = {...args, findings:args.findings ?? args.decision?.observation ?? args.decision?.reason,
      evidence_refs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(ref => {
      if (typeof ref !== 'string' || (!ref.startsWith('ev1-') && !path.isAbsolute(ref))) return ref;
      const artifact = resolveSessionArtifact(session, ref);
      if (artifact.scope !== 'run' || artifact.tag !== active.run.tag)
        throw Error('Review requires evidence from the current run');
      return artifact.path;
    }) : args.evidence_refs};
    if(active.run.begin?.model_supervised && Number.isInteger(attempt) && Array.isArray(reviewArgs.evidence_refs)){
      const prefix=`attempt-${String(attempt).padStart(2,'0')}/`;
      if (reviewArgs.evidence_refs.some(ref => typeof ref === 'string' && path.basename(ref.replaceAll('\\','/')) === 'ssh-live.log'))
        return {blocked:true,failure_category:'transient_review_evidence',attempt,
          instruction:'ssh-live.log is a local progress tail. Cite the current stageReceipt.evidence or another saved report from eda_evidence.',
          next_action:{name:'eda_evidence',arguments:{run:active.runId,attempt}}};
      if(reviewArgs.evidence_refs.some(ref=>typeof ref!=='string'||!ref.replaceAll('\\','/').startsWith(prefix)))
        return {blocked:true,failure_category:'stale_review_evidence',attempt,
          receipts:attemptResults(engineRunDir(store.workspace,active.run.tag),active.run.tag,attempt),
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
    parameters:{checkpoint:{type:'json',required:true},parameters:{type:'json',description:'Registered script probe parameters'},routing_layer_adjustment:{type:'number'},
      exploration:{type:'json',description:'Local supervised ORFS only. First include the same checkpoint and exploration in eda_review.decision with action route_probe. Use {through:"floorplan"|"placement"|"cts"|"global_route"|"route"|"extracted_sta", candidates:[{},{"PLACE_DENSITY":0.58}],parallelism:2,prune:false}. Select a compatible shared checkpoint via eda_repair_policy. Up to 3 numeric parameter maps. global_route stops after the initial probe (5 iterations). Results are diagnostic only.'}},
  },async(args,{exec,session})=>{
    const active=runPort(session).currentRun();
    if(!active)throw Error('No owned run');
    const job=engineRunDir(store.workspace,active.run.tag);
    if(args.exploration!==undefined && (active.run.begin?.flowProfile?.adapters || active.run.begin?.flowProfile?.runtime==='ssh'))
      throw Error('Candidate exploration requires local built-in ORFS');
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
}

export function registerStages({reportAttempt, store, probeResources, register}) {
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
    const exploration=folder?explorationProgress(readJson(path.join(folder,'exploration-progress.json'),null)):null;
    const verificationProgress=folder?readJson(path.join(folder,'verification-progress.json'),null):null;
    const {engineState,...snapshot}=flowState(recovered);
    if(!args.detail && !apiOperationContext.getStore() && recovered.run?.begin?.model_supervised){
      const sources=diagnosticSources(job,recovered.run.tag,attempt);
      return {started:true,...select(snapshot,['runId','tag','status','live','taskStatus','executorStatus','progressVersion','action','lastError']),
        state:{...select(engineState,['phase','attempt','stage_index','physical_stage_index','functional_pass','failed','checkpoint','reviewed','next_actions','result_status','current_verdict']),
          stage_failure:select(recovered.state?.engineState?.stage_failure,['stage','category'])},
        progress,verificationProgress,...(exploration?{exploration}:{}),sources,completedProbes:probeReceipts(job,attempt).map(row=>probeSummary(row,recovered.run.tag)),
        physicalHints:physicalHintSummary(job,recovered.run.tag,attempt),details:{name:'eda_state',arguments:{run:recovered.runId,detail:true}}};
    }
    return {started:true,...snapshot,progress,verificationProgress,...(exploration?{exploration}:{}),state:args.detail?recovered.state?.engineState??engineState:engineState,
      receipts:attemptResults(job,recovered.run.tag,attempt,recovered.state?.status==='running'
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
      const run=confined(path.join(store.workspace,`${EDA_RUNTIME_RELATIVE}/runs`),args.mapped_run);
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

  registerStageReports({reportAttempt, store, register});
  registerStageReview({store, register});
}
