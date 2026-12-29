import {unifiedLock} from './backends.cjs';
import fs from 'node:fs';
import {bindTool,bindingCapabilities} from './tool-binding.mjs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import definition from '../chipgo_engine/flow-stages.json' with {type: 'json'};
import {DEFAULT_ORFS_PROFILE, PDK_PLATFORMS} from './platforms.mjs';
import {builtinIds, builtinProfile, isBuiltinOrfs, orfsCommandArgs, orfsProfileForPdk} from './orfs-profiles.mjs';
export {isBuiltinOrfs, orfsCommandArgs, orfsProfileForPdk};
import {readExecutionTarget,withExecutionTarget} from './execution-target.mjs';

export const flowStages = Object.freeze(definition.stages);
export const flowSchema = definition.schema;
const pin = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier = (value) =>
  typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value);

function registry() {
  const explicit = process.env.CHIPGO_FLOW_REGISTRY;
  const file = explicit || process.env.CHIPGO_FLOW_REGISTRY_DEFAULT;
  if (!file || (!explicit && !fs.existsSync(file))) return {profiles: {}, adapters: {}, technologies: {}, file: null};
  if (!path.isAbsolute(file))
    throw Error('CHIPGO_FLOW_REGISTRY requires an absolute admin configuration path');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error('Cannot read or parse flow registry: ' + file); }
  if (data?.schema !== 1 || ['profiles', 'adapters', 'technologies'].some((key) =>
      !data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])) || [...builtinIds].some(key=>Object.hasOwn(data.profiles, key)))
    throw Error('Invalid flow registry');
  return {...data, file};
}
function resolveAdapterRuntime(profile, data) {
  const runtime = profile.runtime ?? 'linux';
  if (!['native', 'linux', 'ssh'].includes(runtime)) throw Error('Unsupported adapter runtime');
  let server;
  if (runtime === 'ssh') {
    const target = data.sshTargets?.[profile.sshTarget];
    if (
      !identifier(profile.sshTarget) ||
      !target ||
      !identifier(target.host) ||
      typeof target.root !== 'string' ||
      !/^\/[\w./-]+$/.test(target.root) ||
      target.root.split('/').some((part) => part === '..' || part === '.') ||
      target.root.replaceAll('/', '') === '' ||
      !/^([\w.-]+|\/[\w./-]+)$/.test(target.python ?? 'python3') ||
      (target.configFile && !path.isAbsolute(target.configFile))
    )
      throw Error('Invalid SSH target: ' + profile.sshTarget);
    server = {
      id: profile.sshTarget,
      host: target.host,
      root: target.root,
      python: target.python ?? 'python3',
      ...(target.configFile ? {configFile: target.configFile} : {}),
    };
  }
  return {runtime, server};
}

export function resolveFlow(id = DEFAULT_ORFS_PROFILE, data = null, target = undefined, toolchain = undefined) {
  if (builtinIds.includes(id)) {
    const destination = target ?? readExecutionTarget();
    const local = destination.mode !== 'ssh' && process.env.CHIPGO_EDA_IMAGE && (toolchain ?? 'bundled') === 'bundled';
    const internal = builtinProfile(id,local ? 'bundled' : toolchain);
    const profile = withExecutionTarget(internal, destination);
    if (local) {
      const lock = unifiedLock(internal.toolchain.lock);
      profile.toolchain = {id:'bundled', lock};
      profile.version = lock.image_id;
    }
    return {...profile, digest: pin(profile)};
  }
  if(toolchain!==undefined)throw Error('Toolchain selection requires a built-in ORFS flow');
  data ??= registry();
  if (!identifier(id) || !Object.hasOwn(data.profiles, id))
    throw Error('Unknown flowProfile: ' + id);
  const profile = data.profiles[id],
    technology = data.technologies[profile.technology];
  if (
    !technology ||
    !identifier(technology.pdk) ||
    !technology.library ||
    (technology.defaultDriver !== undefined &&
      (!Array.isArray(technology.defaultDriver) || technology.defaultDriver.length !== 2 ||
       !technology.defaultDriver.every(part => typeof part === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(part)))) ||
    !Array.isArray(technology.corners) ||
    !technology.corners.length ||
    technology.corners.some((c) => !identifier(c))
  )
    throw Error('Incomplete technology profile: ' + profile.technology);
  if (
    profile.testOnly !== true &&
    (!technology.files ||
      !Object.keys(technology.files).length ||
      Object.keys(technology.files).some(
        (role) => !/^[a-f0-9]{64}$/.test(technology.sha256?.[role] ?? ''),
      ))
  )
    throw Error('Production technology requires pinned library and rule files');
  const adapters = {},
    available = new Map(),
    stages = {};
  function bind(name) {
    if (!identifier(name) || !Object.hasOwn(data.adapters, name))
      throw Error('Unknown adapter: ' + name);
    if (Object.hasOwn(adapters, name)) return adapters[name];
    const a = structuredClone(data.adapters[name]);
    for (const key of [
      'command',
      'preflight',
      ...(a.licenseProbe !== undefined ? ['licenseProbe'] : []),
      ...(a.probeCommand !== undefined ? ['probeCommand'] : []),
    ]) {
      if (
        !Array.isArray(a[key]) ||
        !a[key].length ||
        a[key].some((s) => typeof s !== 'string' || !s)
      )
        throw Error('Invalid ' + name + ' ' + key + ' argv');
    }
    if (
      typeof a.version !== 'string' ||
      !a.version ||
      (a.cores !== undefined && !(Number.isInteger(a.cores) && a.cores > 0)) ||
      !a.inputs ||
      !a.outputs
    )
      throw Error('Incomplete adapter: ' + name);
    for (const [role, format] of [...Object.entries(a.inputs), ...Object.entries(a.outputs)])
      if (!identifier(role) || !identifier(format)) throw Error('Invalid handoff in ' + name);
    if (
      a.remoteScript &&
      (profile.runtime !== 'ssh' ||
        a.script ||
        !path.posix.isAbsolute(a.remoteScript) ||
        !/^[a-f0-9]{64}$/.test(a.scriptSha256 ?? '') ||
        !a.command.includes('{script}'))
    )
      throw Error(
        'Remote script requires an SSH profile, absolute path, SHA-256 and {script}: ' + name,
      );
    if ([...a.command, ...a.preflight].includes('{script}') && !a.script && !a.remoteScript)
      throw Error('Missing registered script: ' + name);
    if (a.script) {
      const file = path.resolve(path.dirname(data.file), a.script);
      a.scriptContent = fs.readFileSync(file, 'utf8');
    }
    if (
      a.minimumSeconds !== undefined &&
      (!Number.isFinite(a.minimumSeconds) || a.minimumSeconds < 0)
    )
      throw Error('Invalid adapter minimum duration: ' + name);
    if (
      a.licenseTimeoutSeconds !== undefined &&
      (!Number.isInteger(a.licenseTimeoutSeconds) ||
        a.licenseTimeoutSeconds < 1 ||
        a.licenseTimeoutSeconds > 86400)
    )
      throw Error('Invalid license probe duration: ' + name);
    if (
      a.diagnosticLogs !== undefined &&
      (!Array.isArray(a.diagnosticLogs) ||
        a.diagnosticLogs.some(
          (file) =>
            typeof file !== 'string' ||
            !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(file) ||
            file.split('/').includes('..'),
        ))
    )
      throw Error('Invalid diagnostic log: ' + name);
    for (const [file, role] of Object.entries(a.memoryImages ?? {})) {
      if (
        !file ||
        path.isAbsolute(file) ||
        file.includes('\\\\') ||
        file.split('/').includes('..') ||
        !Object.hasOwn(technology.sha256 ?? {}, role)
      )
        throw Error('Invalid synthesis memory image binding: ' + file);
    }
    for (const [file, parser] of Object.entries(a.diagnosticParsers ?? {})) {
      if (!a.diagnosticLogs?.includes(file) || !['vendor', 'report'].includes(parser))
        throw Error('Invalid diagnostic parser: ' + name);
    }
    for (const [key, rule] of Object.entries(a.repairParameters ?? {}))
      if (
        !identifier(key) ||
        !['integer', 'number'].includes(rule?.type) ||
        !Number.isFinite(rule.min) ||
        !Number.isFinite(rule.max) ||
        rule.min > rule.max ||
        (rule.ecoTrigger !== undefined &&
          (!['data_hold','async_removal','antenna'].includes(rule.ecoTrigger) ||
            !Number.isFinite(rule.ecoValue) || rule.ecoValue < rule.min || rule.ecoValue > rule.max ||
            (rule.type === 'integer' && !Number.isInteger(rule.ecoValue))))
      )
        throw Error('Invalid repair parameter: ' + key);
    bindTool(a,name,data.file,technology);
    adapters[name] = a;
    return a;
  }
  for (const stage of flowStages) {
    const names = profile.stages?.[stage];
    if (!Array.isArray(names) || !names.length) throw Error('Missing adapters for ' + stage);
    stages[stage] = names;
    for (const name of names) {
      const a = bind(name);
      for (const [role, format] of Object.entries(a.inputs))
        if (available.get(role) !== format)
          throw Error(stage + ': incompatible handoff ' + role + ' (' + format + ')');
      for (const [role, format] of Object.entries(a.outputs)) available.set(role, format);
    }
  }
  for (const role of ['layout', 'netlist', 'constraints', 'parasitics'])
    if (!available.has(role)) throw Error('Missing delivery role ' + role);
  const parameterNames = new Set();
  for (const names of Object.values(stages))
    for (const adapter of names)
      for (const key of Object.keys(adapters[adapter].repairParameters ?? {})) {
        if (parameterNames.has(key)) throw Error('Ambiguous repair parameter: ' + key);
        parameterNames.add(key);
      }
  const checker = bind(profile.verifier);
  if (checker.binding?.artifacts || checker.binding?.layout)
    throw Error('Verifier requires its own independent result, not a stage artifact mapping');
  if (checker.signoffEvidence !== undefined && checker.signoffEvidence !== 1)
    throw Error('Unsupported signoff evidence protocol: ' + profile.verifier);
  const actionNames = new Set();
  for (const [stage, names] of Object.entries(stages)) {
    for (const name of names) {
      const actions = adapters[name].repairActions;
      if (actions === undefined) continue;
      if (checker.signoffEvidence !== 1 || stage === flowStages[0] || !actions ||
          typeof actions !== 'object' || Array.isArray(actions))
        throw Error('Repair actions require structured evidence and a checkpoint: ' + name);
      for (const [key, rule] of Object.entries(actions)) {
        if (!identifier(key) || actionNames.has(key) || !rule ||
            !['setup','async_recovery','data_hold','async_removal','antenna','drc','capacitance',
              'transition','fanout','lvs_export','lvs_connectivity'].includes(rule.trigger) ||
            !Array.isArray(rule.requires) || !rule.requires.length || rule.requires.some((field) => !identifier(field)) ||
            !['current','baseline'].includes(rule.branch ?? 'current') ||
            !(Number.isInteger(rule.maxTargets) && rule.maxTargets > 0 && rule.maxTargets <= 64))
          throw Error('Invalid or duplicate repair action: ' + key);
        actionNames.add(key);
      }
    }
  }
  for (const role of ['layout', 'netlist', 'constraints', 'parasitics']) {
    if (!Object.hasOwn(checker.inputs, role)) throw Error('Verifier must consume ' + role);
  }
  if (Object.values(stages).flat().includes(profile.verifier))
    throw Error('Specify a separate verifier adapter');
  for (const [role, format] of Object.entries(checker.inputs))
    if (available.get(role) !== format) throw Error('Verifier handoff mismatch: ' + role);
  const {runtime, server} = resolveAdapterRuntime(profile, data);
  const value = {
    id,
    ...(server ? {sshTarget: server} : {}),
    schema: flowSchema,
    runtime,
    technology,
    stages,
    adapters,
    verifier: profile.verifier,
    testOnly: profile.testOnly === true,
  };
  return {...value, digest: pin(value)};
}
// Legacy catalog digests remain readable. Newly confirmed tasks also pin simulator and path settings.
export function resolveTaskFlow(id, target, selection) {
  return resolveFlow(id, null, target,
    selection === undefined && isBuiltinOrfs(id) ? 'bundled' : selection);
}

export function retargetOrfs(flow, target) {
  if (!isBuiltinOrfs(flow.id)) throw Error('Custom adapters use their registered execution target');
  const base = {...flow};
  delete base.digest;
  delete base.runtime;
  delete base.sshTarget;
  if (process.env.CHIPGO_EDA_IMAGE && base.toolchain?.id === 'bundled' && target.mode !== (flow.runtime==='ssh' ? 'ssh' : 'local')) {
    return resolveTaskFlow(flow.id, target, 'bundled');
  }
  const profile = withExecutionTarget(base, target);
  return {...profile, digest: pin(profile)};
}

export function confirmedFlow(taskDir, task) {
  const id = task?.definition?.flowProfile;
  const file = path.join(taskDir, 'versions', 'v' + (task?.version ?? 0), 'flow-profile.json');
  if (!fs.existsSync(file)) {
    const current = resolveFlow(id, null, task?.requirements ? {mode:'local'} : undefined);
    if (task?.definition?.flowDigest && current.digest !== task.definition.flowDigest)
      throw Error('Frozen flow profile changed');
    return current;
  }
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  const {digest, ...value} = profile;
  if (profile.id !== id || digest !== task.definition.flowDigest || pin(value) !== digest)
    throw Error('Frozen flow profile has changed');
  return profile;
}

export function stageParameters(profile) {
  const entries = [];
  for (const stage of flowStages) {
    for (const adapter of [].concat(profile.stages?.[stage] ?? [])) {
      const spec = profile.adapters?.[adapter];
      for (const [name,rule] of Object.entries(spec?.repairParameters ?? {}))
        entries.push([name,{...rule,stage,adapter}]);
    }
  }
  return Object.fromEntries(entries);
}

export function flowCatalog(id, frozen = null) {
  const profiles = [], errors = [];
  let data;
  if (!id) {
    try { data = registry(); }
    catch (error) { errors.push({category:'registry_invalid', summary:'Invalid flow registry', detail:error.message}); }
  }
  const ids = id ? [id] : new Set([...builtinIds, ...Object.keys(data?.profiles ?? {}), ...(frozen ? [frozen.id] : [])]);
  for (const key of ids) {
    let p;
    try { p = frozen?.id === key ? frozen : resolveFlow(key, data); }
    catch (error) {
      if (id) throw error;
      errors.push({profile:key, category:'profile_invalid', summary:'Invalid flow profile', detail:error.message});
      continue;
    }
    const bindings=bindingCapabilities(p.adapters ?? {});
    profiles.push({
      id: key,
      ...(Object.keys(bindings).length?{bindings}:{}),
      schema: flowSchema,
      technology: p.technology.pdk,
      ...(p.toolchain ? {toolchain:p.toolchain.id,image:p.version} : {}),
      corners: p.technology.corners,
      stages: p.stages,
      runtime: p.runtime ?? 'linux',
      ...(p.sshTarget ? {sshTarget: p.sshTarget.id} : {}),
      ...(isBuiltinOrfs(key) ? {
        vectorPower:'gate_vcd',
        capabilities:{...PDK_PLATFORMS[p.technology.pdk].capabilities},
      } : {}),
      versions: p.adapters
        ? Object.fromEntries(Object.entries(p.adapters).map(([name, a]) => [name, a.version]))
        : {orfs: p.version},
      interfaces: p.adapters
        ? Object.fromEntries(
            Object.entries(p.adapters).map(([name, a]) => [
              name,
              {inputs: a.inputs, outputs: a.outputs},
            ]),
          )
        : p.interfaces,
      checkpointRecovery: true,
      routeProbe: isBuiltinOrfs(key) || Boolean(p.adapters?.[p.stages.route?.[0]]?.probeCommand),
      parameterRepair:
        isBuiltinOrfs(key) ||
        Object.values(p.adapters ?? {}).some(
          (a) => Object.keys(a.repairParameters ?? {}).length > 0 || Object.keys(a.repairActions ?? {}).length > 0,
        ),
      ...(p.adapters?.[p.verifier]?.signoffEvidence ? {signoffEvidence:p.adapters[p.verifier].signoffEvidence} : {}),
      repairActions: Object.fromEntries(Object.entries(p.stages).flatMap(([stage,names]) =>
        names.flatMap((adapter) => Object.entries(p.adapters?.[adapter]?.repairActions ?? {})
          .map(([key,rule]) => [key,{...rule,stage,adapter}])))),
      repairParameters: stageParameters(p),
      testOnly: !!p.testOnly,
      digest: p.digest,
    });
  }
  return {profiles, errors};
}

export function flowCapabilities(id, frozen = null) {
  return flowCatalog(id, frozen).profiles;
}
