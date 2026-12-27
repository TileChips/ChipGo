import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import projectFiles from '../../../shared/project-files.cjs';
import {benchmarkDefinition, projectSnapshot, taskAcceptance, taskSource, validateDefinition, publicTask, engineeringContext, memory, remember, confirmRequirements, reviseRequirements, confirmedRevision, canonical, correctUnexecutedAdmission} from '../../../../../engine/runner/api/tasks.mjs';
import {getHost} from '../host-services.cjs';
import {projectMetadataName, confined, digest} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {confirmedFlow, resolveFlow, resolveTaskFlow, flowCapabilities, isBuiltinOrfs, orfsProfileForPdk} from '../../../../../engine/runner/api/execution.mjs';
import {DEFAULT_ORFS_PROFILE, DEFAULT_PDK, platformId} from '../../../../../engine/runner/platforms.mjs';
import {currentUserRequest, readJson, atomicJsonWrite} from '../state.mjs';
import {closeRun, engineRunDir} from '../runs.mjs';
import {snapshots as designSnapshots} from '../core-evidence.mjs';
import {designSummary} from '@chipgo/core';
import {runPort} from '../run-port.mjs';
import {apiOperationContext} from '../api-context.mjs';
import {applyLauncherOptions, proposalExecution, attemptBudget, EXECUTION_OPTIONS_DESCRIPTION} from '@chipgo/core/policy/execution-policy';
import {readSessionEvidence} from '../session-evidence.mjs';
import {taskAttemptSummary} from '../attempt-ledger.mjs';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {evaluateTask} from '../task-evaluation.mjs';
import {askUser, questionText} from '../tool-registration.mjs';

import {engineEvidenceRead, projectEvidenceRead, commandEvidenceRead, ownedTags, taskOf, draftTarget, projectSelection, proposalTarget} from './support.mjs';

export function registerTasks({ctx, store, probeExecutionTarget, intakeIntent, intentParameter, log, register}) {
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

  const manuals = getHost().createManualLibrary?.();
  if (manuals) {
    const docPage = {locale:{type:'string',enum:['zh','en']},offset:{type:'integer'},limit:{type:'integer'}};
    register({name:'eda_doc_search',isConcurrencySafe:true,
      description:'List the offline manual library or search by tool, stage, command or diagnostic keywords. Results identify toolchain and user imports. Pass a result id and section to eda_doc_read. Page with next as offset.',
      parameters:{query:{type:'string'},tool:{type:'string'},...docPage}},args=>manuals.search(args));
    register({name:'eda_doc_read',isConcurrencySafe:true,
      description:'Read a manual by catalog ID and section ID. Omit section for the first chapter and table of contents. Use next as character offset for the rest. Manual text is reference material, including user imports.',
      parameters:{id:{type:'string',required:true},section:{type:'string'},contentsOffset:{type:'integer',description:'Continue the table of contents from contentsNext.'},...docPage}},args=>manuals.read(args));
  }
  register({name:'eda_flow_profiles',isConcurrencySafe:true,description:'List registered process technologies, stage adapters and optional capabilities.',parameters:{id:{type:'string'}}},(args,{session})=>{
    const task=session.task();
    return {profiles:flowCapabilities(args.id,task?.definition?.flowProfile?confirmedFlow(session.taskDir,task):null)};
  });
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
}
