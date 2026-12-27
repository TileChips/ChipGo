import fs from 'node:fs';
import path from 'node:path';
import {projectMetadataName, confined, digest} from '../../../../../engine/runner/api/projects.mjs';
import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {confirmedFlow, resolveFlow, executionTarget, readExecutionTarget, sshHostAlias} from '../../../../../engine/runner/api/execution.mjs';
import {commandEvidence} from '../../../../../engine/runner/api/evidence.mjs';
import {readJson} from '../state.mjs';
import {summarizeRun, canResumeRun, engineRunDir} from '../runs.mjs';
import {runPort} from '../run-port.mjs';
import {runCommand} from '../preflight.mjs';
import {compactAdvanceResult} from '../advance-result.mjs';
import {reportText, TEXT_EVIDENCE} from '../report-text.mjs';
import {progressVersion} from '../run-progress.mjs';

export const MAX_TEXT = 24000;
export const RUN_EVIDENCE_SUFFIX = TEXT_EVIDENCE;
export function runEvidencePath(job,relative){
  // Verifier artifact paths are relative to the attempt; accept that documented
  // input/... form too, and always return the resolved run-relative path.
  if(typeof relative==='string'&&relative.startsWith('input/')&&!fs.existsSync(path.join(job,relative))){
    const attempt=readJson(path.join(job,'status.json'),{})?.attempt;
    if(Number.isSafeInteger(attempt)&&attempt>0)relative=`attempt-${String(attempt).padStart(2,'0')}/`+relative;
  }
  return {file:confined(job,relative),relative};
}

export function engineEvidenceRead(workspace, tag, relative, options={}) {
  const job = engineRunDir(workspace, tag);
  if (!fs.existsSync(job)) throw Error('Run directory missing: ' + tag);
  const resolved=runEvidencePath(job,relative),file=resolved.file;
  if (!RUN_EVIDENCE_SUFFIX.test(file)) throw Error('Select a text evidence file, e.g. .json, .log, .rpt or .mk');
  if (!fs.statSync(file).isFile()) throw Error('Select a file');
  return {tag, path: resolved.relative, sha256: digest(file), ...reportText(file,options)};
}

export function projectEvidenceRead(session, relative) {
  const root = session.projectOrThrow().root;
  const file = confined(root, relative);
  if (!fs.statSync(file).isFile()) throw Error('Evidence must be a file');
  return {path: relative, scope: 'project', sha256: digest(file)};
}

export function commandEvidenceRead(session, reference) {
  const file = commandEvidence(session.traceDir, reference);
  return {path: file, scope: 'command', sha256: digest(file)};
}

export function ownedTags(session) {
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

export function bindTag(session, tag) {
  const record = readJson(session.sessionFile, null) || {};
  const tags = new Set(record.boundTags || []);
  tags.add(tag);
  session.persist({currentTag: tag, boundTags: [...tags]});
}

export function flowState(recovered) {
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

export async function raceAbort(promise, session, exec, instance) {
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

export function taskOf(session) {
  const task = session.task();
  if (!task) throw Error('No task work copy. Use project_prepare to select the design directory or supply project_path in task_propose or eda_environment.');
  return task;
}

export const draftTarget=session=>readJson(path.join(session.dir,'requested-execution-target.json'),undefined)?.target;
export function projectSelection(task) {
  if (!task?.workFolder) return {};
  const exists = name => fs.existsSync(path.join(task.workFolder,name));
  const file = projectMetadataName('flow',exists);
  if (!exists(file)) return {};
  const selection=readJson(confined(task.workFolder,file),null);
  if(typeof selection?.flowProfile!=='string')throw Error(file+' requires a registered flowProfile ID');
  return selection;
}
export function sessionFlow(session,profile) {
  const task=session.task();
  if(task?.definition?.flowProfile)return confirmedFlow(session.taskDir,task);
  const selection=projectSelection(task);
  return resolveFlow(profile??selection.flowProfile,null,draftTarget(session),selection.toolchain);
}
export async function proposalTarget(request) {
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

export const requireLiveRun = (session,run) => {
  const active = run ? runPort(session).readRun(run) : runPort(session).currentRun();
  if (!active) throw Error('No EDA run. Use eda_begin to freeze inputs and start the persistent flow.');
  if (!active.live && !canResumeRun(active)) {
    throw Error('Persistent EDA run unavailable (status: ' + active.status + '). Inspect eda_recover and use eda_restart(design, reason) for readmission.');
  }
  return active;
};
