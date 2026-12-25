// Full-flow environment readiness probe for the EDA host plugin.
//
// The probe inspects the workspace checkout, WSL, Docker and the pinned tool
// image, then persists ONE bounded record for the workbench at
//   <workspace>/desktop/eda/.runtime/dsh/<session-key>/preflight.json
// The record is a projection of real probe results, never an acceptance claim.
//
// Contract: environment absence must NEVER throw. Every check degrades to
// pass/fail/warn/skip with bounded detail and actionable remediation text, and
// each child process is bounded by a hard timeout and a captured-output cap.
import fs from 'node:fs';
import toolchains from '../../harness/toolchain.cjs';
import registry from '../setup/registry.cjs';
import engineInventory from '../../harness/engine-inventory.cjs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {adapterFailureLabel} from './evaluation-events.mjs';
import {randomUUID} from 'node:crypto';
import {linuxPath} from '../../harness/transport.mjs';
import {atomicJsonWrite} from './state.mjs';
import transport from '../environment-command.cjs';

export const PREFLIGHT_SCHEMA = 1;
/** File name inside the per-Session state directory. */
export const PREFLIGHT_FILE = 'preflight.json';

const WSL_TIMEOUT_MS = 15000;
const IMAGE_TIMEOUT_MS = 30000;
const DEEP_TIMEOUT_MS = 60000;
const MAX_DETAIL_CHARS = 2000;
const MAX_REMEDIATION_CHARS = 800;
const MAX_CAPTURE_CHARS = 16 * 1024;
const DEEP_PROBE_MARKER = 'EDA_PREFLIGHT_TOOLS_OK';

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
export function runCommand(executable, args, {timeoutMs = WSL_TIMEOUT_MS} = {}) {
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
  const source = 'desktop/eda/orfs-lock.json';
  try {
    const lock = flow?.toolchain?.lock ?? JSON.parse(fs.readFileSync(path.join(workspace, source), 'utf8'));
    const {image, image_id:expectedId} = toolchains.validate(lock);
    if (typeof image === 'string' && /@sha256:[0-9a-f]{64}$/.test(image) && /^sha256:[0-9a-f]{64}$/.test(expectedId ?? '')) {
      return {image, expectedId, source:flow?.toolchain?.id??source, lock, error:null};
    }
  } catch {}
  return {image:null,source,error:'The ORFS image lock is missing or invalid'};
}

async function execInEnvironment(exec, platform, distro, argv, timeoutMs) {
  const {executable, args} = transport.environmentCommand(argv,distro,platform);
  return exec(executable,args,{timeoutMs});
}

function environmentName(platform, distro) {
  return platform === 'win32' ? `WSL distribution ${distro}` : 'Local Docker environment';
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
      try { return !fs.statSync(path.join(workspace, 'desktop/eda', name)).isFile(); } catch { return true; }
    });
    checks.push(missing.length
      ? check('workspace-files', 'Workspace engine files', 'fail',
        `Missing ${missing.join(' / ')} (${path.join(workspace, 'desktop/eda')})`,
        'Restore the full checkout. Require engine.py, harness_bridge.py and verify.py before starting EDA.')
      : check('workspace-files', 'Workspace engine files', 'pass', 'engine.py / harness_bridge.py'));
  } catch (error) {
    checks.push(check('workspace-files', 'Workspace engine files', 'fail', commandFailure({error: error?.message}), 'Check workspace read permissions.'));
  }

  // 2. WSL distro reachability (Windows only; a non-Windows host has no WSL layer).
  let wslReachable = null;
  try {
    if (platform !== 'win32') {
      checks.push(check('wsl-distro', 'WSL distribution', 'skip', `WSL is unused on ${platform}. Skipping the distribution check.`));
    } else {
      const result = await exec('wsl.exe', ['-d', distro, '--', 'true'], {timeoutMs: WSL_TIMEOUT_MS});
      wslReachable = result.code === 0 && !result.timedOut;
      checks.push(wslReachable
        ? check('wsl-distro', 'WSL distribution', 'pass', `Distribution ${distro} can execute commands`)
        : check('wsl-distro', 'WSL distribution', 'fail',
          `wsl.exe -d ${distro} -- true failed: ${commandFailure(result)}`,
          `Verify WSL and distribution ${distro} in PowerShell with wsl.exe -d ${distro} -- true. Use only the pinned distribution.`));
    }
  } catch (error) {
    checks.push(check('wsl-distro', 'WSL distribution', 'fail', commandFailure({error: error?.message}),
      'Repair WSL and repeat eda_preflight.'));
  }

  // 3. Docker CLI + the exact pinned image inside the engine environment.
  const pinned = resolvePinnedImage(workspace, flow);
  const blockedByWsl = platform === 'win32' && wslReachable === false;
  if (inspectRuntime) {
    if (blockedByWsl) {
      checks.push(check('docker-engine', 'Docker service', 'skip', 'WSL distribution unreachable'));
    } else {
      try {
        const probe = await execInEnvironment(exec, platform, distro, ['docker','info','--format','{{.ServerVersion}}'], WSL_TIMEOUT_MS);
        checks.push(probe.code===0 && probe.stdout?.trim() && !probe.timedOut
          ? check('docker-engine','Docker service','pass',probe.stdout)
          : check('docker-engine','Docker service','fail',commandFailure(probe),'Start Docker in the configured environment and check access to its socket.'));
      } catch (error) {
        checks.push(check('docker-engine','Docker service','fail',error.message,'Check the configured Docker runtime and its service.'));
      }
    }
  }
  if (!pinned.image) {
    checks.push(check('docker-image', 'Pinned tool image', 'fail',
      `Cannot parse pinned image configuration: ${pinned.error || 'unknown error'}`,
      'Check the image pin in desktop/eda/orfs-lock.json before running the flow.'));
    if (deep) checks.push(check('tool-chain', 'Container toolchain', 'skip', 'Skipping the toolchain probe because the image pin is unreadable'));
  } else if (blockedByWsl) {
    checks.push(check('docker-image', 'Pinned tool image', 'fail',
      'WSL distribution unreachable. Cannot inspect the pinned image.',
      'Check the distribution first. Inspect images in the WSL environment used by the engine.'));
    if (deep) checks.push(check('tool-chain', 'Container toolchain', 'skip', 'Skipping toolchain probe because WSL is unreachable'));
  } else {
    const localImage = pinned.expectedId ?? pinned.image;
    try {
      const result = await execInEnvironment(exec, platform, distro,
        ['docker', 'image', 'inspect', localImage, '--format', '{{.Id}}'], IMAGE_TIMEOUT_MS);
      const imageId = (result.stdout || '').trim().split(/\s+/).filter(Boolean)[0] || null;
      if (result.timedOut || result.code !== 0) {
        checks.push(check('docker-image', 'Pinned tool image', 'fail',
          `docker image inspect ${pinned.image} failed (${commandFailure(result)})`,
          `Check Docker in ${environmentName(platform, distro)} and run docker pull ${pinned.lock.distribution ? registry.runtimeImages(pinned.lock)[0].ref : pinned.image}. Verify with desktop/eda/doctor.py.`));
      } else if (!imageId) {
        checks.push(check('docker-image', 'Pinned tool image', 'fail',
          `docker image inspect ${pinned.image} returned no image ID`,
          'Pull the pinned image again. The engine needs the image ID to verify the pin.'));
      } else {
        const {expectedId} = pinned;
        if (typeof expectedId === 'string' && expectedId && expectedId !== imageId) {
          checks.push(check('docker-image', 'Pinned tool image', 'fail',
            `Image ${pinned.image} has ID ${imageId}, expected ${expectedId} from toolchain lock`,
            'The engine rejects mismatched images. Pull the pinned tag and rerun desktop/eda/doctor.py before starting.'));
        } else {
          checks.push(check('docker-image', 'Pinned tool image', 'pass',
            `${pinned.image} available (ID ${imageId}, pin from ${pinned.source}${expectedId ? ', matches toolchain lock' : ''})`));
        }
      }
    } catch (error) {
      checks.push(check('docker-image', 'Pinned tool image', 'fail', commandFailure({error: error?.message}),
        'Check Docker and the pinned image, then repeat eda_preflight.'));
    }

    // 4. Optional deep probe: proves the image can actually run the pinned tools.
    if (deep && checks.some(row=>row.id==='docker-image' && row.status==='pass')) {
      try {
        const {root,tools={}}=pinned.lock;
        const probe = `set -e; source "${tools.environment??root+'/env.sh'}" >/dev/null; "${tools.yosys??'yosys'}" -V; "${tools.openroad??'openroad'}" -version; "${tools.klayout??'klayout'}" -v; echo ${DEEP_PROBE_MARKER}`;
        const result = await execInEnvironment(exec, platform, distro,
          ['docker', 'run', '--rm', '--pull=never', '--network', 'none', '--platform', pinned.lock.architecture, '--entrypoint', 'bash', localImage, '-c', probe], DEEP_TIMEOUT_MS);
        const ok = !result.timedOut && result.code === 0 && (result.stdout || '').includes(DEEP_PROBE_MARKER);
        checks.push(ok
          ? check('tool-chain', 'Container toolchain', 'pass', inspectRuntime ? result.stdout.replace(DEEP_PROBE_MARKER,'') : 'Yosys, OpenROAD and KLayout are executable in the pinned image')
          : check('tool-chain', 'Container toolchain', 'fail',
            `Toolchain probe failed (${commandFailure(result)})`,
            'Image found but tools are unavailable. Follow Doctor diagnostics to repair the pinned image or tool paths. Warnings cannot establish acceptance.'));
      } catch (error) {
        checks.push(check('tool-chain', 'Container toolchain', 'fail', commandFailure({error: error?.message}),
          'Repair the environment and retry eda_preflight(deep=true).'));
      }
    } else if (deep) {
      checks.push(check('tool-chain','Container toolchain','skip','Tool image did not pass inspection'));
    }
  }

  if (inspectRuntime) {
    const canRunDoctor = checks.some(row=>row.id==='docker-image' && row.status==='pass')
      && checks.some(row=>row.id==='workspace-files' && row.status==='pass');
    if (!canRunDoctor) {
      checks.push(check('pdk-rules','Process libraries and signoff rules','skip','Engine files or the pinned image are unavailable'));
    } else {
      const script=path.join(workspace,'desktop/eda/doctor.py');
      try {
        let scriptPath=script;
        if(platform==='win32') {
          const converted=await execInEnvironment(exec,platform,distro,['wslpath','-a','-u',script.replaceAll('\\','/')],WSL_TIMEOUT_MS);
          if(converted.code!==0 || !converted.stdout?.trim() || converted.timedOut)throw Error(commandFailure(converted));
          scriptPath=converted.stdout.trim();
        }
        const profile=flow?.id ? ['env','CHIPGO_ORFS_PROFILE='+flow.id,...toolchains.environment(flow)] : [];
        const probe=await execInEnvironment(exec,platform,distro,[...profile,'python3','-X','utf8',scriptPath,'--managed-setup'],180000);
        let receipt;
        try { receipt=JSON.parse(probe.stdout); } catch {}
        checks.push(probe.code===0 && !probe.timedOut && receipt?.passed===true
          ? check('pdk-rules','Process libraries and signoff rules','pass', [receipt.platform,...Object.values(receipt.versions??{}),...Object.entries(receipt.simulators??{}).map(([key,value])=>key+' '+value),receipt.lvs_deck_sha256 && 'LVS SHA-256 '+receipt.lvs_deck_sha256].filter(Boolean).join('\n'))
          : check('pdk-rules','Process libraries and signoff rules','fail',receipt?.error || commandFailure(probe),'Verify Python 3, the selected pinned PDK, and the LVS rule bundle using the bundled EDA doctor.'));
      } catch(error) {
        checks.push(check('pdk-rules','Process libraries and signoff rules','fail',error.message,'Check Python 3 and the bundled EDA doctor in the configured environment.'));
      }
    }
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
    return await collect({workspace, distro, deep, platform, exec, now, inspectRuntime, flow});
  } catch (error) {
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
    ready?undefined:'Check the OpenSSH alias, host key, SFTP, Python, remote workspace and pinned Docker images.')];
  return {schema:PREFLIGHT_SCHEMA,at:now.toISOString(),workspace,flowProfile:flow.id,checks,passed:ready,
    summary:ready?'SSH toolchain ready':'SSH toolchain unavailable'};
}

export async function runOrfsSshDiagnostic({workspace,flow,platform=process.platform,exec=runCommand,
  action='probe',args=[],timeoutMs=240000}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-ssh-probe-'));
  try {
    const profile=path.join(dir,'profile.json');
    atomicJsonWrite(profile,flow);
    const source=path.join(workspace,'desktop/eda');
    const inventory=path.join(dir,'engine-inventory.json');
    atomicJsonWrite(inventory,engineInventory.engineFiles(source));
    return await exec(platform==='win32'?'python':'python3',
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
export async function inspectCheckpoints(workspace,distro,profile,job,ordinal,stage){
  const native=['native','ssh'].includes(profile.runtime);
  const script=path.join(workspace,'desktop/eda/script_flow.py');
  const argv=native?[process.platform==='win32'?'python':'python3','-X','utf8',script,'--checkpoints',job,String(ordinal),stage]:
    ['python3',await linuxPath(script,distro),'--checkpoints',await linuxPath(job,distro),String(ordinal),stage];
  const cmd=native?{executable:argv[0],args:argv.slice(1)}:transport.environmentCommand(argv,distro);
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
    const native=['native','ssh'].includes(flow.runtime);
    const script=path.join(workspace,'desktop/eda/script_flow.py');
    const argv=native?[process.platform==='win32'?'python':'python3','-X','utf8',script,'--preflight',profile]:
      ['python3',await linuxPath(script,distro),'--preflight',await linuxPath(profile,distro)];
    const cmd=native?{executable:argv[0],args:argv.slice(1)}:transport.environmentCommand(argv,distro);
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

export async function writePreflight({workspace, sessionDir, distro = 'Ubuntu', deep = false, platform = process.platform, exec = runCommand, now = new Date(), log = null,flow=null} = {}) {
  const record = flow?.adapters ? await sharedProfilePreflight({workspace,sessionDir,distro,flow,exec,now})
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

export function adapterMemory(requiredMiB) {
  const availableMiB = Math.floor(os.freemem() / 1048576);
  return {admission:{ready:availableMiB>=requiredMiB,availableMiB,requiredMiB,status:'host-memory'}};
}
