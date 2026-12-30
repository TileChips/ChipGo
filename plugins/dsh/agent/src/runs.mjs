import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import inventory from '../../../../engine/runner/engine-inventory.cjs';
import {
  runtimeRoot,
  selectEngine,
  runComponents,
  supervisorScript,
  verifyExecution,
  pinDocker,
  supervisorEnv,
  toolEnvironment,
  linuxPath,
} from '../../../../engine/runner/api/execution.mjs';
import {isRenewable} from '@chipgo/core/policy/verification-policy';
// Durable EDA run manager (host side).
//
// Why not the official @deepseek-ai/dsh-jobs service? Its documented contract is
// in-process: `JobSpec.run()` is a live callback and the shipped provider
// (@deepseek-ai/dsh-jobs-local) states that its jobs "die with the harness
// process"; a durable backend "must reshape identity, restart, ownership and
// observation semantics" before it can implement that seam. EDA flows must
// survive a turn end AND a host restart, so this module owns a detached
// supervisor child process that keeps the pinned `harness_bridge.py` session
// alive and exposes an append-only file protocol:
//
//   <session-dir>/runs/<run-id>/
//     run.json          immutable run identity / frozen begin spec
//     state.json        supervisor-owned status + action log (atomic writes)
//     heartbeat.json    {pid, at, status, action, bridgePid} every 2s
//     requests/<seq>.json   host -> supervisor  {id, seq, action, arguments}
//     responses/<id>.json   supervisor -> host  {id, ok, result|error}
//     control.json      {action:'cancel'|'pause'|'resume'} first-wins
//     supervisor.log    supervisor decisions
//     bridge.log        bridge stderr (real EDA output stays in the run dir)
//
// A new host process (or a new agent turn) reattaches by reading the same
// files; liveness is heartbeat + pid based, and a stale heartbeat is recovered
// idempotently as `interrupted`. Completion is only ever derived from the
// engine/verifier evidence on disk, never fabricated.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {authoritativePassed, executionError, isIdleNotice, IDLE_NOTE} from '../../shared/result-state.mjs';
import {spawn} from 'node:child_process';
import {getHost} from './host-services.cjs';
import {atomicJsonWrite, readJson, appendLog, PLUGIN_VERSION} from './state.mjs';
import {digest} from '../../../../engine/runner/api/projects.mjs';
import {linkOperation,operationContext} from './tool-operations.mjs';
import {actionOrigin,cancelCategory,modelStepOrigin} from './evaluation-events.mjs';
import {DEFAULT_STAGE_TIMEOUT_SECONDS} from '@chipgo/core/policy/execution-policy';

export const RUN_SCHEMA = 1;
export const SUPERVISOR_SCRIPT = supervisorScript;
export const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'closed', 'interrupted']);
const ACTIVE = new Set(['starting', 'idle', 'running', 'cancelling']);

const numberEnv = (name, fallback, min, max) => {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
};

export const RUN_IDLE_MS = () => numberEnv('EDA_STUDIO_RUN_IDLE_MS', 1800000, 5000, 24 * 3600 * 1000);
export const HEARTBEAT_STALE_MS = () => numberEnv('EDA_STUDIO_HEARTBEAT_STALE_MS', 15000, 500, 600000);
export const PROXY_TIMEOUT_MS = () => numberEnv('EDA_STUDIO_PROXY_TIMEOUT_MS', 4 * 3600 * 1000, 5000, 24 * 3600 * 1000);
export const BEGIN_TIMEOUT_MS = () => numberEnv('EDA_STUDIO_BEGIN_TIMEOUT_MS', 600000, 5000, 3600 * 1000);
export const CANCEL_GRACE_MS = () => numberEnv('EDA_STUDIO_CANCEL_GRACE_MS', 12000, 100, 120000);

/**
 * The supervisor normally starts the configured Python bridge. Unit tests
 * substitute a deterministic process to exercise recovery without starting
 * Docker or running a design flow.
 */
export function envBridgeCommand() {
  const raw = process.env.EDA_STUDIO_BRIDGE_COMMAND;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  } catch {
    return null;
  }
}

export function childEnv() {
  return {...toolEnvironment(), ELECTRON_RUN_AS_NODE: '1'};
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
    else process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

export function runPaths(session, runId) {
  const dir = session.runDir(runId);
  return {
    runId, dir,
    runFile: path.join(dir, 'run.json'),
    stateFile: path.join(dir, 'state.json'),
    heartbeatFile: path.join(dir, 'heartbeat.json'),
    controlFile: path.join(dir, 'control.json'),
    recoveryFile: path.join(dir, 'recovery.json'),
    configFile: path.join(dir, 'supervisor.json'),
    requestsDir: path.join(dir, 'requests'),
    responsesDir: path.join(dir, 'responses'),
    supervisorLog: path.join(dir, 'supervisor.log'),
    bridgeLog: path.join(dir, 'bridge.log'),
  };
}

export function engineRunDir(workspace, tag) {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(tag || ''))) throw Error('Invalid EDA run tag');
  return path.join(runtimeRoot(workspace),'runs',tag);
}

/** Liveness/terminal classification for one durable run. Pure and testable. */
export function classifyRun({state, heartbeat, now = Date.now(), staleMs = HEARTBEAT_STALE_MS(), alive = pidAlive}) {
  const status = typeof state?.status === 'string' ? state.status : 'unknown';
  if (TERMINAL.has(status)) return {status, live: false, terminal: true};
  const at = Number(heartbeat?.at) || Date.parse(heartbeat?.updatedAt || '') || 0;
  const fresh = at > 0 && now - at <= staleMs;
  const pidOk = alive(Number(heartbeat?.pid));
  const bridgeOk = heartbeat?.bridgePid == null || alive(Number(heartbeat.bridgePid));
  // Cancellation closes the bridge's stdin before the supervisor receives
  // its exit event. Keep the same bounded grace period as an explicit close.
  const shutdownAt = (status === 'cancelling' && state?.cancelRequestedAt) || state?.shutdownStartedAt ||
    (state?.action === 'close' && state.actionStarted);
  const shutdownAge = now - Date.parse(shutdownAt || '');
  const draining=Number.isFinite(shutdownAge)&&shutdownAge>=0&&shutdownAge<120000;
  if (fresh && pidOk && (bridgeOk || draining)) return {status: ACTIVE.has(status) ? status : 'live', live: true, terminal: false};
  return {status: 'interrupted', live: false, terminal: false};
}

// Recovery may terminate a worker. An unreadable receipt is not evidence of its death.
function readRecoveryRecord(file) {
  for(let attempt=0;;attempt++){
    try { return JSON.parse(fs.readFileSync(file,'utf8')); }
    catch(error){
      if(error.code==='ENOENT')return null;
      if(!['EPERM','EACCES','EBUSY'].includes(error.code) || attempt>=3)throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20*(attempt+1));
    }
  }
}

// Wall time jumps after system sleep. Let a still-owned supervisor refresh
// its heartbeat before making a destructive recovery decision.
const staleHeartbeats = new Map();

/**
 * Idempotent recovery of one run directory. A run whose supervisor heartbeat is
 * gone is marked `interrupted` exactly once; its orphaned bridge tree is killed
 * best-effort so no Docker container keeps working for a state we cannot read.
 */
export function recoverRun(session, runId, {now = Date.now(), staleMs = HEARTBEAT_STALE_MS(), alive = pidAlive, kill = killTree} = {}) {
  const paths = runPaths(session, runId);
  const run = readJson(paths.runFile, null);
  if (!run) return null;
  let state = readRecoveryRecord(paths.stateFile);
  let heartbeat = readRecoveryRecord(paths.heartbeatFile);
  const age = now - Date.parse(state?.resumeStartedAt || run.createdAt || '');
  // The identity becomes visible before the child can publish its first
  // heartbeat. Read-model scans must not recover/kill that normal startup gap.
  if (!heartbeat && (!state || state.status === 'starting') && Number.isFinite(age) && age >= 0 && age < 30000) {
    return {runId, status:'starting', live:!!state?.supervisorPid && alive(Number(state.supervisorPid)),
      terminal:false, heartbeatPending:true, run, state, heartbeat, paths};
  }
  let verdict = classifyRun({state, heartbeat, now, staleMs, alive});
  // A delegated report read must never reconcile a run or stop its processes.
  if (session.observeOnly || verdict.live || verdict.terminal) {
    if (!session.observeOnly) staleHeartbeats.delete(paths.dir);
    return {runId, ...verdict, run, state, heartbeat, paths};
  }
  if (heartbeat?.pid && heartbeat.pid===state?.supervisorPid && alive(heartbeat.pid) &&
      (heartbeat.bridgePid==null || alive(heartbeat.bridgePid)) && now-heartbeat.at>staleMs) {
    const prior=staleHeartbeats.get(paths.dir);
    if (!prior || prior.at!==heartbeat.at || prior.pid!==heartbeat.pid)
      staleHeartbeats.set(paths.dir,{pid:heartbeat.pid,at:heartbeat.at,since:now});
    if (now-staleHeartbeats.get(paths.dir).since < staleMs)
      return {runId, status:'starting', live:false, terminal:false, heartbeatPending:true, run, state, heartbeat, paths};
  }
  staleHeartbeats.delete(paths.dir);
  // A process can exit after publishing a final receipt while we probe its
  // PID. Recheck before replacing that receipt or terminating a worker.
  heartbeat = readRecoveryRecord(paths.heartbeatFile);
  state = readRecoveryRecord(paths.stateFile);
  verdict = classifyRun({state, heartbeat, now, staleMs, alive});
  if (verdict.live || verdict.terminal) return {runId, ...verdict, run, state, heartbeat, paths};
  const recovered = {
    schema: RUN_SCHEMA, status: 'interrupted', previousStatus: state?.status ?? null,
    terminationCategory:'executor_failure',
    discoveredAt: new Date(now).toISOString(), reason: 'supervisor heartbeat stale or process missing',
    lastAction: state?.action ?? null, lastError: state?.lastError ?? null,
    note: 'Supervisor heartbeat lost. Run marked interrupted. No stage or acceptance success claimed.',
  };
  const sshRecovery=run.begin?.flowProfile?.runtime==='ssh' &&
    fs.existsSync(path.join(engineRunDir(session.workspace,run.tag),'ssh-resume.json'));
  if(sshRecovery){
    recovered.resumeAvailable=true;
    recovered.closeReason='ssh-detached';
    recovered.note='SSH remote state requires reconciliation';
  }
  // Even the final PID probe can race the supervisor's atomic receipt.
  // Leave changed records for the next scan instead of acting on stale PIDs.
  const latestHeartbeat = readRecoveryRecord(paths.heartbeatFile);
  const latestState = readRecoveryRecord(paths.stateFile);
  if (JSON.stringify(latestHeartbeat)!==JSON.stringify(heartbeat) || JSON.stringify(latestState)!==JSON.stringify(state)) {
    return {runId,...classifyRun({state:latestState,heartbeat:latestHeartbeat,now,staleMs,alive}),
      run,state:latestState,heartbeat:latestHeartbeat,paths};
  }
  atomicJsonWrite(paths.stateFile, {...(state || {}), ...recovered});
  const records = readJson(paths.recoveryFile, []) || [];
  if (!records.some(record => record.discoveredAt === recovered.discoveredAt && record.previousStatus === recovered.previousStatus)) {
    records.push({...recovered, at: recovered.discoveredAt});
    atomicJsonWrite(paths.recoveryFile, records);
  }
  // A stale state means we cannot read the bridge, so make the pinned worker
  // stop instead of burning Docker/CPU for a run no caller can observe.
  try {
    const tag = run.tag || state?.tag;
    if (tag && !sshRecovery) {
      const control = path.join(engineRunDir(session.workspace, tag), 'desktop-control.json');
      if (fs.existsSync(control)) atomicJsonWrite(control, {action: 'cancel', at: new Date(now).toISOString(), reason: 'dsh recovery: supervisor heartbeat lost'});
    }
  } catch {}
  for (const pid of new Set([heartbeat?.bridgePid, heartbeat?.pid, state?.supervisorPid])) {
    if (pid && !sshRecovery) kill(Number(pid));
  }
  appendLog(paths.supervisorLog, `[recovery] marked interrupted (previous status ${recovered.previousStatus})`);
  return {runId, ...verdict, run, state: {...(state || {}), ...recovered}, heartbeat, paths};
}

export function findRunId(session, reference) {
  if (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,84}$/.test(reference))
    throw Error('INVALID_RUN_REFERENCE: use a runId or tag');
  if (reference.startsWith('run-') && fs.existsSync(runPaths(session,reference).runFile)) return reference;
  let entries;
  try { entries = fs.readdirSync(session.runsDir,{withFileTypes:true}); }
  catch (error) { if (error.code==='ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^run-[A-Za-z0-9-]{1,80}$/.test(entry.name)) continue;
    const run=readJson(runPaths(session,entry.name).runFile,null);
    if (run?.tag===reference) return entry.name;
  }
  return null;
}

export function readRun(session, reference, options = {}) {
  const runId=findRunId(session,reference);
  if (!runId) throw Error('SESSION_ISOLATION_REQUIRED: no owned run matches the reference');
  const recovered = recoverRun(session, runId, options);
  if (!recovered) throw Error('Run not found: ' + runId);
  return recovered;
}

export function listRuns(session, {limit = 20} = {}) {
  const root = session.runsDir;
  if (!fs.existsSync(root)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || !/^run-[A-Za-z0-9-]{1,80}$/.test(entry.name)) continue;
    try {
      const recovered = readRun(session, entry.name);
      rows.push(summarizeRun(recovered));
    } catch {}
  }
  rows.sort((a, b) => String(b.runId).localeCompare(String(a.runId)));
  return rows.slice(0, Math.max(1, Math.min(100, limit)));
}

export function summarizeRun(recovered) {
  const {run, state, heartbeat, status, live} = recovered;
  return {
    runId: recovered.runId,
    tag: run.tag,
    resumeAvailable:canResumeRun(recovered),
    executorStatus:canResumeRun(recovered)?'released':live?'attached':status,
    taskStatus:state?.engineState?.current_verdict?.passed===true?'accepted':
      state?.engineState?.failed || state?.engineState?.current_verdict?.passed===false?'diagnosing':
      state?.status==='running'?'executing':canResumeRun(recovered)?'ready':status,
    status,
    live,
    action: state?.action ?? null,
    actionId: state?.action ? state.actionId ?? null : null,
    lastError: executionError(state?.lastError),
    lifecycleNote: state?.lifecycleNote || (isIdleNotice(state?.lastError) ? IDLE_NOTE : null),
    createdAt: run.createdAt ?? state?.startedAt ?? null,
    updatedAt: state?.updatedAt ?? null,
    heartbeatAgeMs: Number(heartbeat?.at) ? Date.now() - Number(heartbeat.at) : null,
    supervisorPid: heartbeat?.pid ?? null,
    attempt: state?.engineState?.attempt ?? null,
    stageIndex: state?.engineState?.stage_index ?? null,
    functionalPass: state?.engineState?.functional_pass ?? null,
    verdictPassed: authoritativePassed(state?.engineState?.current_verdict || state?.verdict, null),
    resultStatus: state?.engineState?.current_verdict?.result_status
      ?? state?.verdict?.result_status ?? null,
    designInput: run.designInputDir ?? null,
    evidenceDir: `${EDA_RUNTIME_RELATIVE}/runs/` + run.tag,
  };
}

function nextRequestSeq(paths) {
  let max = 0;
  if (fs.existsSync(paths.requestsDir)) {
    for (const name of fs.readdirSync(paths.requestsDir)) {
      const match = /^(\d{6})-/.exec(name);
      if (match) max = Math.max(max, Number(match[1]));
    }
  }
  return max + 1;
}

function writeRequest(paths, action, args, run) {
  fs.mkdirSync(paths.requestsDir, {recursive: true});
  const seq = nextRequestSeq(paths);
  const id = 'req-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const record = {schema: RUN_SCHEMA, id, seq, action, source:actionOrigin(),modelStep:modelStepOrigin(), arguments: args ?? {}, at: new Date().toISOString()};
  const expected = operationContext.getStore()?.expectedReviewKey;
  if (expected && ['stage','advance','autopilot'].includes(action)) record.expectedReviewKey=expected;
  if (run && !['state','read','inspect','next'].includes(action))
    linkOperation(paths,{runId:run.runId,tag:run.tag,action,requestId:id});
  atomicJsonWrite(path.join(paths.requestsDir, String(seq).padStart(6, '0') + '-' + id + '.json'), record);
  return record;
}

const PROGRESS_ACTIONS = new Set(['autopilot','advance','stage','verify','route_probe']);
const RESUME_ACTIONS = new Set([...PROGRESS_ACTIONS,'restart','review','functional','power','plan']);
export const canResumeRun = recovered => recovered?.state?.resumeAvailable===true && (
  recovered.status==='closed' && recovered.state.closeReason==='idle-timeout' ||
  recovered.status==='interrupted' && recovered.state.closeReason==='ssh-detached');
const resumptions = new Map();

function assertWritable(session) {
  if (session.observeOnly) throw Error('READ_ONLY: cannot drive an observed run');
}

export async function resumeRun(session,runId,{signal}={}) {
  assertWritable(session);
  signal?.throwIfAborted();
  const recovered=readRun(session,runId);
  const key=recovered.paths.dir;
  if (resumptions.has(key)) return resumptions.get(key);
  if (!canResumeRun(recovered)) return recovered;
  const {paths,run,state}=recovered;
  const restore=async()=>{
    // Local supervisor verification checks the original daemon and image pin.
    // SSH recovery (including cancellation) only needs the host controller.
    if (!['native', 'ssh'].includes(run.begin?.flowProfile?.runtime))
      await getHost().ensureRuntime?.(signal);
    const lock=path.join(paths.dir,'resume.lock');
    const claim=()=>fs.writeFileSync(lock,JSON.stringify({pid:process.pid}),{flag:'wx'});
    try { claim(); }
    catch(error) {
      if(error.code!=='EEXIST')throw error;
      const owner=readJson(lock)?.pid;
      if(!owner || pidAlive(owner))throw Error('Idle restore already in progress');
      fs.unlinkSync(lock);
      claim();
    }
    try {
      // The previous supervisor publishes closed before its final heartbeat and exit.
      const deadline=Date.now()+5000;
      const previousBoot=state.closeReason==='ssh-detached' && Number(recovered.heartbeat?.at)<Date.now()-os.uptime()*1000;
      while(!previousBoot && pidAlive(state.supervisorPid) && Date.now()<deadline)
        await new Promise(resolve=>setTimeout(resolve,50));
      if(!previousBoot && pidAlive(state.supervisorPid))throw Error('Previous supervisor is still releasing resources');
      const config=readJson(paths.configFile);
      if(!config)throw Error('Idle supervisor configuration unavailable');
      verifyExecution(session.workspace,paths.dir,run,config);
      linkOperation(paths,{runId,tag:run.tag,action:'resume-launch'});
      const remote=state.closeReason==='ssh-detached';
      const resumeSha256=remote?digest(path.join(engineRunDir(session.workspace,run.tag),'ssh-resume.json')):state.resumeSha256;
      const request=writeRequest(paths,'restore',{tag:run.tag,sessionId:run.sessionId,
        remote,resumeSha256,taskCost:run.begin?.taskCost},run);
      fs.rmSync(paths.heartbeatFile,{force:true});
      atomicJsonWrite(paths.stateFile,{...state,status:'starting',supervisorPid:null,action:null,resumeStartedAt:new Date().toISOString()});
      await launchSupervisor(session,paths,config);
      if(!remote)await waitForResponse(paths,request,{timeoutMs:BEGIN_TIMEOUT_MS(),session,runId});
      return readRun(session,runId);
    } finally { fs.rmSync(lock,{force:true}); }
  };
  const pending=restore();
  resumptions.set(key,pending);
  try { return await pending; }
  finally { resumptions.delete(key); }
}

function runningResponse(runId,actionId) {
  return {running:true,detached:true,runId,actionId,next_actions:['eda_status','eda_inspect'],
    instruction:'Execution continues in the background. Query the run for progress.'};
}

function waitForResponse(paths, request, {signal, timeoutMs, session, runId} = {}) {
  const file = path.join(paths.responsesDir, request.id + '.json');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', abort);
      error ? reject(error) : resolve(value);
    };
    const unknown = message => Object.assign(Error(message),{code:'EDA_EXECUTION_UNKNOWN'});
    const abort = () => finish(unknown('ABORTED: Stopped waiting for the EDA operation. Check persistent run status.'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener?.('abort', abort, {once: true});
    timer = setTimeout(() => {
      try {
        const recovered = recoverRun(session,runId);
        if ((isRenewable(recovered?.run?.begin?.verificationPolicy) || recovered?.run?.begin?.model_supervised) && PROGRESS_ACTIONS.has(request.action) &&
            recovered.live && recovered.state?.actionId===request.id && recovered.state.status==='running')
          return finish(null,runningResponse(runId,request.id));
      } catch {}
      finish(unknown('Persistent EDA run response timed out. Inspect the operation and run status.'));
    }, Math.max(1000, timeoutMs || PROXY_TIMEOUT_MS()));
    const settleResponse = () => {
      const response = readJson(file, undefined);
      if (response?.id !== request.id) return false;
      if (response.ok === true) finish(null, response.result ?? null);
      else finish(Object.assign(Error(response.error || 'EDA operation failed'),
        {code:response.executionStatus==='unknown'?'EDA_EXECUTION_UNKNOWN':'EDA_EXECUTION_FAILED'}));
      return true;
    };
    const poll = () => {
      if (settled || settleResponse()) return;
      if (Date.now() - started > 1500) {
        try {
          const recovered = recoverRun(session, runId);
          if(recovered?.run?.begin?.flowProfile?.runtime==='ssh' && recovered.live &&
              PROGRESS_ACTIONS.has(request.action) && recovered.state?.actionId===request.id && recovered.state.status==='running')
            return finish(null,runningResponse(runId,request.id));
          const age = Number(recovered?.heartbeat?.at) ? Date.now() - Number(recovered.heartbeat.at) : Infinity;
          if (['cancelled', 'interrupted', 'failed', 'closed'].includes(recovered?.status) || (!recovered?.live && age > HEARTBEAT_STALE_MS())) {
            if (settleResponse()) return;
            finish(unknown('Persistent supervisor stopped without an action receipt. Check ' + recovered?.paths?.stateFile));
            return;
          }
        } catch {}
      }
      setTimeout(poll, 120);
    };
    poll();
  });
}

/** Spawn the detached supervisor for one durable run and wait for its heartbeat. */
async function launchSupervisor(session, paths, config) {
  atomicJsonWrite(paths.configFile, config);
  // Compare the exact JSON the child receives. Optional undefined fields in
  // the in-memory begin spec have no on-disk representation.
  verifyExecution(session.workspace,paths.dir,readJson(paths.runFile),readJson(paths.configFile));
  const log = fs.openSync(paths.supervisorLog, 'a');
  const {bootstrap} = getHost();
  const child = spawn(process.execPath, [...(bootstrap ? ['--require', bootstrap] : []), SUPERVISOR_SCRIPT, paths.configFile], {
    cwd: session.workspace,
    env: supervisorEnv(config,childEnv()),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  child.on('error', () => {});
  child.unref();
  if (!fs.existsSync(paths.heartbeatFile)) {
    const current = readJson(paths.stateFile,null);
    if (current?.status === 'starting') atomicJsonWrite(paths.stateFile,{...current,supervisorPid:child.pid ?? null});
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (fs.existsSync(paths.heartbeatFile)) return child;
    const state = readJson(paths.stateFile, null);
    if (TERMINAL.has(state?.status)) throw Error('EDA supervisor startup ended ('+state.status+'）：' + (state.lastError || 'Check supervisor.log'));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('No EDA supervisor heartbeat within 30 seconds. Log: ' + paths.supervisorLog);
}

function restoreEngineSnapshot(session, priorId, destination) {
  const {run:prior,paths}=readRun(session,priorId);
  if (!prior.components) throw Object.assign(Error('ENGINE_UNAVAILABLE: a legacy snapshot cannot identify the original release'),
    {code:'ENGINE_UNAVAILABLE'});
  verifyExecution(session.workspace,paths.dir,prior,readJson(paths.configFile));
  const root=path.join(runPaths(session,priorId).dir,'engine');
  const manifest=readJson(path.join(root,'snapshot-manifest.json'));
  const expected=prior.begin?.execution_code_sha256;
  if(!manifest?.files || !expected || manifest.sha256!==expected ||
      crypto.createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex')!==expected)
    throw Error('Frozen engine manifest has changed');
  for(const [name,hash] of Object.entries(manifest.files)){
    if(path.isAbsolute(name)||name.split(/[\\/]/).some(part=>!part||part==='.'||part==='..'))throw Error('Invalid frozen engine path');
    const source=path.join(fs.realpathSync(root),name), target=path.join(destination,name);
    if(path.relative(source,fs.realpathSync(source)))throw Error('Linked frozen engine file: '+name);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(source,target);
    if(digest(target)!==hash)throw Error('Frozen engine file has changed: '+name);
  }
  atomicJsonWrite(path.join(destination,'snapshot-manifest.json'),manifest);
  return prior;
}

/**
 * Start a durable run: write the immutable identity + supervisor config, spawn
 * the detached supervisor, then send the `begin` request and wait for the real
 * engine admission result.
 */
export async function startRun(session, {tag, begin, projectFolder, designInputDir, frozenEngineRunId=null, stage = {enabled: false}, signal, beforeBegin, bridgeCommand = null, idleMs = null, actionTimeoutMs = null, cancelGraceMs = null} = {}) {
  assertWritable(session);
  signal?.throwIfAborted();
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(tag || ''))) throw Error('Invalid EDA run tag');
  // A new managed engine always needs a valid installation receipt. Wait
  // before creating its run directory, freezing paths or pinning Docker.
  await getHost().ensureRuntime?.(signal);
  const task=session.task?.();
  if(task && designInputDir){
    const root=session.taskDir, version='v'+task.version;
    const dir=session.runsDir;
    const entries=fs.existsSync(dir)?fs.readdirSync(dir,{withFileTypes:true}):[];
    const previous=entries.filter(entry=>entry.isDirectory())
      .map(entry=>readJson(path.join(dir,entry.name,'run.json'))).filter(Boolean)
      .filter(row=>row.designInputDir && /^[A-Za-z0-9_-]{1,60}$/.test(row.tag) && row.sessionId===session.sessionId)
      .sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
    begin={...begin,interfaceLock:path.join(root,'versions',version,'port-interface.json'),
      interfaceHistory:previous.map(row=>row.tag)};
  }
  const runId = 'run-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const nativeFlow=['native','ssh'].includes(begin?.flowProfile?.runtime);
  const executionPath=file=>nativeFlow?file:linuxPath(file,session.provider.distro,{container:!!begin?.flowProfile?.adapters});
  let artifactProjectRoot = null;
  if (stage.enabled && process.env.EDA_STUDIO_SKIP_STAGE !== '1' && !bridgeCommand && !envBridgeCommand()) {
    artifactProjectRoot = fs.realpathSync(session.cwd);
    begin = {...begin, projectArtifacts: {
      root: await executionPath(artifactProjectRoot),
      engineRun: engineRunDir(session.workspace, tag),
      runId,
    }};
  }
  const paths = runPaths(session, runId);
  fs.mkdirSync(paths.requestsDir, {recursive: true});
  fs.mkdirSync(paths.responsesDir, {recursive: true});
  const command = bridgeCommand?.length ? bridgeCommand : envBridgeCommand();
  let engineSnapshot=null;
  let engine, priorDocker;
  if (!command) {
    engineSnapshot=path.join(paths.dir,'engine');
    fs.mkdirSync(engineSnapshot,{recursive:true});
    if(frozenEngineRunId){
      const prior = restoreEngineSnapshot(session,frozenEngineRunId,engineSnapshot);
      priorDocker = prior.docker;
      engine = selectEngine(session.workspace,prior.components);
      begin = {...begin,execution_code_sha256:prior.begin.execution_code_sha256};
    }else{
      engine = selectEngine(session.workspace);
      const engineSource=engineDirectory(engine.root);
      for (const name of inventory.engineFiles(engineSource, begin.flowProfile)) {
        const target = path.join(engineSnapshot, name);
        fs.mkdirSync(path.dirname(target), {recursive:true});
        fs.copyFileSync(path.join(engineSource, name), target);
      }
      if(begin.flowProfile?.toolchain)
        atomicJsonWrite(path.join(engineSnapshot,'orfs-lock.json'),begin.flowProfile.toolchain.lock);
      atomicJsonWrite(path.join(engineSnapshot,'execution-root.json'),{
        workspace:await executionPath(session.workspace),
      });
      const files={};
      const index=directory=>{
        for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
          const file=path.join(directory,entry.name);
          if(entry.isDirectory())index(file);
          else if(entry.isFile())files[path.relative(engineSnapshot,file).replaceAll('\\','/')]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        }
      };
      index(engineSnapshot);
      const sha256=crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
      atomicJsonWrite(path.join(engineSnapshot,'snapshot-manifest.json'),{sha256,files});
      begin={...begin,execution_code_sha256:sha256};
    }
  }
  engine ??= selectEngine(session.workspace,null,command);
  const components = runComponents(engine,begin,RUN_SCHEMA);
  const docker = priorDocker ?? pinDocker({engineSnapshot,components,begin});
  const run = {
    schema: RUN_SCHEMA, components, docker, runId, tag, sessionId: session.sessionId, sessionKey: session.key,
    workspace: session.workspace, projectFolder, artifactProjectRoot, taskDir: session.taskDir, sessionDir: session.dir,
    designInputDir, begin,engineSnapshot, taskId:task?.id??null, taskVersion:task?.version??null,
    source:actionOrigin(), createdAt: new Date().toISOString(), pluginVersion: PLUGIN_VERSION,
    host: {pid: process.pid, node: process.version},
  };
  atomicJsonWrite(paths.stateFile, {schema:RUN_SCHEMA,runId,tag,status:'starting',
    startedAt:run.createdAt,updatedAt:run.createdAt,actions:[],engineState:null,supervisorPid:null,lastError:null});
  atomicJsonWrite(paths.runFile, run);
  linkOperation(paths,{runId,tag,action:'launch'});
  // The supervisor stages frozen inputs for the Docker mount at launch.
  // Fake-bridge tests can skip staging while exercising the same lifecycle.
  const effectiveStage = process.env.EDA_STUDIO_SKIP_STAGE === '1' ? {enabled: false, skippedForTest: true} : stage;
  const beginTimeoutMs=begin?.recovery_checkpoint ? Math.max(BEGIN_TIMEOUT_MS(), 30*60*1000) : BEGIN_TIMEOUT_MS();
  const config = {
    schema: RUN_SCHEMA, components, docker, runId, runDir: paths.dir, artifactProjectRoot, workspace: session.workspace, distro: session.provider.distro,
    tag, begin,engineSnapshot, stage: effectiveStage, requestsDir: paths.requestsDir, responsesDir: paths.responsesDir,
    stateFile: paths.stateFile, runFile: paths.runFile, heartbeatFile: paths.heartbeatFile,
    controlFile: paths.controlFile, bridgeLog: paths.bridgeLog, supervisorLog: paths.supervisorLog,
    idleMs: Number.isFinite(idleMs) ? idleMs : RUN_IDLE_MS(), heartbeatMs: 2000, beginTimeoutMs,
  };
  if (command) config.bridgeCommand = command;
  // A restored snapshot or an external bridge may predate in-engine input verification.
  config.verifyInEngine = !frozenEngineRunId && !config.bridgeCommand;
  config.actionTimeoutMs = Number.isFinite(actionTimeoutMs) ? actionTimeoutMs
    : Math.max(4 * 3600 * 1000, (Number(begin?.timeout) || DEFAULT_STAGE_TIMEOUT_SECONDS) * 1000 + 300000);
  const cancelGrace = Number.isFinite(cancelGraceMs) ? cancelGraceMs : CANCEL_GRACE_MS();
  config.cancelGraceMs = cancelGrace;
  const supervisor = await launchSupervisor(session, paths, config);
  // Waiting for a heartbeat yields to other Host work. Keep the final check
  // synchronous through publication of the request, including on SSH runs.
  try {
    assertWritable(session);
    if (beforeBegin && beforeBegin(runId) !== true) throw Error('DENIED');
    signal?.throwIfAborted();
  } catch (cause) {
    // No request has been published, so there is no engine or remote job to
    // cancel. Stop only this launch's idle child and wait before taking over
    // its state file. Never recover a PID from disk for this cleanup.
    const error = Object.assign(Error(cause?.message ?? String(cause), {cause}), {
      code: 'EDA_EXECUTION_FAILED',
    });
    try {
      if (supervisor.exitCode === null && supervisor.signalCode === null) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('No supervisor exit receipt')), 5000);
          supervisor.once('exit', () => { clearTimeout(timer); resolve(); });
          supervisor.once('error', failure => { clearTimeout(timer); reject(failure); });
          supervisor.kill('SIGKILL');
        });
      }
      const at = new Date().toISOString();
      atomicJsonWrite(paths.stateFile, {...readRecoveryRecord(paths.stateFile), status:'cancelled',
        action:null, completedAt:at, updatedAt:at, cancelSource:'rule-controller',
        terminationCategory:'cancelled', lastError:error.message});
    } catch (cleanup) {
      appendLog(paths.supervisorLog, 'Failed to stop supervisor before begin: ' + cleanup.message);
    }
    throw error;
  }
  const request = writeRequest(paths, 'begin', begin, run);
  const result = await waitForResponse(paths, request, {signal, timeoutMs: beginTimeoutMs, session, runId});
  session.currentRunId = runId;
  session.persist({currentRunId: runId, currentTag: tag});
  session.log(`durable run ${runId} started (tag ${tag})`);
  return {runId, tag, result, live: true};
}

/** Send one action to a live durable run and wait for its real response. */
export async function sendRunRequest(session, runId, action, args = {}, {signal, timeoutMs} = {}) {
  assertWritable(session);
  signal?.throwIfAborted();
  let recovered = readRun(session, runId);
  if (RESUME_ACTIONS.has(action) && (canResumeRun(recovered) || resumptions.has(recovered.paths.dir)))
    recovered=await resumeRun(session,runId,{signal});
  signal?.throwIfAborted();
  if(recovered.state?.status==='cancelling'){
    if(action==='state')return recovered.state.engineState;
    throw Object.assign(Error('RUN_CANCELLING: wait for the current worker to stop before recovery'),{code:'RUN_CANCELLING'});
  }
  if (!recovered.live) {
    const error = Error('Persistent EDA run inactive (status: ' + recovered.status + '). Use eda_status to inspect the run. Preserve evidence if starting again with eda_begin.');
    error.code = 'RUN_NOT_LIVE';
    error.status = recovered.status;
    throw error;
  }
  const paths = recovered.paths;
  if (isRenewable(recovered.run.begin?.verificationPolicy) && recovered.state?.status==='running' &&
      PROGRESS_ACTIONS.has(recovered.state.action)) {
    if (action==='state') return recovered.state.engineState;
    if (PROGRESS_ACTIONS.has(action)) return runningResponse(runId,recovered.state.actionId);
  }
  if (recovered.run.components && !['state','read','inspect','next','close','cancel'].includes(action)) {
    if (recovered.run.docker) await getHost().ensureRuntime?.(signal);
    verifyExecution(session.workspace,paths.dir,recovered.run,readJson(paths.configFile));
  }
  const request = writeRequest(paths, action, args, recovered.run);
  const effectiveTimeout = recovered.run.begin?.model_supervised && PROGRESS_ACTIONS.has(action) ? 20000 :
    timeoutMs ?? Math.max(PROXY_TIMEOUT_MS(), (Number(recovered.run.begin?.timeout) || DEFAULT_STAGE_TIMEOUT_SECONDS) * 1000 + 360000);
  return waitForResponse(paths, request, {signal, timeoutMs: effectiveTimeout, session, runId});
}

/** Current run for the session: the in-memory pointer or the newest active run. */
export function currentRun(session) {
  if (session.currentRunId) {
    try {
      const recovered = readRun(session, session.currentRunId);
      return recovered;
    } catch {
      session.currentRunId = null;
    }
  }
  const runs = listRuns(session, {limit: 100});
  const active = runs.find(row => ACTIVE.has(row.status) || row.live);
  if (active) {
    session.currentRunId = active.runId;
    return readRun(session, active.runId);
  }
  return null;
}

/** Best-effort cancellation: control file -> engine cancel -> interrupt fallback. */
export async function cancelRun(session, runId, {waitMs = 30000,source=actionOrigin()} = {}) {
  assertWritable(session);
  const recovered = readRun(session, runId);
  if (recovered.terminal && !canResumeRun(recovered)) return summarizeRun(recovered);
  const {run, paths} = recovered;
  linkOperation(paths,{runId,tag:run.tag,action:'cancel'});
  if(readJson(paths.controlFile)?.action!=='cancel')
    atomicJsonWrite(paths.controlFile, {action: 'cancel', source, at: new Date().toISOString()});
  try {
    const control = path.join(engineRunDir(session.workspace, run.tag), 'desktop-control.json');
    atomicJsonWrite(control, {action: 'cancel', at: new Date().toISOString(), reason: 'dsh host requested stop'});
  } catch {}
  if(recovered.state?.closeReason==='ssh-detached')await resumeRun(session,runId);
  if(run.begin?.flowProfile?.runtime==='ssh'){
    // An idle bridge normally acknowledges EOF immediately. Give the owner a
    // bounded chance to publish the real terminal receipt, never infer one.
    const until=Date.now()+(recovered.status==='idle'?Math.min(waitMs,5000):0);
    let next=readRun(session,runId);
    while(!next.terminal && Date.now()<until){
      await new Promise(resolve=>setTimeout(resolve,75));
      next=readRun(session,runId);
    }
    return next.terminal && !canResumeRun(next) ? summarizeRun(next) :
      {...summarizeRun(next),remoteCancellation:'pending'};
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const next = readRun(session, runId);
    if (TERMINAL.has(next.status) || next.status === 'failed') return summarizeRun(next);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  // The supervisor acknowledged nothing in time; never claim a stop that did not
  // happen. Kill the known process trees and mark the run interrupted instead.
  const latest = readRun(session,runId);
  const heartbeat = latest.heartbeat || {};
  const cancelAge = Date.now()-Date.parse(latest.state?.cancelRequestedAt || '');
  if (latest.terminal || (latest.live && latest.status==='cancelling' && cancelAge>=0 && cancelAge<120000 &&
      !pidAlive(Number(heartbeat.bridgePid)))) return summarizeRun(latest);
  for (const pid of [heartbeat.bridgePid, heartbeat.pid]) if (pid) killTree(Number(pid));
  const state = readRecoveryRecord(paths.stateFile) || {};
  if (TERMINAL.has(state.status)) return summarizeRun(readRun(session,runId));
  atomicJsonWrite(paths.stateFile, {...state, status: 'interrupted', previousStatus: state.status ?? null,
    terminationCategory:'executor_failure',cancelSource:source,cancelCategory:cancelCategory(source),
    discoveredAt: new Date().toISOString(), lastError: 'Cancellation timed out. Terminated known processes and marked the run interrupted without claiming acceptance.'});
  return summarizeRun(readRun(session, runId));
}

/** Classic-style turn close: write the real summary, then terminal `closed`. */
export async function closeRun(session, runId, {signal} = {}) {
  assertWritable(session);
  const recovered = readRun(session, runId);
  if (recovered.terminal) return summarizeRun(recovered);
  if (!recovered.live) return summarizeRun(recovered);
  try {
    await sendRunRequest(session, runId, 'close', {model_calls: 0}, {signal, timeoutMs: 120000});
  } catch {}
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const next = readRun(session, runId);
    if (TERMINAL.has(next.status)) return summarizeRun(next);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return summarizeRun(readRun(session, runId));
}
