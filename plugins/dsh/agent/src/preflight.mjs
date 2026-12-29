import {unifiedLock} from '../../../../engine/runner/backends.cjs';
import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
// Full-flow environment readiness probe for the EDA host plugin.
//
// The probe inspects the workspace checkout, Docker and the pinned tool
// image, then persists ONE bounded record for the workbench at
//   <workspace>/desktop/eda/.runtime/dsh/<session-key>/preflight.json
// The record is a projection of real probe results, never an acceptance claim.
//
// Contract: environment absence must NEVER throw. Every check degrades to
// pass/fail/warn/skip with bounded detail and actionable remediation text, and
// each child process is bounded by a hard timeout and a captured-output cap.
import fs from 'node:fs';
import toolchains from '../../../../engine/runner/toolchain.cjs';
import engineInventory from '../../../../engine/runner/engine-inventory.cjs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {adapterFailureLabel} from './evaluation-events.mjs';
import {randomUUID} from 'node:crypto';
import {linuxPath} from '../../../../engine/runner/api/execution.mjs';
import {atomicJsonWrite} from './state.mjs';
import transport from '../../../../engine/runner/environment-command.cjs';
import {getHost} from './host-services.cjs';

export const PREFLIGHT_SCHEMA = 1;
/** File name inside the per-Session state directory. */
export const PREFLIGHT_FILE = 'preflight.json';

const DOCKER_TIMEOUT_MS = 15000;
const IMAGE_TIMEOUT_MS = 30000;
const MAX_DETAIL_CHARS = 2000;
const MAX_REMEDIATION_CHARS = 800;
const MAX_CAPTURE_CHARS = 16 * 1024;

// The first local resolution identifies the target. Resolve it again after
// setup so a draft pins the verified image, never the generic ORFS lock.
export async function runtimeFlow(resolve, signal) {
  const flow = resolve();
  const {ensureRuntime} = getHost();
  if (!ensureRuntime || ['ssh', 'native'].includes(flow?.runtime)) return flow;
  const pending = process.env.CHIPGO_RUNTIME_DEFERRED === '1';
  await ensureRuntime(signal);
  return pending ? resolve() : flow;
}

export function runtimeFailure(error, {workspace, distro, now = new Date()}) {
  return {
    schema: PREFLIGHT_SCHEMA, at: now.toISOString(), workspace, distro,
    checks: [check('docker-runtime', 'Docker runtime', 'fail', error.message,
      'Check Docker and retry the environment check to prepare the toolchain.')],
    passed: false, summary: 'Docker runtime unavailable',
  };
}

function controllerPython(platform) {
  const python = process.env.CHIPGO_ENGINE_PYTHON;
  if (getHost().ensureRuntime && path.isAbsolute(python || '')) return python;
  return transport.nativePython(platform);
}

function clip(text, limit = MAX_DETAIL_CHARS) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const normalized = value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  return normalized.length > limit ? normalized.slice(0, limit) + '…' : normalized;
}

function check(id, label, status, detail, remediation = null) {
  return {
    id,
    label,
    status,
    detail: clip(detail),
    remediation: remediation === null ? null : clip(remediation, MAX_REMEDIATION_CHARS),
  };
}

/**
 * One bounded child process. Resolves with the exit code, captured output and a
 * timeout flag; it never rejects, so callers can always degrade to a check.
 */
export function runCommand(executable, args, {timeoutMs = DOCKER_TIMEOUT_MS} = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(executable, args, {env: transport.toolEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    } catch (error) {
      resolve({code: null, timedOut: false, error: String(error?.message || error), stdout: '', stderr: ''});
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const append = (current, chunk) => {
      const next = current + chunk.toString();
      return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next;
    };
    const finish = (error, code, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({code, timedOut, error: error ? String(error?.message || error) : null, stdout, stderr});
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null, null, true);
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', chunk => { stderr = append(stderr, chunk); });
    child.once('error', error => finish(error, null));
    child.once('close', code => finish(null, code));
  });
}

export function resolvePinnedImage(workspace, flow) {
  const source = path.relative(workspace, path.join(engineDirectory(workspace), 'orfs-lock.json')).split(path.sep).join('/');
  try {
    const lock = flow?.toolchain?.lock ?? unifiedLock(JSON.parse(fs.readFileSync(path.join(workspace, source), 'utf8')));
    const {image, image_id:expectedId} = toolchains.validate(lock);
    if (typeof image === 'string' && /@sha256:[0-9a-f]{64}$/.test(image) && /^sha256:[0-9a-f]{64}$/.test(expectedId ?? '')) {
      return {image, expectedId, source:flow?.toolchain?.id??source, lock, error:null};
    }
  } catch {}
  return {image:null,source,error:'The ORFS image lock is missing or invalid'};
}

async function execInEnvironment(exec, platform, distro, argv, timeoutMs) {
  const command = transport.environmentCommand(argv,distro,platform);
  return exec(command.executable,command.args,{timeoutMs});
}

/** Bounded "why did this command fail" text for check details. */
function commandFailure(result) {
  if (result.timedOut) return 'Command timed out';
  if (result.error) return result.error;
  const output = [result.stderr, result.stdout].map(value => (value || '').trim()).filter(Boolean).join('\n');
  if (output) return output;
  return result.code === null ? 'No command exit code' : `Exit code ${result.code}`;
}

async function collect({workspace, distro, deep, platform, exec, now, inspectRuntime, flow}) {
  const checks = [];

  // 1. Workspace engine files: without these no full flow can be admitted.
  try {
    const required = ['engine.py', 'harness_bridge.py', 'verify.py'];
    const missing = required.filter(name => {
      try { return !fs.statSync(path.join(engineDirectory(workspace), name)).isFile(); } catch { return true; }
    });
    checks.push(missing.length
      ? check('workspace-files', 'Workspace engine files', 'fail',
        `Missing ${missing.join(' / ')} (${engineDirectory(workspace)})`,
        'Restore the full checkout. Require engine.py, harness_bridge.py and verify.py before starting EDA.')
      : check('workspace-files', 'Workspace engine files', 'pass', 'engine.py / harness_bridge.py'));
  } catch (error) {
    checks.push(check('workspace-files', 'Workspace engine files', 'fail', commandFailure({error: error?.message}), 'Check workspace read permissions.'));
  }

  // Probe the selected local Docker engine on every platform.
  const pinned = resolvePinnedImage(workspace, flow);
  if (inspectRuntime) {
    try {
      const probe = await execInEnvironment(exec, platform, distro, ['docker','info','--format','{{.ServerVersion}}'], DOCKER_TIMEOUT_MS);
      checks.push(probe.code===0 && probe.stdout?.trim() && !probe.timedOut
        ? check('docker-engine','Docker service','pass',probe.stdout)
        : check('docker-engine','Docker service','fail',commandFailure(probe),'Start Docker and check access to the local engine.'));
    } catch (error) {
      checks.push(check('docker-engine','Docker service','fail',error.message,'Check the configured Docker runtime and its service.'));
    }
  }
  if (!pinned.image) {
    checks.push(check('docker-image', 'Pinned tool image', 'fail',
      `Cannot parse pinned image configuration: ${pinned.error || 'unknown error'}`,
      'Check the engine image pin in orfs-lock.json before running the flow.'));
  } else {
    const localImage = pinned.expectedId ?? pinned.image;
    try {
      const result = await execInEnvironment(exec, platform, distro,
        ['docker', 'image', 'inspect', localImage, '--format', '{{.Id}}'], IMAGE_TIMEOUT_MS);
      const imageId = (result.stdout || '').trim().split(/\s+/).filter(Boolean)[0] || null;
      if (result.timedOut || result.code !== 0) {
        checks.push(check('docker-image', 'Pinned tool image', 'fail',
          `docker image inspect ${pinned.image} failed (${commandFailure(result)})`,
          pinned.image.startsWith('chipgo/eda-runtime@')
            ? 'Restore the verified local runtime image or import its offline archive. Repeat the environment check.'
            : `Check the local Docker engine and run docker pull ${pinned.image}. Run the environment check again.`));
      } else if (!imageId) {
        checks.push(check('docker-image', 'Pinned tool image', 'fail',
          `docker image inspect ${pinned.image} returned no image ID`,
          'Pull the pinned image again. The engine needs the image ID to verify the pin.'));
      } else {
        const {expectedId} = pinned;
        if (typeof expectedId === 'string' && expectedId && localImage !== imageId) {
          checks.push(check('docker-image', 'Pinned tool image', 'fail',
            `Image ${pinned.image} has ID ${imageId}, expected ${expectedId} from toolchain lock`,
            'The engine rejects mismatched images. Pull the pinned tag and rerun the engine doctor.py before starting.'));
        } else {
          checks.push(check('docker-image', 'Pinned tool image', 'pass',
            `${pinned.image} available (ID ${imageId}, pin from ${pinned.source}${expectedId ? ', matches toolchain lock' : ''})`));
        }
      }
    } catch (error) {
      checks.push(check('docker-image', 'Pinned tool image', 'fail', commandFailure({error: error?.message}),
        'Check Docker and the pinned image, then repeat eda_preflight.'));
    }

  }

  // The doctor already executes Yosys, OpenROAD and KLayout. Reuse its
  // verified receipt instead of launching the same programs twice.
  if (deep || inspectRuntime) {
    const ready = ['workspace-files','docker-image'].every(id =>
      checks.some(row => row.id === id && row.status === 'pass'));
    let receipt, failure;
    if (ready) {
      try {
        const script = await linuxPath(path.join(engineDirectory(workspace), 'doctor.py'),distro);
        const profile = flow?.id ? ['env','CHIPGO_ORFS_PROFILE='+flow.id,...toolchains.environment(flow)] : [];
        const probe = await execInEnvironment(exec,platform,distro,
          [...profile,'python3','-X','utf8',script,...(inspectRuntime ? ['--managed-setup'] : [])],180000);
        try { receipt = JSON.parse(probe.stdout); } catch {}
        if (probe.code !== 0 || probe.timedOut || receipt?.passed !== true)
          failure = receipt?.error || commandFailure(probe);
        else if (receipt.image_id !== pinned.expectedId ||
            !['yosys','openroad','klayout'].every(name => receipt.versions?.[name]))
          failure = 'Missing tool versions or mismatched image in the environment report';
      } catch (error) {
        failure = error.message;
      }
    }
    const status = !ready ? 'skip' : failure ? 'fail' : 'pass';
    const diagnostic = !ready ? 'Engine files or the pinned image are unavailable' : failure;
    if (deep) checks.push(check('tool-chain','Container toolchain',status,
      diagnostic || Object.values(receipt.versions).join('\n'),
      failure ? 'Verify the selected tool image and repeat the environment check.' : null));
    if (inspectRuntime) checks.push(check('pdk-rules','Process libraries and signoff rules',status,
      diagnostic || [receipt.platform,...Object.entries(receipt.simulators ?? {}).map(([key,value])=>key+' '+value),
        receipt.capabilities?.nativeLvs===false ? 'LVS skipped (no native LVS)' :
          receipt.lvs_deck_sha256 && 'LVS SHA-256 '+receipt.lvs_deck_sha256].filter(Boolean).join('\n'),
      failure ? 'Verify Python 3, the selected PDK and its rule bundles.' : null));
  }

  const failed = checks.filter(item => item.status === 'fail').length;
  const warned = checks.filter(item => item.status === 'warn').length;
  const skipped = checks.filter(item => item.status === 'skip').length;
  const passedCount = checks.length - failed - warned - skipped;
  let summary;
  if (failed > 0) summary = `Environment check failed: ${failed} blockers${warned > 0 ? `, ${warned} warnings` : ''}`;
  else if (warned > 0) summary = `Environment available: ${passedCount} passed, ${warned} warnings`;
  else if (skipped > 0) summary = `Environment available: ${passedCount} passed, ${skipped} skipped`;
  else summary = `Environment ready: all ${passedCount} checks passed`;
  return {
    schema: PREFLIGHT_SCHEMA,
    at: new Date(now).toISOString(),
    workspace,
    distro,
    checks,
    passed: failed === 0,
    summary,
  };
}

/** Run the probe and never throw for missing environment/tooling. */
export async function collectPreflight({workspace, distro = 'Ubuntu', deep = false, platform = process.platform, exec = runCommand, now = new Date(), inspectRuntime = false, flow} = {}) {
  try {
    if(flow?.runtime==='ssh' && !flow.adapters)return await orfsSshPreflight({workspace,flow,platform,now,exec});
    await getHost().ensureRuntime?.();
    return await collect({workspace, distro, deep, platform, exec, now, inspectRuntime, flow});
  } catch (error) {
    if (error.code === 'RUNTIME_UNAVAILABLE') return runtimeFailure(error, {workspace, distro, now});
    return {
      schema: PREFLIGHT_SCHEMA,
      at: new Date(now).toISOString(),
      workspace,
      distro,
      checks: [check('internal', 'Environment check', 'fail', commandFailure({error: error?.message}),
        'Check interrupted. Retry and inspect the host log if the issue persists.')],
      passed: false,
      summary: 'Environment check incomplete: 1 blocker',
    };
  }
}

async function orfsSshPreflight({workspace,flow,platform,exec,now}) {
  const result=await runOrfsSshDiagnostic({workspace,flow,platform,exec});
  let receipt;
  try { receipt=JSON.parse(result.stdout); } catch {}
  const ready=!result.timedOut && result.code===0 && receipt?.passed===true;
  const checks=[check('ssh-toolchain','SSH / ORFS / VCD',ready?'pass':'fail',
    ready?`${flow.sshTarget.host} · ${flow.technology.pdk} · ORFS / OpenSTA / KLayout / Icarus Verilog ${Object.values(receipt.versions??{}).join(' · ')}`:commandFailure(result),
    ready?undefined:'Check the OpenSSH alias, host key, SFTP, Python, remote workspace and pinned EDA image.')];
  return {schema:PREFLIGHT_SCHEMA,at:now.toISOString(),workspace,flowProfile:flow.id,checks,passed:ready,
    summary:ready?'SSH toolchain ready':'SSH toolchain unavailable'};
}

export async function runOrfsSshDiagnostic({workspace,flow,platform=process.platform,exec=runCommand,
  action='probe',args=[],timeoutMs=240000}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-ssh-probe-'));
  try {
    const profile=path.join(dir,'profile.json');
    atomicJsonWrite(profile,flow);
    const source=engineDirectory(workspace);
    const inventory=path.join(dir,'engine-inventory.json');
    atomicJsonWrite(inventory,engineInventory.engineFiles(source));
    return await exec(controllerPython(platform),
      ['-X','utf8',path.join(source,'orfs_ssh_bridge.py'),'--'+action,profile,inventory,...args],{timeoutMs});
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

/**
 * Run the probe and persist the record atomically in the Session state dir.
 * Returns the record plus its checkout-relative path (for the workbench).
 */
export async function sshResources(target,requiredMiB){
  const options=['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=6','-o','ForwardAgent=no'];
  if(target.configFile)options.push('-F',target.configFile);
  const result=await runCommand('ssh',[...options,target.host,'cat /proc/meminfo'],{timeoutMs:15000});
  const match=result.code===0 && /^MemAvailable:\s+(\d+) kB/m.exec(result.stdout);
  const availableMiB=match?Math.floor(Number(match[1])/1024):null;
  return {admission:{ready:availableMiB!==null && availableMiB>=requiredMiB,availableMiB,requiredMiB,
    status:match?'remote-memory':'ssh-unavailable',target:target.id,...(!match?{reason:clip(commandFailure(result))}:{})}};
}
// Registered scripts use container paths on Docker Desktop, even when the
// host runs the built-in ORFS entry points with its own Python interpreter.
async function scriptProbe(workspace,distro,flow,action,input,...args){
  const script=path.join(engineDirectory(workspace),'script_flow.py');
  if(['native','ssh'].includes(flow.runtime))
    return {executable:controllerPython(),args:['-X','utf8',script,action,input,...args]};
  await getHost().ensureRuntime?.();
  const argv=['python3',await linuxPath(script,distro,{container:true}),action,
    await linuxPath(input,distro,{container:true}),...args];
  return transport.environmentCommand(argv,distro,process.platform,
    {...process.env,EDA_WORKSPACE:workspace},{registered:true});
}

export async function inspectCheckpoints(workspace,distro,profile,job,ordinal,stage){
  const cmd=await scriptProbe(workspace,distro,profile,'--checkpoints',job,String(ordinal),stage);
  const result=await runCommand(cmd.executable,cmd.args,{timeoutMs:900000});
  if(result.code!==0)throw Error(commandFailure(result));
  return JSON.parse(result.stdout);
}

async function profilePreflight({workspace,sessionDir,distro,flow,exec,now}){
  const directory=path.join(sessionDir,'adapter-preflight',randomUUID());
  const profile=path.join(directory,'profile.json');
  atomicJsonWrite(profile,flow);
  let checks, failure_category, retryAfterEpoch, sharedReceipt, probe;
  try{
    const cmd=await scriptProbe(workspace,distro,flow,'--preflight',profile);
    const result=await exec(cmd.executable,cmd.args,{timeoutMs:105000});
    if(result.code!==0)throw Error(commandFailure(result));
    const identity=JSON.parse(fs.readFileSync(path.join(directory,'identity.json'),'utf8'));
    sharedReceipt=JSON.parse(fs.readFileSync(path.join(directory,'admission-probe.json'),'utf8')).sharedReceipt;
    checks=Object.entries(identity.versions).map(([name,version])=>check(name,name,'pass',version));
  }catch(error){
    const message=error.message;
    const receipt=path.join(directory,'admission-probe.json');
    if(fs.existsSync(receipt))({sharedReceipt,probe}=JSON.parse(fs.readFileSync(receipt,'utf8')));
    failure_category=message.match(/\b(probe_timeout|license_unavailable|probe_command_failed|tool_version_mismatch)\b/)?.[1]??'adapter_preflight';
    retryAfterEpoch=Number(message.match(/retryAfterEpoch=([\d.]+)/)?.[1])||null;
    checks=[check(flow.id,flow.id,'fail',message,adapterFailureLabel(failure_category))];
  }
  const passed=checks.every(row=>row.status==='pass');
  return {schema:PREFLIGHT_SCHEMA,at:now.toISOString(),workspace,distro,checks,flowProfile:flow.id,sharedReceipt,passed,...(!passed?{failure_category,retryAfterEpoch,probe}:{}),
    summary:passed?'Tool preflight passed':'Tool preflight failed'};
}

const admissionChecks=new Map();

async function sharedProfilePreflight(options){
  const key=JSON.stringify([options.workspace,options.distro,options.flow.digest]);
  const existing=admissionChecks.get(key);
  if(existing && (existing.pending || existing.retryUntil>Date.now()))return existing.value;
  const entry={pending:true};
  admissionChecks.set(key,entry);
  entry.value=profilePreflight(options);
  try{
    const record=await entry.value;
    if(!record.passed && record.retryAfterEpoch){
      entry.retryUntil=Date.now()+Math.min(30000, Math.max(0,record.retryAfterEpoch*1000-Date.now()));
      const timer=setTimeout(()=>{if(admissionChecks.get(key)===entry)admissionChecks.delete(key);},Math.max(0,entry.retryUntil-Date.now()));
      timer.unref?.();
    }
    return record;
  }finally{
    entry.pending=false;
    if(!entry.retryUntil)admissionChecks.delete(key);
  }
}

export async function writePreflight({workspace, sessionDir, distro = 'Ubuntu', deep = false, platform = process.platform, exec = runCommand, now = new Date(), log = null, flow = null, resolve, signal} = {}) {
  let record;
  try {
    flow = await runtimeFlow(resolve ?? (() => flow), signal);
  } catch (error) {
    if (error.code !== 'RUNTIME_UNAVAILABLE') throw error;
    record = runtimeFailure(error, {workspace, distro, now});
  }
  record ??= flow?.adapters ? await sharedProfilePreflight({workspace,sessionDir,distro,flow,exec,now})
    : await collectPreflight({workspace, distro, deep, inspectRuntime:deep, platform, exec, now, flow});
  const file = path.join(sessionDir, PREFLIGHT_FILE);
  let relative = null;
  let writeError = null;
  try {
    atomicJsonWrite(file, record);
    relative = path.relative(workspace, file).replaceAll('\\', '/');
  } catch (error) {
    writeError = String(error?.message || error);
  }
  const failed = record.checks.filter(item => item.status === 'fail').length;
  log?.(`[preflight] ${record.passed ? 'passed' : 'blocked'} failed=${failed} file=${relative || 'unwritten'} deep=${deep === true}`);
  return {record, file: relative, writeError};
}

export function adapterMemory(requiredMiB, {flow,session,signal,probe,args,env=process.env} = {}) {
  // Only native adapters consume the desktop host's memory budget. On
  // Docker Desktop the Linux kernel reports a separate, often smaller pool.
  if (flow?.runtime === 'linux' && (env.CHIPGO_EDA_IMAGE || getHost().ensureRuntime)) {
    const minimum = Number.isInteger(requiredMiB) && requiredMiB > 0 ? Math.max(512,requiredMiB) : requiredMiB;
    return probe(session,{...args,minimum_memory_mib:minimum},signal);
  }
  // Free pages alone exclude reclaimable cache on macOS. Use the memory
  // available to this process, including its resource limits.
  const availableMiB = Math.floor(process.availableMemory() / 1048576);
  return {admission:{ready:availableMiB>=requiredMiB,availableMiB,requiredMiB,status:'host-memory'}};
}
