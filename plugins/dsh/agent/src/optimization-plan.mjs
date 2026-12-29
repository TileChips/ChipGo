import {sessionIdentity} from '../../shared/session-id.cjs';
import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import {recordedOrfsPdk,PDK_PLATFORMS} from '../../../../engine/runner/platforms.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {
  orfsCheckpointOrder,
  orfsParameters,
  taskParameterLocks,
  adapterCheckpoints,
  adapterRules,
  optimizationPatch,
  parameterValue,
} from '../../../../engine/runner/api/planning.mjs';
import {implementationResults} from '../../../../engine/runner/api/results.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {confirmedFlow,flowStages as checkpointOrder,isBuiltinOrfs} from '../../../../engine/runner/api/execution.mjs';
import {confined, digest} from '../../../../engine/runner/api/projects.mjs';
import {atomicJsonWrite, dshRuntimeRoot, readJson, sessionKey} from './state.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const folder = n => `attempt-${String(n).padStart(2,'0')}`;
const key = sessionIdentity;
const record = (root, file) => {
  try { return readJson(confined(root,file)); } catch { return null; }
};

export function optimizationSessionDir(workspace, sessionId) {
  const runtime = dshRuntimeRoot(workspace);
  for (const name of new Set([sessionKey(sessionId),`session-${key(sessionId)}`,key(sessionId)])) {
    try {
      const dir = confined(runtime,name);
      if (key(record(dir,'session.json')?.sessionId) === key(sessionId)) return dir;
    } catch { /* Older conversations may use the alternate key. */ }
  }
  throw Error('Unknown optimization conversation');
}

export function optimizationCatalog({root, attempt, sessionDir, runId}) {
  const current = record(sessionDir,'session.json');
  const task = record(sessionDir,'task/task.json');
  const identity = record(root,`${folder(attempt)}/input/task-requirements.json`);
  const config = record(root,`${folder(attempt)}/input/config.json`);
  const state = record(sessionDir,`runs/${runId}/state.json`);
  const locked = taskParameterLocks(task);
  const profile = record(root,'manifest.json')?.flowProfile;
  const registered = Boolean(profile?.adapters);
  const rules = registered ? adapterRules(profile) : null;
  let supported = Boolean(config && identity);
  if (registered) {
    try {
      const frozen = confirmedFlow(path.join(sessionDir,'task'), task);
      supported &&= Boolean(task?.definition?.flowDigest && Object.keys(rules).length &&
        canonical(frozen) === canonical(profile));
    } catch { supported = false; }
  } else {
    supported &&= isBuiltinOrfs(profile?.id) && isBuiltinOrfs(task?.definition?.flowProfile);
  }
  const technology = registered ? null : PDK_PLATFORMS[recordedOrfsPdk(config?.PDK)];
  if (!registered && !technology) supported = false;
  const latest = current?.currentRunId === runId && state?.engineState?.attempt === attempt;
  const sameTask = task?.requirementsStatus === 'confirmed' && task.id && identity?.id === task.id &&
    identity.version === task.version && typeof task.requirementHash === 'string' && task.requirementHash !== '' &&
    identity.requirementHash === task.requirementHash;
  const active = ['running','starting','preparing','queued','cancelling'].includes(state?.status) || Boolean(state?.action);
  const accepted = record(root,`${folder(attempt)}/verdict.json`)?.passed === true && state?.engineState?.current_verdict?.passed === true;
  if (registered && accepted) {
    try { supported &&= implementationResults(path.join(root,folder(attempt))).accepted === true; }
    catch { supported = false; }
  }
  const failed = state?.engineState?.failed === true || state?.engineState?.current_verdict?.passed === false || state?.engineState?.result_status === 'FAIL';
  const availability = !supported ? 'unsupported' : !latest || !sameTask ? 'historical' : active || !accepted && !failed ? 'busy' : 'available';
  if (registered) {
    const parameters = Object.entries(rules).map(([name, rule]) => ({
      name, ...rule, value:parameterValue(config,name,rule) ?? null,
      readOnly:availability !== 'available' || Object.hasOwn(locked,name),
    }));
    return {availability,parameters,mode:accepted?'new-run':'restart',identity,config,task,locked,profile,rules};
  }
  const {implementation,frozen,readmission,orfsTcl}=orfsParameters();
  // Keep the spelling of a frozen run. New configurations see only the
  // headroom names, and either spelling of a lock protects the same value.
  const display=new Map(Object.entries(implementation).filter(([,spec])=>spec.aliasFor)
    .map(([alias,spec])=>[spec.aliasFor,Object.hasOwn(config??{},alias)?alias:spec.aliasFor]));
  const visible=key=>display.get(implementation[key]?.aliasFor??key)??key;
  const fixed=new Map(Object.entries(locked).map(([key,value])=>[visible(key),value]));
  const names = [...new Set([...Object.keys(implementation),...frozen,...fixed.keys(),...readmission].map(visible))]
    .filter(key=>!orfsTcl.includes(key) || Object.hasOwn(config ?? {},key));
  const parameters = names.map(name => ({name, ...implementation[name], value:config?.[name] ?? fixed.get(name) ?? null,
    allowedLayers:implementation[name]?.layers?.[recordedOrfsPdk(config?.PDK)],
    readOnly:frozen.includes(name) || fixed.has(name) || readmission.includes(name) || name==='DRC_CELL_REPLACEMENTS' || availability !== 'available' ||
      ['ANTENNA_BUFFER_PORTS','ANTENNA_BUFFER_MACRO_OUTPUTS','ANTENNA_BUFFER_MACRO_TIES','DRC_CELL_REPLACEMENTS','ELECTRICAL_UPSIZE'].includes(name) && !technology?.cellRepairs.includes(name)}));
  return {availability, parameters, mode:accepted ? 'new-run' : 'restart', identity, config, task, locked};
}

function checkpointFor(root, attempt, limit, workspace, branch, changes) {
  const boundaries=orfsCheckpointOrder();
  for (const stage of boundaries.slice(0,boundaries.indexOf(limit)+1).reverse()) {
    const relative = `${folder(attempt)}/checkpoints/${stage}.json`;
    const receipt = record(root,relative);
    if (Object.keys(changes).some(key=>receipt?.script_uses?.[key] &&
        boundaries.indexOf(stage)>=boundaries.indexOf(receipt.script_uses[key]))) continue;
    if (!receipt?.controller || !receipt.files || !receipt.inputs || receipt.stage !== stage || !Number.isInteger(receipt.completed)) continue;
    try {
      if (Object.entries(receipt.controller).some(([name,value]) => digest(confined(branch?.engine ?? engineDirectory(workspace),name)) !== value)) continue;
      const config = record(root,`${folder(attempt)}/input/config.json`);
      const locks = record(root,`${folder(attempt)}/input-lock.json`);
      if (canonical(config) !== canonical(receipt.config) || canonical(locks) !== canonical(receipt.inputs)) continue;
      const nonConfigChanged = Object.entries(receipt.inputs).some(([name,value]) => name !== 'config.json' && digest(confined(root,`${folder(attempt)}/input/${name}`)) !== value);
      // SSH keeps sealed ODBs server-side. The frozen engine rehashes every
      // member before restoration. Never infer a local file from its name.
      if (nonConfigChanged || !branch?.remote && Object.entries(receipt.files).some(([name,sha])=>{
        const file=confined(root,`${folder(attempt)}/${name}`);
        return !fs.statSync(file).isFile() || branch && digest(file)!==sha;
      })) continue;
      return {stage, completed:receipt.completed, sha256:digest(confined(root,relative))};
    } catch { /* A missing or changed checkpoint cannot be proposed. */ }
  }
  return null;
}

export function previewOptimization(scope, edits, reason, options = {}) {
  const {root,attempt,workspace,runId} = scope;
  const catalog = optimizationCatalog(scope);
  if (scope.branch) {
    const {identity,task}=catalog;
    if(!task || !identity?.requirementHash || identity.id!==task.id || identity.version!==task.version ||
       identity.requirementHash!==task.requirementHash || task.requirementsStatus!=='confirmed' ||
       catalog.availability==='unsupported')throw Error('Branch contract mismatch');
  } else if (catalog.availability !== 'available') throw Error('The selected attempt is no longer available for parameter optimization');
  if (!edits || typeof edits!=='object' || Array.isArray(edits) || Object.keys(edits).length > 40) throw Error('Invalid optimization changes');
  if (Buffer.byteLength(JSON.stringify(edits)) > 1024 * 1024) throw Error('Optimization parameters exceed 1 MiB. Split large lists into smaller batches.');
  const changes = Object.fromEntries(Object.entries(edits).filter(([name,value]) => canonical(parameterValue(catalog.config,name,catalog.rules?.[name])) !== canonical(value)));
  if (!Object.keys(changes).length) throw Error('Change at least one implementation parameter');
  const validated = optimizationPatch(catalog.profile,catalog.config,changes,catalog.task);
  const earliestStage = validated.earliestStage;
  const requestedStage = options.startStage || earliestStage;
  if (!checkpointOrder.includes(requestedStage) || checkpointOrder.indexOf(requestedStage)>checkpointOrder.indexOf(earliestStage))
    throw Error('Restart stage must precede or match the first affected stage');
  const limit = options.startStage && requestedStage!==earliestStage
    ? checkpointOrder[checkpointOrder.indexOf(requestedStage)-1] : validated.latestAllowed;
  const selected = options.checkpointStage;
  const boundaries=catalog.profile ? checkpointOrder : orfsCheckpointOrder();
  if (selected !== undefined && (!boundaries.includes(selected) ||
      boundaries.indexOf(selected)>boundaries.indexOf(limit)))
    throw Error('Checkpoint is downstream of the changed dependency');
  const checkpoint = catalog.profile
    ? adapterCheckpoints(path.join(root,folder(attempt)),catalog.profile,selected??limit)[0] ?? null
    : checkpointFor(root,attempt,selected??limit,workspace,scope.branch,changes);
  if (selected !== undefined && checkpoint?.stage!==selected)
    throw Error('Selected checkpoint is unavailable or has changed');
  const nextStage = checkpoint && catalog.profile ? checkpointOrder[checkpoint.completed] : checkpoint ? orfsParameters().orfsCheckpoints[boundaries[boundaries.indexOf(checkpoint.stage)+1]]?.stage ?? 'signoff' : 'synthesis';
  const plan = {runId,attempt,taskId:catalog.identity.id,taskVersion:catalog.identity.version,requirementHash:catalog.identity.requirementHash,
    ...(catalog.profile ? {flowDigest:catalog.profile.digest} : {}),
    mode:catalog.mode, changes, reason:String(reason ?? '').trim(), configHash:hash(catalog.config), earliestStage, checkpoint, nextStage,
    ...(options.direct ? {direct:true,startStage:requestedStage} : {})};
  return {...plan,revision:hash(plan)};
}

export function saveOptimizationRequest(sessionDir, plan) {
  const directory = confined(sessionDir,'optimization-requests',true);
  fs.mkdirSync(directory,{recursive:true});
  const target = confined(directory,`${plan.revision}.json`,true);
  if (!fs.existsSync(target)) atomicJsonWrite(target,plan);
  return plan.revision;
}

export function readOptimizationRequest(session, requestId) {
  if (!/^[a-f0-9]{64}$/.test(requestId ?? '')) throw Error('Invalid optimization request ID');
  const plan = record(session.dir,`optimization-requests/${requestId}.json`);
  if (!plan || plan.revision !== requestId) throw Error('Optimization request was not found in this conversation');
  const {revision,...body} = plan;
  if (hash(body) !== revision) throw Error('Optimization request was changed');
  return plan;
}
