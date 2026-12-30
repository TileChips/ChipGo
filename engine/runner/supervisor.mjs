import {backendFor} from './backends.cjs';
import {nativePython} from './environment-command.cjs';
import {engineDirectory} from './engine-directory.cjs';
// Detached durable supervisor for one EDA flow.
//
// This file is spawned as a separate Node/Electron-run-as-node process by
// runs.mjs with `detached: true, stdio: 'ignore'`; it owns the pinned
// `engine/chipgo_engine/harness_bridge.py` child for the whole flow and speaks a small
// append-only file protocol with any host process:
//
//   requests/<seq>-<id>.json -> execute -> responses/<id>.json
//
// Nothing lives only in the host's memory: heartbeat/state are persisted and a
// fresh host process reattaches by reading them. Cancellation is first-wins
// through control.json and is forwarded to the engine's own desktop-control.json
// (the engine worker stops containers and descendants before exiting).
import fs from 'node:fs';
import {runtimeRoot,verifyExecution} from './run-engine.mjs';
import path from 'node:path';
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {atomicJsonWrite, readJson, appendLog} from './state-files.mjs';
import {isRenewable} from '@chipgo/core/policy/verification-policy';
import {DEFAULT_REPAIR_POLICY} from '@chipgo/core/policy/execution-policy';
import {toolEnvironment, stageDirectory, linuxPath, environmentCommand} from './transport.mjs';
import {orfsCommandArgs} from './flow-profiles.mjs';
import {appendEvaluationEvent, cancelCategory, failureClass, reviewedStageKey} from './run-events.mjs';
import {artifactReference} from './report-index.mjs';

const configFile = process.argv[2];
if (!configFile) {
  process.stderr.write('usage: supervisor.mjs <config.json>\n');
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
for (const key of ['requestsDir', 'responsesDir']) fs.mkdirSync(cfg[key], {recursive: true});

const stateFile = cfg.stateFile;
const heartbeatFile = cfg.heartbeatFile;
let state = {
  schema: 1, runId: cfg.runId, tag: cfg.tag, status: 'starting',
  startedAt: new Date().toISOString(), actions: [], engineState: null,
  supervisorPid: process.pid, lastError: null,
  ...(readJson(stateFile, null) || {}),
};
if (['completed','failed','cancelled','closed','interrupted'].includes(state.status)) {
  appendLog(cfg.supervisorLog,'refusing to restart a terminal supervisor record: '+state.status);
  process.exit(0);
}
verifyExecution(cfg.workspace,path.dirname(configFile),readJson(cfg.runFile),cfg);
const runtime = runtimeRoot(cfg.workspace);
if (!Array.isArray(state.actions)) state.actions=[];
state.supervisorPid = process.pid;
state.status = 'starting';

let bridge = null;
let bridgeClosing = false;
let bridgeId = 0;
let pending = new Map();
let processed = new Set();
let busy = false;
let executionRequest=null;
let finalizing = false;
let finished = false;
let lastActivity = Date.now();
let heartbeatTimer = null;
let pollTimer = null;
let forceKillTimer = null;
let idleMs = Number.isFinite(Number(cfg.idleMs)) ? Number(cfg.idleMs) : 1800000;
let actionTimeoutMs = Number.isFinite(Number(cfg.actionTimeoutMs)) ? Number(cfg.actionTimeoutMs) : 4 * 3600 * 1000;
let cancelGraceMs = Number.isFinite(Number(cfg.cancelGraceMs)) ? Number(cfg.cancelGraceMs) : 12000;

function log(line) {
  appendLog(cfg.supervisorLog, line);
}

function saveState(patch = {}) {
  Object.assign(state, patch, {updatedAt: new Date().toISOString()});
  if (state.actions.length > 100) state.actions = state.actions.slice(-100);
  atomicJsonWrite(stateFile, state);
}

function writeHeartbeat() {
  try {
    atomicJsonWrite(heartbeatFile, {
      pid: process.pid, at: Date.now(), updatedAt: new Date().toISOString(),
      status: state.status, action: state.action ?? null, bridgePid: bridge?.process?.pid ?? null,
      identity: {supervisorPid: process.pid, bridgePid: bridge?.process?.pid ?? null,
        runId: cfg.runId, tag: state.tag || cfg.tag, childAlive: bridge?.process ? !bridge.process.killed : false},
    });
  } catch {}
}

function sanitizedEnv() {
  const env = {...toolEnvironment(), ELECTRON_RUN_AS_NODE: '1'};
  if (['native','ssh'].includes(cfg.begin.flowProfile?.runtime)) {
    for (const key of Object.keys(env))
      if (/^CHIPGO_(?:DOCKER_|EDA_IMAGE|EDA_PLATFORM|ENGINE_PYTHON)/.test(key)) delete env[key];
  }
  if(cfg.begin.flowProfile?.runtime==='ssh')env.CHIPGO_SSH_SUPERVISOR_PID=String(process.pid);
  return env;
}

function spawnBridge(exe, args, stdio) {
  return spawn(exe, args, {cwd: cfg.workspace, env: sanitizedEnv(), windowsHide: true, stdio, detached: false});
}

const registered = !!cfg.begin.flowProfile?.adapters;
const bridgePath = file => linuxPath(file, cfg.distro, {container:registered});

// Bridge command is a flat argv array: [exe, ...args].
async function bridgeCommand() {
  if (Array.isArray(cfg.bridgeCommand) && cfg.bridgeCommand.length) return cfg.bridgeCommand;
  const windowsScript = cfg.engineSnapshot ? path.join(cfg.engineSnapshot,'harness_bridge.py') :
    path.join(engineDirectory(cfg.workspace), 'harness_bridge.py');
  const backend = backendFor(cfg.begin.flowProfile);
  // The SSH transport and remote worker must come from the same pinned release.
  if(backend==='ssh' && !registered)
    return [nativePython(),'-X','utf8','-u',
      path.join(cfg.components ? cfg.engineSnapshot : engineDirectory(cfg.workspace),'orfs_ssh_bridge.py'),configFile,cfg.tag,path.dirname(windowsScript)];
  if(backend==='ssh' || cfg.begin.flowProfile?.runtime==='native')return [nativePython(),'-X','utf8','-u',windowsScript];
  const linuxScript = await bridgePath(windowsScript);
  const command = environmentCommand(orfsCommandArgs(cfg.begin.flowProfile,['python3','-u',linuxScript]), cfg.distro, process.platform,
    {...process.env,EDA_WORKSPACE:cfg.workspace}, {project:cfg.artifactProjectRoot,snapshot:cfg.engineSnapshot,registered});
  return [command.executable, ...command.args];
}

function startBridge() {
  if (bridge) return bridge.ready;
  bridge = {process: null, ready: null};
  log('spawning bridge');
  bridge.ready = (async () => {
    const command = Array.isArray(cfg.bridgeCommand) && cfg.bridgeCommand.length
      ? cfg.bridgeCommand
      : await bridgeCommand();
    const [commandExe, ...commandArgs] = command;
    const child = spawnBridge(commandExe, commandArgs, ['pipe', 'pipe', 'pipe']);
    bridge.process = child;
    bridgeId = 0;
    pending = new Map();
    const requests = pending;
    child.stdin.on('error', () => {});
    child.stderr.on('data', chunk => { try { fs.writeFileSync(cfg.bridgeLog, chunk, {flag: 'a'}); } catch {} });
    const lines = readline.createInterface({input: child.stdout});
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = requests.get(message.id);
      if (!waiter) return;
      requests.delete(message.id);
      message.error ? waiter.reject(Object.assign(Error(message.error),{code:'EDA_EXECUTION_FAILED',failureCategory:message.failureCategory})) : waiter.resolve(message.result);
    });
    child.once('error', error => {
      for (const waiter of requests.values()) waiter.reject(Error('EDA executor failed to start: ' + error.message));
      requests.clear();
      if (bridge?.process === child) bridge = null;
    });
    child.once('close', code => {
      for (const waiter of requests.values()) waiter.reject(Object.assign(Error('EDA executor exited: ' + code),{code:'EDA_EXECUTION_UNKNOWN'}));
      requests.clear();
      if (bridge?.process === child) bridge = null;
      if (finished || finalizing || bridgeClosing || bridgeCloseRequested) return;
      const control=readJson(cfg.controlFile,{});
      if(control?.action==='cancel' && !state.terminationCategory)saveState({cancelSource:control.source??'unknown',
        terminationCategory:cancelCategory(control.source)});
      if(cfg.begin.flowProfile?.runtime==='ssh'){
        const root=path.join(runtime,'runs',cfg.tag);
        const remote=readJson(path.join(root,'ssh-status.json'));
        const builtin=!cfg.begin.flowProfile.adapters;
        if(fs.existsSync(path.join(root,'ssh-resume.json')) && remote &&
            remote.state!=='cancel_confirmed' && (builtin || remote.state!=='finished')){
          saveState({resumeAvailable:true,closeReason:'ssh-detached'});
          finalize('interrupted','Remote job requires reconciliation');
          return;
        }
      }
      const status = state.terminationCategory==='executor_failure'?'failed':
        control?.action === 'cancel' || state.status === 'cancelling' ? 'cancelled' : 'failed';
      if(status==='failed' && !state.terminationCategory)saveState({terminationCategory:'executor_failure'});
      finalize(status, status === 'cancelled' ? 'Stopped by user' : 'EDA executor exited unexpectedly: ' + code);
    });
    return child;
  })();
  return bridge.ready;
}

async function bridgeRequest(action, args = {}, timeoutOverride = null) {
  await startBridge();
  if (!bridge || !bridge.process) throw Error('EDA executor did not start');
  const id = ++bridgeId;
  const timeoutMs = timeoutOverride ?? (action === 'begin' ? cfg.beginTimeoutMs : actionTimeoutMs);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const renewable = isRenewable(cfg.begin?.verificationPolicy) && ['advance','stage','verify'].includes(action);
    let deadline = started + timeoutMs;
    let timer;
    const remoteAction=cfg.begin?.flowProfile?.runtime==='ssh' && ['stage','advance','power','verify','restore','autopilot'].includes(action);
    const tick = () => {
      const now = Date.now();
      if (renewable) {
        const tag = state.tag || cfg.tag;
        const job = path.join(runtime,'runs',tag);
        const attempt = readJson(path.join(job,'status.json'),{})?.attempt;
        const progress = Number.isInteger(attempt) ? readJson(path.join(job,
          'attempt-'+String(attempt).padStart(2,'0'),'verification-progress.json'),{}) : {};
        if (progress?.tag===tag && progress.attempt===attempt && progress.request_id===String(id) &&
            progress.lease_id && !progress.status && ['formal_equivalence','gate_smoke','gate_regression'].includes(progress.stage) &&
            progress.expires_at_ms>now)
          deadline=Math.max(deadline,progress.expires_at_ms+35000);
      }
      // The remote monitor owns the stage deadline. A lost SSH reply to a
      // review, restart or state snapshot must not cancel the entire run.
      if(remoteAction)deadline=now+30000;
      else if(now>=deadline && cfg.begin?.flowProfile?.runtime==='ssh' &&
              !cfg.begin.flowProfile.adapters && !finalizing && state.status!=='cancelling'){
        const saved=readJson(path.join(runtime,'runs',cfg.tag,'ssh-resume.json'));
        const request=saved?.pending?.request;
        if(saved?.pending?.key && request?.id===id && request.action===action &&
           request.provenance?.request_id===executionRequest?.id)deadline=now+30000;
      }
      if (now < deadline) {
        timer=setTimeout(tick,Math.min(renewable?1000:timeoutMs,deadline-now));
        return;
      }
      pending.delete(id);
      requestCancel('executor_failure');
      reject(Object.assign(Error('EDA action timed out: ' + action),{code:'EDA_EXECUTION_UNKNOWN'}));
    };
    timer=setTimeout(tick,renewable?Math.min(1000,timeoutMs):timeoutMs);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    bridge.process.stdin.write(JSON.stringify({id, action, arguments: args, provenance:{
      request_id:executionRequest?.id??null,source:executionRequest?.source??'rule-controller',model_step:executionRequest?.modelStep??null,
    }}) + '\n');
  });
}

async function engineJobDir(tag) {
  return path.join(runtime,'runs', tag);
}

let bridgeCloseRequested = false;

async function beginExecution(args) {
  const call = {...(args || {})};
  if (call.taskCost && !['native','ssh'].includes(cfg.begin.flowProfile?.runtime)) call.taskCost = {...call.taskCost,directory:await bridgePath(call.taskCost.directory)};
  if (call.interfaceLock && !['native','ssh'].includes(cfg.begin.flowProfile?.runtime)) call.interfaceLock=await bridgePath(call.interfaceLock);
  let staged = null;
  if(['native','ssh'].includes(cfg.begin.flowProfile?.runtime))call.input_dir=cfg.stage.sourceDir;
  else if (cfg.stage?.enabled) {
    staged = await stageDirectory(cfg.stage.sourceDir, {
      workspace: cfg.workspace, provider: {distro: cfg.distro}, verifyInEngine: cfg.verifyInEngine, container:registered,
    });
    call.input_dir = staged.linux;
    if (cfg.verifyInEngine) call.inputHashes = staged.hashes;
  }
  try {
    const result = await bridgeRequest('begin', call);
    state.tag = result?.tag || cfg.tag;
    state.engineState = result?.state || null;
    saveState({tag: state.tag, engineState: state.engineState, lastError: null});
    return result;
  } finally {
    try { staged?.dispose(); } catch {}
  }
}

async function executeEngineAction(action, args) {
  const result = await bridgeRequest(action, args);
  if (state.status === 'cancelling' || finalizing || finished) throw Error('EDA operation cancelled or run terminated');
  // Snapshot the engine's own state after mutating actions so a later host can
  // read real progress even if this supervisor disappears right after.
  let engineState = state.engineState;
  if (action === 'advance' && result?.state) engineState = result.state;
  else if (!['state'].includes(action)) {
    try { engineState = await bridgeRequest('state', {}, 120000); } catch {}
  } else engineState = result;
  if (state.status === 'cancelling' || finalizing || finished) throw Error('EDA operation cancelled or run terminated');
  const restarted=!result?.blocked && engineState?.attempt!==state.engineState?.attempt &&
    (action==='restart' || result?.executed?.action==='restart');
  saveState({engineState:engineState ?? state.engineState,lastError:null,
    ...(restarted?{verdict:null,completedAt:null}:{})});
  const stageResult=action==='advance'?result?.result:result;
  const completedStage=result?.executed?.arguments?.name ?? (action==='stage'?args?.name:null);
  if(stageResult?.log && engineState?.attempt && completedStage){
    const folder=`attempt-${String(engineState.attempt).padStart(2,'0')}`;
    stageResult.evidence=[stageResult.log,`${folder}/${completedStage}-execution.json`]
      .map(file=>({...artifactReference(file,state.tag || cfg.tag),status:'available'}));
  }
  if (!result?.blocked && (action === 'verify' || result?.executed?.action === 'verify')) {
    const verdict = action === 'verify' ? result : result.result;
    const passed = verdict?.passed === true;
    // A rejected attempt remains available for evidence-led review and repair.
    // Only a successful verdict completes the run; engine failures terminate it.
    saveState({status: passed && !cfg.begin?.model_supervised ? 'completed' : 'idle',
      completedAt: passed && !cfg.begin?.model_supervised ? new Date().toISOString() : null,
      verdict: {passed, problems: verdict?.problems ?? null}});
  }
  return result;
}

async function handleAction(action, args, request) {
  if (request?.expectedReviewKey && (state.pauseRequested || state.engineState?.model_decision?.used ||
      reviewedStageKey(state.engineState?.model_decision)!==request.expectedReviewKey)) {
    throw Error('MODEL_REVIEW_STALE: reviewed stage was superseded before execution');
  }
  if (action === 'close') {
    bridgeCloseRequested = true;
    try {
      const result=await bridgeRequest('close', args, 120000);
      if(result?.closed!==true)throw Error('EDA executor shutdown unconfirmed');
      if(state.status==='cancelling'||finished||finalizing)throw Error('EDA shutdown cancelled or terminated');
      return result;
    } catch(error) {
      bridgeCloseRequested=false;
      if(!bridge?.process&&!finished&&!finalizing)
        await finalize(state.status==='cancelling'?'cancelled':'failed',error?.message||String(error));
      throw error;
    }
  }
  if (action === 'begin') {
    return beginExecution(args);
  }
  if (action === 'restore') {
    const call={...args};
    if(call.taskCost && !['native','ssh'].includes(cfg.begin.flowProfile?.runtime))call.taskCost={...call.taskCost,directory:await bridgePath(call.taskCost.directory)};
    const result=await bridgeRequest('restore',call,cfg.beginTimeoutMs);
    if(result?.restored!==true || !result.state)throw Error('Idle worker did not restore the saved attempt');
    if (call.remote === true && cfg.begin.flowProfile?.runtime === 'ssh') {
      if (Object.hasOwn(result.state, 'tag') && result.state.tag !== cfg.tag)
        throw Error('SSH restore returned state for a different run');
      if (result.reconciled) reconcileRemoteResponse(request, result);
    }
    saveState({engineState:result.state,resumeAvailable:false,closeReason:null,lifecycleNote:null,completedAt:null,shutdownStartedAt:null,lastError:null});
    return result;
  }
  if (action === 'cancel') {
    requestCancel();
    return {cancelling: true};
  }
  if (action === 'pause' || action === 'resume') {
    const tag = state.tag || cfg.tag;
    atomicJsonWrite(path.join(await engineJobDir(tag), 'desktop-control.json'), {action, at: new Date().toISOString()});
    saveState({pauseRequested: action === 'pause'});
    return {pauseRequested: action === 'pause'};
  }
  if (action === 'autopilot') {
    if(cfg.begin?.model_supervised)return handleAction('advance',args,request);
    const steps = [];
    const actionBudget=Number.isInteger(cfg.begin?.autopilot_actions)?cfg.begin.autopilot_actions:DEFAULT_REPAIR_POLICY.autopilot_actions;
    for (let index=0; index<actionBudget; index++) {
      if (state.status==='cancelling'||finalizing||finished) throw Error('Autopilot cancelled');
      const intent={autonomous:true,delivery_only:args.delivery_only===true};
      const next=await bridgeRequest('next',intent);
      const selected=next?.next;
      saveState({status:'running',action:'autopilot',actionStage:selected?.arguments?.name ?? selected?.arguments?.phase ?? selected?.action ?? null,actionStarted:new Date().toISOString()});
      const stepStarted=Date.now();
      const result=await handleAction('advance',intent,request);
      recordExecution(request,'advance',result,null,stepStarted);
      if(result.executed) steps.push({action:result.executed.action, stage:result.executed.arguments?.name ?? result.executed.arguments?.phase ?? null, attempt:result.state?.attempt,
        ...(result.result?.synthesis_reuse ? {synthesis_reuse:result.result.synthesis_reuse} : {}),
        ...(result.result?.checkpoint_reuse ? {checkpoint_reuse:result.result.checkpoint_reuse} : {})});
      if(result.blocked||result.complete||result.state?.current_verdict?.passed===true) return {...result,steps};
    }
    const recovery=state.engineState?.recovery;
    return {blocked:true,waiting:true,retryable:true,failure_category:'action_budget_exhausted',
      reason:'Autopilot batch paused',
      next_action:{name:'eda_autopilot',arguments:{}}, actionBudget,
      attemptsRemaining:recovery?.run_attempt_limit==null?null:Math.max(0,recovery.run_attempt_limit-recovery.attempts_used),
      steps,state:state.engineState};
  }
  return executeEngineAction(action, args);
}

function responsePath(id) { return path.join(cfg.responsesDir, id + '.json'); }

function reconcileRemoteResponse(restore, {reconciled: saved, state: restored}) {
  const id = saved.request;
  if (typeof id !== 'string' || !/^req-[0-9]+-[a-f0-9]+$/.test(id) || id === restore.id ||
      restored.tag !== cfg.tag || typeof saved.action !== 'string' || !saved.result ||
      typeof saved.result !== 'object' || Array.isArray(saved.result)) return;
  // Only a previously dispatched request owned by this run may receive the remote result.
  const name = requestFiles().find(file => file.slice(7) === id + '.json');
  if (!name || !fs.existsSync(path.join(cfg.requestsDir, id + '.started'))) return;
  const old = readJson(path.join(cfg.requestsDir, name));
  if (old?.id !== id || old.seq !== Number(name.slice(0, 6)) || !(old.seq < restore.seq)) return;
  const wrapped = old.action === 'advance' || old.action === 'autopilot';
  if (wrapped) {
    // The bridge reports the concrete action selected by the controller.
    if (!['stage', 'verify', 'power'].includes(saved.action) &&
        (cfg.begin.model_supervised || !['plan', 'functional', 'review', 'restart'].includes(saved.action))) return;
  } else if (old.action !== saved.action ||
      (old.action === 'stage' && old.arguments?.name !== saved.args?.name)) return;

  let previousReceipt;
  if (fs.existsSync(responsePath(id))) {
    const previous = readJson(responsePath(id));
    if (previous?.id !== id || previous.seq !== old.seq || previous.action !== old.action ||
        previous.ok !== false || previous.executionStatus !== 'unknown' || previous.result != null) return;
    previousReceipt = {ok: false, executionStatus: 'unknown', at: previous.at,
      error: typeof previous.error === 'string' ? previous.error.slice(0, 800) : undefined};
  }
  const result = wrapped ? {executed:{action:saved.action,arguments:saved.args,source:old.source},
    result:saved.result,state:restored,requires_model_review:true} : saved.result;
  writeResponse(old, {ok:true, result, reconciledBy:restore.id, previousReceipt});
}

function recordExecution(request,action,result,error,started){
  const selected=result?.executed;
  const source=cfg.begin?.model_supervised ? request.source??'unknown' :
    selected || ['advance','autopilot'].includes(action) && !error?'rule-controller':request.source??'unknown';
  const details=result?.result??result;
  appendEvaluationEvent(cfg.runDir,{kind:selected || !['advance','autopilot'].includes(action)?'executor-action':'executor-decision',
    runId:cfg.runId,requestId:request.id,source,initiator:request.source??'unknown',
    action:selected?.action??action,stage:selected?.arguments?.name??selected?.arguments?.phase??request.arguments?.name??null,
    attempt:result?.state?.attempt??state.engineState?.attempt??null,startedAt:new Date(started).toISOString(),seconds:(Date.now()-started)/1000,
    verdict:details?.result_status??null,
    failureClass:error && state.terminationCategory==='executor_failure'?'executor_failure':
      failureClass(result,error?.failureCategory??error?.code??(error?'executor_error':null)),
    failureCategory:result?.failure_category??details?.failure_category??error?.failureCategory??
      (selected?null:result?.state?.stage_failure?.category??null)});
}

function writeResponse(request, {ok, result, error, executionStatus, reconciledBy, previousReceipt}) {
  const record = {schema: 1, id: request.id, seq: request.seq, action: request.action, source:request.source??'unknown',ok, at: new Date().toISOString()};
  if (reconciledBy) Object.assign(record, {reconciledBy, previousReceipt});
  if (ok) record.result = result ?? null;
  else {
    record.error = error || 'EDA action failed';
    record.executionStatus = executionStatus ?? 'failed';
  }
  atomicJsonWrite(responsePath(request.id), record);
}

function requestFiles() {
  if (!fs.existsSync(cfg.requestsDir)) return [];
  return fs.readdirSync(cfg.requestsDir)
    .filter(name => /^\d{6}-.+\.json$/.test(name))
    .sort();
}

async function tick() {
  if (finalizing || finished) return;
  // First-wins cancellation: the engine worker owns container/descendant cleanup.
  const control = readJson(cfg.controlFile, null);
  if (control?.action === 'cancel' && state.status !== 'cancelling' && !finished &&
      !(cfg.begin.flowProfile?.runtime==='ssh' && state.status==='starting' && state.resumeStartedAt)) {
    requestCancel(cancelCategory(control.source),control.source??'unknown');
  }
  if (busy || state.status === 'cancelling') return;
  const files = requestFiles().filter(name => !processed.has(name));
  if (!files.length) {
    maybeIdleClose();
    return;
  }
  busy = true;
  try {
    for (const name of files) {
      if (finalizing || finished || state.status === 'cancelling') break;
      const request = readJson(path.join(cfg.requestsDir, name), null);
      if (!request?.id) continue;
      processed.add(name);
      if (fs.existsSync(responsePath(request.id))) continue;
      try {
        fs.closeSync(fs.openSync(path.join(cfg.requestsDir,request.id+'.started'),'wx'));
      } catch (error) {
        if (error.code!=='EEXIST') throw error;
        log('Previous dispatch has no response: '+request.id);
        continue;
      }
      lastActivity = Date.now();
      const started = Date.now();
      executionRequest=request;
      if(!['state','next','read','inspect'].includes(request.action))
        appendEvaluationEvent(cfg.runDir,{kind:'executor-request',runId:cfg.runId,requestId:request.id,
          source:request.source??'unknown',action:request.action});
      saveState({status: state.status === 'cancelling' ? 'cancelling' : 'running', action: request.action, actionId:request.id, actionStage:request.arguments?.name || null, actionStarted: new Date().toISOString(), batchWait:null});
      writeHeartbeat();
      log(`action ${request.action} (${name})`);
      try {
        const result = await handleAction(request.action, request.arguments, request);
        if(!['state','next','read','inspect'].includes(request.action) &&
          (request.action!=='autopilot' || result.failure_category==='action_budget_exhausted'))
          recordExecution(request,request.action,result,null,started);
        const observed = result?.executed ? result.result : result;
        const actionFailed = (Number.isInteger(observed?.returncode) && observed.returncode !== 0) || observed?.passed === false;
        state.actions.push({action: request.action,source:request.source??'unknown',modelStep:request.modelStep??null, executed:result?.executed?.action || null, stage: request.arguments?.name || request.arguments?.phase || result?.executed?.arguments?.name || null, at: new Date().toISOString(), ok: !actionFailed, seconds: (Date.now() - started) / 1000,
          ...(actionFailed ? {error: observed.returncode === 124 ? 'Stage timed out' : 'Tool execution or acceptance failed'} : {})});
        if (!finished && !finalizing) {
          if (state.status !== 'cancelling' && !['completed', 'failed'].includes(state.status)) saveState({status:'idle',action:null,batchWait:result?.waiting ? result.next_action : null});
          else saveState();
        }
        try { writeResponse(request, {ok: true, result}); }
        catch (error) {
          appendEvaluationEvent(cfg.runDir,{kind:'delivery-failure',runId:cfg.runId,requestId:request.id,
            action:request.action,source:'rule-controller',failureClass:'protocol_failure'});
          log('Result receipt write failed for '+request.id+': '+error.message);
        }
        if (request.action === 'close') {
          await finalize('closed', null);
          return;
        }
        const verified = ((request.action === 'verify' || result?.executed?.action === 'verify') && observed?.passed === true)
          || (request.action === 'autopilot' && result?.state?.current_verdict?.passed === true);
        const modelFinished=cfg.begin?.model_supervised && request.action==='review' &&
          result?.decision?.action==='finish' && state.engineState?.current_verdict?.passed===true;
        const modelTerminated=cfg.begin?.model_supervised && request.action==='review' && result?.decision?.action==='terminate';
        if(modelTerminated){
          saveState({terminalDecision:{source:result.source,modelStep:request.modelStep,reason:result.decision.reason}});
          await finalize('failed',result.decision.reason);
          return;
        }
        if ((verified && !cfg.begin?.model_supervised) || modelFinished) {
          await finalize('completed', null);
          return;
        }
      } catch (error) {
        const message = error?.message || String(error);
        recordExecution(request,request.action,null,error,started);
        try { writeResponse(request, {ok:false,error:message,executionStatus:error.code==='EDA_EXECUTION_UNKNOWN'?'unknown':'failed'}); }
        catch (writeError) { log('Error receipt write failed for '+request.id+': '+writeError.message); }
        state.actions.push({action: request.action, at: new Date().toISOString(), ok: false, seconds: (Date.now() - started) / 1000, error: message.slice(0, 800)});
        // A bridge exit during cancellation may already have finalized the run;
        // only the error detail is merged then, never a terminal status rollback.
        if (!finished && !finalizing) saveState({lastError: message, action: null, status: state.status === 'cancelling' ? 'cancelling' : 'idle'});
        else saveState({lastError: message});
        log(`action ${request.action} failed: ${message}`);
        if (request.action === 'restore') {
          const remote=request.arguments?.remote===true && cfg.begin.flowProfile?.runtime==='ssh';
          saveState({resumeAvailable:remote,...(remote?{closeReason:'ssh-detached'}:{})});
          await finalize(remote?'interrupted':'closed',message);
          return;
        }
        if (request.action === 'begin') {
          if(!state.terminationCategory && error.code==='EDA_EXECUTION_FAILED')
            saveState({terminationCategory:failureClass(null,error.failureCategory??error.code)});
          await finalize('failed', message);
          return;
        }
      } finally {
        executionRequest=null;
        lastActivity = Date.now();
        writeHeartbeat();
      }
    }
  } finally {
    busy = false;
  }
}

function requestCancel(category='cancelled',source='rule-controller') {
  if (finalizing || finished || state.status==='cancelling') return;
  saveState({status: 'cancelling', action: state.action ?? null, cancelRequestedAt: new Date().toISOString(),
    terminationCategory:category,cancelSource:source});
  writeHeartbeat();
  const tag = state.tag || cfg.tag;
  try {
    atomicJsonWrite(path.join(runtime,'runs', tag, 'desktop-control.json'),
      {action: 'cancel', at: new Date().toISOString(), reason: 'dsh host requested stop'});
  } catch {}
  // Closing the bridge's stdin lets a non-blocking bridge reach its own
  // `finally` cleanup immediately; a bridge blocked inside an engine call is
  // stopped by the engine watcher (desktop-control.json above) or the deadline.
  try { bridge?.process?.stdin?.end(); } catch {}
  // Keep a hard deadline so a wedged bridge cannot keep the supervisor alive forever.
  if (forceKillTimer) clearTimeout(forceKillTimer);
  if(cfg.begin.flowProfile?.runtime==='ssh')return; // The remote job must acknowledge cancellation.
  forceKillTimer = setTimeout(() => {
    if (finished || finalizing) return;
    try { if (bridge?.process?.pid) killWindowsTree(bridge.process.pid); } catch {}
    finalize(category==='executor_failure'?'failed':'cancelled',
      category==='executor_failure'?'Executor timed out':'Executor timed out after the stop request and was terminated');
  }, cancelGraceMs);
  forceKillTimer.unref?.();
}

function killWindowsTree(pid) {
  try {
    if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
    else process.kill(pid, 'SIGKILL');
  } catch {}
}

function maybeIdleClose() {
  if (finished || finalizing || state.status === 'cancelling') return;
  if (Date.now() - lastActivity < idleMs) return;
  log('idle timeout: releasing the background worker without changing acceptance');
  saveState({closeReason: 'idle-timeout', lifecycleNote: 'Released idle resources. Acceptance unchanged.'});
  // A supervised PASS still needs its finish review. Preserve that pending
  // decision across idle release, just like a stage or repair receipt.
  const accepted=!cfg.begin?.model_supervised &&
    (state.verdict?.passed === true || state.engineState?.current_verdict?.passed === true);
  finalize(accepted?'completed':'closed',null,!accepted && !!state.engineState);
}

async function finalize(status, error, park=false) {
  if (finished || finalizing) return;
  finalizing = true;
  log(`finalize ${status}${error ? ': ' + error : ''}`);
  if(bridge?.process)saveState({shutdownStartedAt:new Date().toISOString()});
  if (bridge?.process) {
    bridgeClosing = true;
    if (status !== 'cancelled' && !bridgeCloseRequested) {
      if (park) {
        try {
          const receipt=await bridgeRequest('park',{},120000);
          if(receipt?.parked===true && /^[a-f0-9]{64}$/.test(receipt.sha256))
            saveState({resumeAvailable:true,resumeSha256:receipt.sha256});
        } catch (error) { log('Idle checkpoint unavailable: '+error.message); }
      }
      if (!state.resumeAvailable) {
        try { await bridgeRequest('close', {model_calls: 0}, 120000); } catch {}
      }
    }
    try { killWindowsTree(bridge.process.pid); } catch {}
    bridge = null;
  }
  const terminationCategory=state.terminationCategory??(status==='failed'||status==='interrupted'?'executor_failure':
    status==='cancelled'?cancelCategory(state.cancelSource):null);
  appendEvaluationEvent(cfg.runDir,{kind:'run-terminal',runId:cfg.runId,source:state.terminalDecision?.source??state.cancelSource??'rule-controller',
    status,failureClass:terminationCategory});
  saveState({status,terminationCategory,action: null, shutdownStartedAt:null, completedAt: new Date().toISOString(), ...(error ? {lastError: error} : {})});
  writeHeartbeat();
  finished = true;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (pollTimer) clearInterval(pollTimer);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  setTimeout(() => process.exit(status === 'failed' ? 1 : 0), 60);
}

saveState({status: 'starting', supervisorPid: process.pid, tag: cfg.tag});
writeHeartbeat();
// These timers are the supervisor's whole reason to stay alive: never unref them.
heartbeatTimer = setInterval(writeHeartbeat, 2000);
pollTimer = setInterval(() => { tick().catch(error => log('tick error: ' + (error?.stack || error))); }, 100);

process.on('uncaughtException', error => {
  log('uncaughtException: ' + (error?.stack || error));
  finalize('failed', error?.message || String(error));
});
process.on('unhandledRejection', error => {
  log('unhandledRejection: ' + (error?.stack || error));
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('received ' + signal);
    finalize(state.status === 'cancelling' ? 'cancelled' : 'interrupted', 'Supervisor terminated');
  });
}
