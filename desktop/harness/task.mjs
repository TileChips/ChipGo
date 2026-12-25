import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {preparePowerProject} from './power-preflight.mjs';
import {inventory, digestFile} from './inputs.mjs';
import {verificationDependencies} from './verification-dependencies.mjs';
import {physicalDefinition, enforcePhysical} from './engineering-evidence.mjs';
import {buildBenchmarkSpec, writeBenchmarkSpec, expectedChecks} from './benchmark-spec.mjs';
import {optimizationObjective} from './optimization-objective.mjs';
import {confirmedFlow, isBuiltinOrfs, resolveFlow, resolveTaskFlow} from './flow-profiles.mjs';
import {platformId} from './platforms.mjs';
import {
  collectionCompatibility,
  isClockPeriodUpdate,
  literalClockPeriod,
  newSdcPolicy,
} from './sdc.mjs';
import {constraintProvenance} from './constraint-provenance.mjs';
import {acceptanceReadiness} from './acceptance-readiness.mjs';
import {assertOracleIdentity} from './oracle-identity.mjs';
import {validateExecution, executionPolicy, assertRtlPolicy} from './execution-policy.mjs';
import {
  PHYSICAL_POLICY,
  acceptancePolicy,
  verificationPolicy as resolveVerificationPolicy,
  isAdaptive,
  isRenewable,
  FINAL_POLICY,
  PROGRESS_SETTINGS,
} from './verification-policy.mjs';
import {confined} from './project.mjs';
const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const canonical = (v) =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
const sha = (p) => hash(fs.readFileSync(p));
const snapshotHash = (files) =>
  hash(
    JSON.stringify(
      Object.keys(files)
        .sort()
        .map((name) => [name, files[name]]),
    ),
  );
export function projectSnapshot(source) {
  const scan = inventory(source);
  return {
    sha256: snapshotHash(
      Object.fromEntries(scan.files.map((f) => [f.path, digestFile(f.absolute)])),
    ),
    coverage: scan.coverage,
  };
}
const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const save = (p, v) => {
  fs.mkdirSync(path.dirname(p), {recursive: true});
  const t = p + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(t, JSON.stringify(v, null, 2));
  try {
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(t, p);
        break;
      } catch (e) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || i >= 9) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
      }
    }
  } finally {
    if (fs.existsSync(t)) fs.unlinkSync(t);
  }
};
export function copyInputs(source, dest) {
  const scan = inventory(source),
    manifest = {};
  fs.mkdirSync(dest, {recursive: true});
  for (const f of scan.files) {
    const before = digestFile(f.absolute),
      out = path.join(dest, f.path);
    fs.mkdirSync(path.dirname(out), {recursive: true});
    fs.copyFileSync(f.absolute, out);
    if (digestFile(out) !== before || digestFile(f.absolute) !== before)
      throw Error('Input changed during copy: ' + f.path);
    manifest[f.path] = before;
  }
  Object.defineProperty(manifest, 'coverage', {value: scan.coverage});
  return manifest;
}
export function taskState(root) {
  return read(path.join(root, 'task.json'));
}
function freezeAcceptance(folder, target) {
  const files = copyInputs(folder, target);
  const contract = read(path.join(target, 'acceptance.json'));
  if (!contract?.testbench || !contract.top || !contract.pass_marker || !contract.scope)
    throw Error(
      'Acceptance package requires acceptance.json with testbench, top, pass_marker and scope',
    );
  for (const file of [contract.testbench, ...Object.values(contract.data_files || {})])
    if (!fs.statSync(confined(target, file)).isFile())
      throw Error('Invalid acceptance package file');
  return {
    source: 'maintainer',
    scope: contract.scope,
    files,
    packageHash: hash(canonical(files)),
    dir: target,
    contract,
  };
}
export function createVersion(
  root,
  source,
  definition = {},
  acceptanceFolder = null,
  revision = null,
  physicalOnly = false,
  preflight = null,
) {
  const old = taskState(root),
    version = (old?.version || 0) + 1,
    dir = path.join(root, 'versions', 'v' + version),
    work = path.join(root, 'work-v' + version);
  const limits = definition.limits || {};
  for (const [k, v] of Object.entries(limits))
    if (!['max_area'].includes(k) || !Number.isFinite(v) || v <= 0)
      throw Error('Use a positive max_area limit');
  if (definition.period != null && (!Number.isFinite(definition.period) || definition.period <= 0))
    throw Error('Clock period must be positive');
  for (const k of ['functionalSpec', 'interfaceSpec', 'reason'])
    if (
      definition[k] != null &&
      (typeof definition[k] !== 'string' || definition[k].length > 12000)
    )
      throw Error('Invalid task definition');
  if (fs.existsSync(dir) || fs.existsSync(work))
    throw Error('Task version directory already exists. Check for incomplete creation.');
  try {
    fs.mkdirSync(dir, {recursive: true});
    let acceptance = null;
    if (acceptanceFolder) {
      acceptance = freezeAcceptance(acceptanceFolder, path.join(dir, 'acceptance'));
    } else if (old?.acceptance) {
      const target = path.join(dir, 'acceptance');
      fs.cpSync(old.acceptance.dir, target, {recursive: true});
      acceptance = {...old.acceptance, dir: target};
    }
    let inputSource = old?.workFolder || source;
    let adapted;
    if (preflight) {
      const nativeInput = inputSource;
      inputSource = path.join(dir, 'prepared-input');
      adapted = preparePowerProject(nativeInput, inputSource, preflight);
    }
    const copiedHashes = copyInputs(inputSource, work),
      sourceHashes =
        old?.sourceHashes ||
        (preflight
          ? Object.fromEntries(inventory(source).files.map((f) => [f.path, digestFile(f.absolute)]))
          : copiedHashes);
    let workSourceHashes = old?.workSourceHashes;
    if (adapted) {
      const originals = workSourceHashes ?? sourceHashes;
      workSourceHashes = Object.fromEntries(
        Object.entries(adapted.copiedFrom)
          .filter(([, from]) => Object.hasOwn(originals, from))
          .map(([dest, from]) => [dest, originals[from]]),
      );
      if (!adapted.copiedFrom['tests/power/capture.svh'])
        workSourceHashes['tests/power/capture.svh'] = adapted.captureHash;
    }
    const profile = definition.flowProfile
      ? old?.definition?.flowProfile === definition.flowProfile &&
        !revision?.changes?.flowProfile &&
        !revision?.changes?.flowDigest
        ? confirmedFlow(root, old)
        : resolveTaskFlow(definition.flowProfile)
      : null;
    if (profile) save(path.join(dir, 'flow-profile.json'), profile);
    const task = {
      schema: 1,
      id: old?.id || crypto.randomUUID(),
      version,
      sourceFolder: source,
      workFolder: work,
      created: new Date().toISOString(),
      definition: {
        functionalSpec: definition.functionalSpec || '',
        interfaceSpec: definition.interfaceSpec || '',
        period: definition.period ?? null,
        sdcPolicy: newSdcPolicy(
          definition.sdcPolicy ?? old?.definition?.sdcPolicy ?? (old ? 'fixed' : undefined),
        ),
        limits,
        reason: definition.reason || 'Initial task requirements',
        ...(definition.execution !== undefined
          ? {execution: validateExecution(definition.execution)}
          : {}),
        ...(profile ? {flowProfile: profile.id, flowDigest: profile.digest} : {}),
        ...(definition.pdk !== undefined
          ? {pdk: definition.flowProfile ? definition.pdk : platformId(definition.pdk)}
          : {}),
        ...(definition.optimization !== undefined
          ? {optimization: optimizationObjective(definition.optimization)}
          : {}),
        ...(definition.acceptance !== undefined ? {acceptance: definition.acceptance} : {}),
        ...(definition.benchmark !== undefined
          ? {benchmark: benchmarkDefinition(definition.benchmark, sourceHashes)}
          : {}),
        ...(definition.physical !== undefined
          ? {physical: physicalDefinition(definition.physical)}
          : {}),
      },
      acceptance,
      requirements: null,
      changedRequirements: version > 1,
      sourceHashes,
      ...(workSourceHashes ? {workSourceHashes} : {}),
      inputCoverage: copiedHashes.coverage,
      requirementsStatus: preflight && old ? old.requirementsStatus : 'confirmed',
      previousVersion: old?.version || null,
    };
    if (revision) {
      task.revision = revision;
      if (revision.source !== 'unexecuted-admission-correction')
        task.revisionBaseRequirements = old?.requirements || null;
      else {
        task.changedRequirements = false;
        if (old.confirmation)
          task.confirmation = {...old.confirmation, carriedForwardForSameDefinition: true};
      }
      save(path.join(dir, 'revision.json'), revision);
      save(path.join(dir, 'previous-state.json'), old);
      if (
        old &&
        !Object.hasOwn(revision.changes ?? {}, 'interfaceSpec') &&
        !Object.hasOwn(revision.changes ?? {}, 'benchmark')
      ) {
        const previousInterface = read(
          path.join(root, 'versions', 'v' + old.version, 'port-interface.json'),
        );
        if (
          previousInterface?.task_id === task.id &&
          previousInterface.task_version === old.version
        )
          save(path.join(dir, 'port-interface.json'), {
            ...previousInterface,
            task_version: version,
          });
      }
    }
    save(path.join(dir, 'definition.json'), task);
    save(path.join(root, 'task.json'), task);
    return task;
  } catch (error) {
    for (const target of [dir, work]) {
      const resolved = path.resolve(target);
      if (resolved.startsWith(path.resolve(root) + path.sep))
        fs.rmSync(resolved, {recursive: true, force: true});
    }
    throw error;
  }
}
const revisionApprovals = new WeakSet();
export function confirmedRevision(args, receipt) {
  const authorization = Object.freeze({
    expected_version: args.expected_version,
    changes: canonical(args.changes),
    receipt,
  });
  revisionApprovals.add(authorization);
  return authorization;
}
export function reviseRequirements(
  root,
  {expected_version, changes, reason, user_quote},
  userRequest,
  authorization = null,
) {
  const old = taskState(root);
  if (!old || old.requirementsStatus === 'draft')
    throw Error('Create a task with task_propose first');
  if (old.version !== expected_version)
    throw Error('Task version changed. Read task_memory before resubmitting.');
  const questionApproved =
    revisionApprovals.has(authorization) &&
    authorization.expected_version === expected_version &&
    authorization.changes === canonical(changes);
  if (
    !questionApproved &&
    (typeof userRequest !== 'string' ||
      typeof user_quote !== 'string' ||
      user_quote.trim().length < 2 ||
      !userRequest.includes(user_quote.trim()))
  )
    throw Error(
      'Quote the current user change request. Previous logs and assistant text cannot authorize changes.',
    );
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000)
    throw Error('Describe the change requested by the user');
  if (
    !changes ||
    Array.isArray(changes) ||
    typeof changes !== 'object' ||
    !Object.keys(changes).length ||
    Object.keys(changes).some(
      (k) =>
        ![
          'functionalSpec',
          'interfaceSpec',
          'period',
          'sdcPolicy',
          'limits',
          'physical',
          'benchmark',
          'flowProfile',
          'acceptance',
          'optimization',
          'execution',
          'pdk',
        ].includes(k),
    )
  )
    throw Error('Submit only supported task changes');
  if (Object.hasOwn(changes, 'pdk')) {
    if (!questionApproved) throw Error('Confirm the exact PDK through the built-in question');
    if (old.definition.pdk || old.requirements || old.requirementHash)
      throw Error('A missing PDK can only be supplied before admission');
    if (typeof changes.pdk !== 'string' || !changes.pdk.trim())
      throw Error('Specify a supported PDK');
    platformId(changes.pdk);
  }
  const definition = {...old.definition, ...changes, reason};
  if (changes.flowProfile !== undefined) {
    if (!questionApproved) throw Error('Flow changes require a confirmed task revision');
    const flow =
      old.definition.flowProfile === changes.flowProfile && isBuiltinOrfs(changes.flowProfile)
        ? confirmedFlow(root, old)
        : resolveTaskFlow(changes.flowProfile);
    definition.pdk = flow.technology.pdk;
    definition.flowDigest = flow.digest;
  }
  validateDefinition(definition);
  if (!definition.functionalSpec?.trim()) throw Error('Functional specification cannot be empty');
  const changed = Object.keys(changes).filter(
    (k) => canonical(changes[k]) !== canonical(old.definition[k]),
  );
  if (changes.flowProfile && old.definition.flowDigest !== definition.flowDigest)
    changed.push('flowDigest');
  if (!changed.length) return old;
  return createVersion(root, old.sourceFolder, definition, null, {
    source: questionApproved ? 'confirmed-change-question' : 'user-request',
    at: new Date().toISOString(),
    previousVersion: old.version,
    userRequest,
    userQuote: questionApproved ? null : user_quote.trim(),
    ...(questionApproved ? {confirmation: authorization.receipt} : {}),
    reason,
    changes: Object.fromEntries(
      changed.map((k) => [k, {before: old.definition[k], after: definition[k]}]),
    ),
  });
}
export function ensureTask(root, source, request, {physicalOnly = false, preflight = null} = {}) {
  const existing = taskState(root);
  if (existing) {
    if (!existing.inputCoverage) {
      // Migrate old extension-filtered workspaces without overwriting repairs
      // or recreating files deliberately deleted from the old tracked set.
      const sourceScan = inventory(source),
        workScan = inventory(existing.workFolder),
        present = new Set(workScan.files.map((f) => f.path)),
        added = [];
      for (const f of sourceScan.files) {
        if (existing.sourceHashes[f.path]) continue;
        const target = path.join(existing.workFolder, f.path),
          hash = digestFile(f.absolute);
        if (present.has(f.path) && digestFile(target) !== hash)
          throw Error('Previously omitted input conflicts with work copy: ' + f.path);
        added.push({...f, hash, target});
      }
      for (const f of added) {
        fs.mkdirSync(path.dirname(f.target), {recursive: true});
        fs.copyFileSync(f.absolute, f.target);
        if (digestFile(f.target) !== f.hash)
          throw Error('Input changed during migration: ' + f.path);
        existing.sourceHashes[f.path] = f.hash;
      }
      existing.inputCoverage = inventory(existing.workFolder).coverage;
      existing.inputMigration = {
        at: new Date().toISOString(),
        added: added.map((f) => f.path),
        historicalAuditComplete: false,
      };
      if (!existing.requirements && existing.definition.reason === 'Initial task requirements') {
        existing.legacyUnconfirmedDefinition = existing.definition;
        existing.definition = {
          functionalSpec: '',
          interfaceSpec: '',
          period: null,
          limits: {},
          reason: 'Extracted requirements pending confirmation',
        };
        existing.requirementsStatus = 'draft';
      }
      save(path.join(root, 'task.json'), existing);
    }
    return existing;
  }
  const task = createVersion(root, source, {}, null, null, physicalOnly, preflight);
  task.requirementsStatus = 'draft';
  task.initialRequest = request;
  save(path.join(root, 'task.json'), task);
  save(path.join(root, 'versions', 'v1', 'definition.json'), task);
  return task;
}
export function validateDefinition(definition) {
  const example =
    'Example: {"functionalSpec":"Signed 8-bit multiply-accumulate with reset, enable and done as specified","interfaceSpec":"Clock, reset, input/output widths and output enable","period":20,"limits":{}}';
  const fail = (field, expected) => {
    throw Error(`Task field ${field} requires ${expected}. ${example}`);
  };
  if (!definition || typeof definition !== 'object' || Array.isArray(definition))
    fail('definition', 'an object');
  newSdcPolicy(definition.sdcPolicy);
  physicalDefinition(definition.physical);
  acceptancePolicy(definition);
  if (definition.benchmark !== undefined) {
    const benchmark = benchmarkDefinition(definition.benchmark);
    if (
      benchmark.boundary &&
      definition.physical === undefined &&
      definition.limits?.max_area === undefined
    )
      throw Error('BENCHMARK_AREA_REQUIRED: supply physical.die_area_um or limits.max_area');
  }
  if (definition.flowProfile !== undefined) {
    const flow = resolveFlow(definition.flowProfile);
    if (definition.pdk && definition.pdk !== flow.technology.pdk)
      throw Error('Flow technology mismatch');
  } else if (definition.pdk !== undefined) platformId(definition.pdk);
  if (definition.optimization !== undefined) optimizationObjective(definition.optimization);
  if (definition.execution !== undefined) validateExecution(definition.execution);
  if (definition.functionalSpec === undefined) throw Error('Missing definition.functionalSpec');
  if (
    typeof definition.functionalSpec !== 'string' ||
    !definition.functionalSpec.trim() ||
    definition.functionalSpec.length > 12000
  )
    fail('functionalSpec', 'a nonempty string of 1–12000 characters');
  if (
    definition.interfaceSpec !== undefined &&
    (typeof definition.interfaceSpec !== 'string' || definition.interfaceSpec.length > 12000)
  )
    fail('interfaceSpec', 'a string of up to 12000 characters, not an array');
  if (definition.period != null && (!Number.isFinite(definition.period) || definition.period <= 0))
    fail('period', 'a positive number or null');
  if (
    definition.limits !== undefined &&
    (!definition.limits ||
      typeof definition.limits !== 'object' ||
      Array.isArray(definition.limits))
  )
    fail('limits', 'an object such as {} or {"max_area":10000}');
  for (const [key, value] of Object.entries(definition.limits || {})) {
    if (key !== 'max_area' || !Number.isFinite(value) || value <= 0)
      fail(`limits.${key}`, 'a supported positive max_area');
  }
  return definition;
}

export function confirmRequirements(root, definition, provenance = {}, selectedFlow = null) {
  validateDefinition(definition);
  const t = taskState(root);
  if (!t || t.requirements || t.requirementsStatus !== 'draft')
    throw Error('Existing requirements can only be revised by the user');
  if (
    typeof definition.functionalSpec !== 'string' ||
    !definition.functionalSpec.trim() ||
    definition.functionalSpec.length > 12000
  )
    throw Error('Provide an explicit functional specification');
  if (definition.period != null && (!Number.isFinite(definition.period) || definition.period <= 0))
    throw Error('Clock period must be positive');
  const limits = definition.limits || {};
  for (const [k, v] of Object.entries(limits))
    if (k !== 'max_area' || !Number.isFinite(v) || v <= 0) throw Error('Invalid resource limits');
  const benchmark =
    definition.benchmark === undefined
      ? null
      : benchmarkDefinition(definition.benchmark, t.sourceHashes);
  const profile = definition.flowProfile
    ? (selectedFlow ?? resolveTaskFlow(definition.flowProfile))
    : null;
  if (profile && profile.id !== definition.flowProfile)
    throw Error('Flow profile changed during confirmation');
  if (profile) save(path.join(root, 'versions', 'v' + t.version, 'flow-profile.json'), profile);
  t.definition = {
    functionalSpec: definition.functionalSpec,
    interfaceSpec: definition.interfaceSpec || '',
    period: definition.period ?? null,
    sdcPolicy: newSdcPolicy(definition.sdcPolicy),
    limits,
    reason: 'Extracted by the model and confirmed by the user',
    ...(definition.execution !== undefined
      ? {execution: validateExecution(definition.execution)}
      : {}),
    ...(profile ? {flowProfile: profile.id, flowDigest: profile.digest} : {}),
    ...(definition.pdk !== undefined
      ? {pdk: definition.flowProfile ? definition.pdk : platformId(definition.pdk)}
      : {}),
    ...(definition.optimization !== undefined
      ? {optimization: optimizationObjective(definition.optimization)}
      : {}),
    ...(definition.acceptance !== undefined ? {acceptance: definition.acceptance} : {}),
    ...(benchmark ? {benchmark} : {}),
    ...(definition.physical !== undefined
      ? {physical: physicalDefinition(definition.physical)}
      : {}),
  };
  t.requirementsStatus = 'confirmed';
  t.confirmation = {
    at: new Date().toISOString(),
    version: t.version,
    sessionId: provenance.sessionId ?? null,
    callId: provenance.callId ?? null,
  };
  save(path.join(root, 'task.json'), t);
  save(path.join(root, 'versions', 'v' + t.version, 'definition.json'), t);
  return t;
}
export function benchmarkDefinition(value, sourceHashes) {
  const boundary = value?.boundary;
  let scope = {};
  if (boundary !== undefined) {
    if (
      !boundary ||
      !['compute-core', 'integration'].includes(boundary.kind) ||
      Object.keys(boundary).some((key) => !['kind', 'ports'].includes(key)) ||
      !Array.isArray(boundary.ports) ||
      !boundary.ports.length ||
      boundary.ports.length > 4096
    )
      throw Error(
        'BENCHMARK_BOUNDARY_INVALID: declare a compute-core or integration boundary and all ports',
      );
    const names = new Set();
    const ports = boundary.ports
      .map((port) => {
        if (
          !port ||
          Object.keys(port).some((key) => !['name', 'direction', 'width', 'role'].includes(key)) ||
          typeof port.name !== 'string' ||
          !/^[^\s\\]{1,200}$/.test(port.name) ||
          names.has(port.name) ||
          !['input', 'output', 'inout'].includes(port.direction) ||
          !Number.isSafeInteger(port.width) ||
          port.width < 1 ||
          !['compute', 'debug', 'integration'].includes(port.role)
        )
          throw Error(
            'BENCHMARK_PORT_INVALID: each port needs a unique name, direction, width and role',
          );
        names.add(port.name);
        return {name: port.name, direction: port.direction, width: port.width, role: port.role};
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    scope = {boundary: {kind: boundary.kind, ports}};
  }
  if (value?.kind === 'local-snapshot') {
    if (
      !/^[a-f0-9]{64}$/i.test(value.sha256 ?? '') ||
      Object.keys(value).some((k) => !['kind', 'sha256', 'boundary'].includes(k))
    )
      throw Error('benchmark: {kind:"local-snapshot", sha256:"<task_source hash>"}');
    const sha256 = value.sha256.toLowerCase();
    if (sourceHashes && sha256 !== snapshotHash(sourceHashes))
      throw Error('SNAPSHOT_HASH_MISMATCH: Read task_source again');
    return {kind: value.kind, sha256, ...scope};
  }
  const revision = value?.commit ?? value?.revision;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.source !== 'string' ||
    !/^https:\/\/[^\s]+$/.test(value.source) ||
    value.source.length > 512 ||
    typeof revision !== 'string' ||
    !revision.trim() ||
    revision.length > 128 ||
    (value.commit !== undefined &&
      (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision) || value.revision !== undefined))
  )
    throw Error(
      'benchmark: {source:"https://…", commit:"<full git commit>"} or {kind:"local-snapshot", sha256:"<task_source hash>"}',
    );
  const url = URL.parse(value.source);
  if (!url || url.username || url.password || url.search || url.hash)
    throw Error('Benchmark source must be a repository URL');
  return value.commit === undefined
    ? {source: url.href, revision: revision.trim(), ...scope}
    : {source: url.href, commit: revision.toLowerCase(), ...scope};
}

export function taskSource(task) {
  return {
    kind: 'local-snapshot',
    sha256: snapshotHash(task.sourceHashes),
    coverage: task.inputCoverage,
  };
}

export function taskAcceptance(task) {
  const policy =
    task?.verificationPolicy ??
    (task?.requirements && task?.definition?.acceptance === undefined
      ? 'rtl-simulation-before-synthesis'
      : acceptancePolicy(task?.definition));
  return {
    policy,
    functionalRequired: policy !== PHYSICAL_POLICY,
    benchmark: task?.definition?.benchmark ?? null,
  };
}

const sdcKeys = ['PNR_SDC_FILE', 'SIGNOFF_SDC_FILE'];

function previousFixedSdc(root, task, key, sourcePath) {
  const previous = read(path.join(root, 'versions', 'v' + task.version, 'previous-state.json'));
  const work = path.join(root, 'work-v' + task.previousVersion);
  const frozenHash = task.revisionBaseRequirements?.sdc?.[key];
  const knownPath = previous?.sdcSourcePaths?.[key];
  const candidates = knownPath
    ? [knownPath]
    : frozenHash
      ? [sourcePath, ...Object.keys(task.sourceHashes ?? {}).filter((name) => /\.sdc$/i.test(name))]
      : [sourcePath];
  for (const relative of new Set(candidates.filter(Boolean))) {
    if (!fs.existsSync(path.join(work, relative))) continue;
    const text = fs.readFileSync(confined(work, relative), 'utf8');
    if (
      frozenHash
        ? hash(text) === frozenHash || hash(collectionCompatibility + text) === frozenHash
        : hash(text) === (task.workSourceHashes ?? task.sourceHashes)?.[relative]
    )
      return text;
  }
  return null;
}

function checkFixedSdc(root, task, admitted) {
  const {config, dir} = admitted;
  const originalFiles = Object.keys(task.sourceHashes ?? {}).some((name) => /\.sdc$/i.test(name));
  const periodChange = task.revision?.changes?.period;
  const explicitRevision =
    ['user-request', 'confirmed-change-question'].includes(task.revision?.source) &&
    periodChange?.after === config.CLOCK_PERIOD &&
    periodChange.before !== periodChange.after;
  const changedClocks = new Set();
  for (const key of sdcKeys) {
    const relative = config[key].slice(5);
    const text = fs.readFileSync(confined(dir, relative), 'utf8');
    const period = literalClockPeriod(text, config.CLOCK_PORT);
    if (period !== undefined && period !== config.CLOCK_PERIOD)
      throw Error(
        `FIXED_SDC_PERIOD: ${key} declares ${period} ns, expected ${config.CLOCK_PERIOD} ns`,
      );
    if (task.requirements || !originalFiles) continue;
    const originalPath = admitted.sdc_source_paths?.[key];
    const expected = (task.workSourceHashes ?? task.sourceHashes)?.[originalPath];
    if (expected && admitted.source_hashes[relative] === expected) continue;
    const baseline = explicitRevision ? previousFixedSdc(root, task, key, originalPath) : null;
    if (!baseline || !isClockPeriodUpdate(baseline, text, config.CLOCK_PORT, config.CLOCK_PERIOD))
      throw Error(
        explicitRevision
          ? 'FIXED_SDC: change only the confirmed clock period and its waveform'
          : 'FIXED_SDC: use the original project SDC',
      );
    changedClocks.add(key);
  }
  return changedClocks;
}

export function enforceRequirements(
  root,
  admitted,
  {
    freeze = true,
    constraintRepair = null,
    sdcAdjustment = null,
    verificationPolicy,
    historicalPolicy,
  } = {},
) {
  const task = taskState(root);
  if (!task) throw Error('No task requirements established');
  if (task.requirementsStatus === 'draft')
    throw Error(
      'Obtain explicit confirmation with task_propose. A conversation alone cannot freeze requirements.',
    );
  const effectiveVerificationPolicy = resolveVerificationPolicy(
    verificationPolicy,
    task.verificationPolicy ??
      (task.requirements
        ? (historicalPolicy ?? 'rtl-simulation-before-synthesis')
        : task.definition.acceptance !== undefined
          ? acceptancePolicy(task.definition)
          : undefined),
  );
  if (
    task.definition.acceptance !== undefined &&
    effectiveVerificationPolicy !== acceptancePolicy(task.definition)
  )
    throw Error('VERIFICATION_POLICY_FROZEN: follow definition.acceptance');
  const config = admitted.config;
  assertRtlPolicy(task, root, admitted);
  if (
    task.definition.pdk &&
    (task.definition.flowProfile ? config.PDK : platformId(config.PDK)) !== task.definition.pdk
  )
    throw Error('Implementation must use the confirmed PDK');
  enforcePhysical(config, task.definition);
  const adaptive = task.definition.sdcPolicy === 'adaptive';
  const adjusting = adaptive && Boolean(sdcAdjustment?.reason?.trim());
  const expectedPeriod = adaptive
    ? (task.requirements?.period ?? task.definition.period)
    : task.definition.period;
  if (!adjusting && expectedPeriod != null && expectedPeriod !== config.CLOCK_PERIOD)
    throw Error(
      `Task requires ${expectedPeriod} ns but implementation uses ${config.CLOCK_PERIOD} ns. ${adaptive ? 'Admit at the initial period first. Readmit timing repairs with eda_restart(design, reason).' : 'Changing a fixed period requires a new version via task_revise.'}`,
    );
  const changedClocks =
    task.definition.sdcPolicy === 'fixed' ? checkFixedSdc(root, task, admitted) : new Set();
  const physical = effectiveVerificationPolicy === PHYSICAL_POLICY;
  const self = physical ? null : read(path.join(admitted.dir, 'verification-contract.json'));
  const declaredTaskChecks = expectedChecks(task.definition, task.acceptanceScope);
  const declaredContractChecks =
    task.acceptance && self?.reference_baseline_checks != null
      ? self.reference_baseline_checks
      : expectedChecks(self);
  const contractConflicts =
    declaredTaskChecks != null &&
    declaredContractChecks != null &&
    declaredTaskChecks !== declaredContractChecks;
  if (declaredTaskChecks != null && declaredContractChecks == null && self) {
    self.expected_checks = declaredTaskChecks;
    save(path.join(admitted.dir, 'verification-contract.json'), self);
  }
  if (self) {
    const spec = buildBenchmarkSpec({
      dir: admitted.dir,
      config,
      contract: self,
      requirements: task.requirements,
    });
    spec.task_expected_checks = declaredTaskChecks;
    spec.contract_conflicts = contractConflicts ? ['task_and_contract_check_count_differ'] : [];
    writeBenchmarkSpec(admitted.dir, spec);
  }
  if (self?.data_files) self.data_files.sort((a, b) => a.target.localeCompare(b.target));
  // C++ oracles and reference assets are task requirements. Macro models/RTL
  // are implementation: freeze them per run, allow repairs between runs.
  if (self?.kind === 'cpp-python' && self.implementation_hashes) {
    for (const k of ['implementation_hashes', 'implementation_files', 'rtl_models', 'gate_models'])
      delete self[k];
  }
  // Display-only coverage prose is not an oracle input. Preserve an old
  // task's original hash while letting each run describe its coverage.
  const identityContract = self && {...self};
  const frozenCoverage = (task.requirements || task.revisionBaseRequirements)?.acceptance?.contract
    ?.coverage;
  const isDeclaration = (value) =>
    value?.source === 'declaration-not-measured-coverage' &&
    Object.keys(value).every((key) => ['source', 'covered', 'unverified'].includes(key));
  if (
    identityContract &&
    (self.coverage === undefined || isDeclaration(self.coverage)) &&
    (frozenCoverage === undefined || isDeclaration(frozenCoverage))
  ) {
    if (frozenCoverage === undefined) delete identityContract.coverage;
    else identityContract.coverage = frozenCoverage;
  }
  const legacyReference =
    task.requirements?.acceptance && !Object.hasOwn(task.requirements.acceptance, 'simulator');
  const referenceSimulator =
    task.acceptance?.contract.simulator ??
    (legacyReference ? 'iverilog' : self?.simulator) ??
    'iverilog';
  if (!['iverilog', 'verilator'].includes(referenceSimulator))
    throw Error('REFERENCE_SIMULATOR_INVALID: use iverilog or verilator');
  const acceptance = physical
    ? {
        source:
          task.definition.benchmark && task.definition.benchmark.kind !== 'local-snapshot'
            ? 'benchmark-assumed'
            : 'unverified',
        scope: 'physical-signoff',
        ...(task.definition.benchmark ? {benchmark: task.definition.benchmark} : {}),
      }
    : task.acceptance
      ? {
          source: task.acceptance.source,
          packageHash: task.acceptance.packageHash,
          scope: task.acceptance.scope,
          ...(!legacyReference ? {simulator: referenceSimulator} : {}),
        }
      : {
          source: 'self-test-only',
          testbench:
            self?.testbench && fs.existsSync(path.join(admitted.dir, self.testbench))
              ? sha(path.join(admitted.dir, self.testbench))
              : null,
          contract: identityContract,
          scope: self?.scope || 'Frozen directed tests',
        };
  if (!task.acceptance && self && self.kind !== 'cpp-python') {
    const dependencies = verificationDependencies(
      admitted.dir,
      self?.testbench || 'verification/tb.v',
      config,
    );
    // Preserve legacy identity for self-contained benches; legacy tasks with
    // previously unfrozen includes fail the comparison below instead of being
    // silently upgraded from potentially modified assertions.
    if (Object.keys(dependencies).length) acceptance.dependencies = dependencies;
  }
  const requirements = {
    definition: task.definition,
    top: config.DESIGN_NAME,
    clock: config.CLOCK_PORT,
    period: config.CLOCK_PERIOD,
    sdc: Object.fromEntries(
      sdcKeys.map((k) => [k, sha(path.join(admitted.dir, config[k].slice(5)))]),
    ),
    acceptance,
  };
  if (isAdaptive(effectiveVerificationPolicy)) {
    const smoke = path.join(admitted.dir, 'chipgo-gate-smoke.json');
    if (fs.existsSync(smoke)) {
      const manifest = read(smoke);
      const dir = admitted.dir;
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(manifest.top || '') ||
        !Number.isSafeInteger(manifest.expected_checks) ||
        manifest.expected_checks <= 0 ||
        typeof manifest.testbench !== 'string' ||
        !manifest.data_files ||
        Array.isArray(manifest.data_files)
      )
        throw Error('Invalid chipgo-gate-smoke.json');
      const data = Object.entries(manifest.data_files).map(([target, source]) => {
        if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(target) || typeof source !== 'string')
          throw Error('Invalid smoke test data mapping');
        return {target, source, sha256: sha(confined(dir, source))};
      });
      requirements.gateSmoke = {
        manifest: sha(smoke),
        bench_path: manifest.testbench,
        bench_sha256: sha(confined(dir, manifest.testbench)),
        data_files: data,
      };
    }
  }
  if (isRenewable(effectiveVerificationPolicy)) {
    const file = path.join(admitted.dir, 'chipgo-verification-observer.json');
    if (fs.existsSync(file)) {
      const manifest = read(file);
      const probes = manifest.probes ?? {};
      if (
        Object.keys(manifest).some((key) => !['probes', 'watchdog_ns'].includes(key)) ||
        typeof probes !== 'object' ||
        Array.isArray(probes) ||
        Object.entries(probes).some(
          ([key, name]) =>
            !['scenario', 'outputs', 'checks'].includes(key) ||
            typeof name !== 'string' ||
            name.length > 128 ||
            !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(name),
        ) ||
        (manifest.watchdog_ns !== undefined &&
          (!Number.isSafeInteger(manifest.watchdog_ns) || manifest.watchdog_ns <= 0))
      )
        throw Error('Invalid simulation observer manifest');
      requirements.progressObserver = {
        sha256: sha(file),
        probes,
        watchdog_ns: manifest.watchdog_ns,
      };
      if (manifest.watchdog_ns === undefined) delete requirements.progressObserver.watchdog_ns;
    }
  }
  if (
    task.revisionBaseRequirements &&
    canonical(task.revisionBaseRequirements.acceptance) !== canonical(acceptance) &&
    !Object.hasOwn(task.revision?.changes ?? {}, 'acceptance') &&
    !(physical && Object.hasOwn(task.revision?.changes ?? {}, 'benchmark'))
  )
    throw Error(
      'Changing objectives does not authorize replacing fixed acceptance criteria. Preserve the original tests or ask the user to select a new reference package.',
    );
  const requirementHash = hash(canonical(requirements));
  if (task.requirements && task.requirementHash !== requirementHash) {
    const changed = [];
    const compare = (a, b, key = '') => {
      if (canonical(a) === canonical(b)) return;
      if (
        a &&
        b &&
        typeof a === 'object' &&
        typeof b === 'object' &&
        !Array.isArray(a) &&
        !Array.isArray(b)
      ) {
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
          compare(a[k], b[k], key ? key + '.' + k : k);
      } else changed.push(key);
    };
    compare(task.requirements, requirements);
    const acceptanceChanged = changed.some((k) => k.startsWith('acceptance.'));
    const onlySdc = changed.length > 0 && changed.every((k) => k.startsWith('sdc.'));
    const userSdc = changed.some(
      (k) =>
        task.sdcUserProvided?.[k.slice(4)] ||
        Object.values(task.sourceHashes || {}).includes(task.requirements.sdc?.[k.slice(4)]),
    );
    const timingAdjustment =
      adjusting && changed.every((k) => k === 'period' || k.startsWith('sdc.'));
    const compatibilityRepair =
      task.definition.sdcPolicy !== 'fixed' &&
      onlySdc &&
      !userSdc &&
      constraintRepair?.allowed === true &&
      changed.every((k) => constraintRepair.keys?.includes(k.slice(4)));
    if (timingAdjustment || compatibilityRepair) {
      if (freeze) {
        const revision = {
          at: new Date().toISOString(),
          previousRequirementHash: task.requirementHash,
          requirementHash,
          before: task.requirements.sdc,
          after: requirements.sdc,
          beforePeriodNs: task.requirements.period,
          afterPeriodNs: requirements.period,
          evidence: timingAdjustment ? sdcAdjustment : constraintRepair,
          reason: timingAdjustment
            ? sdcAdjustment.reason
            : 'Repair generated constraints before their first successful tool admission; functional contract unchanged',
        };
        task.constraintRevisions = [...(task.constraintRevisions || []), revision];
        save(
          path.join(
            root,
            'versions',
            'v' + task.version,
            'constraint-revisions',
            String(task.constraintRevisions.length).padStart(4, '0') +
              '-' +
              revision.previousRequirementHash +
              '.json',
          ),
          {requirements: task.requirements, revision},
        );
        task.requirements = requirements;
        task.requirementHash = requirementHash;
        save(path.join(root, 'versions', 'v' + task.version, 'requirements.json'), {
          requirements,
          requirementHash,
        });
        save(path.join(root, 'task.json'), task);
      }
    } else
      throw Error(
        'Task requirements changed: ' +
          changed.join(', ') +
          '. ' +
          (acceptanceChanged
            ? 'Frozen acceptance tests or contract changed. Restore the original files from the current run input using eda_read. Avoid repeated changes to clocks, SDC or includes. For verifier compatibility issues keep frozen inputs and rerun eda_verify after the maintainer fixes the verifier.'
            : 'Same-version retry rejected. Use task_revise only for explicit user changes.'),
      );
  }
  if (!task.requirements && freeze) {
    task.verificationPolicy = effectiveVerificationPolicy;
    task.sdcUserProvided = Object.fromEntries(
      sdcKeys.map((k) => [
        k,
        changedClocks.has(k) ||
          Boolean(task.sourceHashes?.[admitted.sdc_source_paths?.[k] ?? config[k].slice(5)]),
      ]),
    );
    task.sdcSourcePaths = admitted.sdc_source_paths;
    task.requirements = requirements;
    task.requirementHash = requirementHash;
    save(path.join(root, 'versions', 'v' + task.version, 'requirements.json'), {
      requirements,
      requirementHash,
    });
    save(path.join(root, 'task.json'), task);
  }
  if (!physical && task.acceptance) {
    if (
      task.acceptance.contract.design_name &&
      task.acceptance.contract.design_name !== config.DESIGN_NAME
    )
      throw Error('REFERENCE_TOP_MISMATCH');
    for (const [rel, expected] of Object.entries(task.acceptance.files))
      if (sha(path.join(task.acceptance.dir, rel)) !== expected)
        throw Error('Maintainer acceptance package identity changed');
    const dest = path.join(admitted.dir, '_acceptance');
    fs.cpSync(task.acceptance.dir, dest, {recursive: true});
    const c = task.acceptance.contract;
    assertOracleIdentity(dest, c);
    save(path.join(admitted.dir, 'acceptance-contract.json'), {
      ...c,
      simulator: referenceSimulator,
      testbench: '_acceptance/' + c.testbench,
      data_files: Object.entries(c.data_files || {}).map(([target, source]) => ({
        target,
        source: '_acceptance/' + source,
        sha256: sha(path.join(dest, source)),
      })),
    });
  }
  for (const [key, value] of Object.entries(executionPolicy(task, root).physical_locks || {})) {
    if (JSON.stringify(config[key]) !== JSON.stringify(value))
      throw Error('USER_PHYSICAL_LOCK: ' + key + ' differs from the confirmed requirement');
  }
  const identity = {
    id: task.id,
    version: task.version,
    requirementHash,
    requirements,
    acceptanceSource: acceptance.source,
    acceptanceScope: acceptance.scope,
    changedRequirements: task.changedRequirements,
    isolation: !isBuiltinOrfs(task.definition.flowProfile)
      ? 'adapter-working-directory'
      : 'docker-project-only',
    implementationHash: hash(canonical(admitted.source_hashes)),
    ...(adaptive
      ? {
          timingConditions: {
            policy: 'adaptive',
            initialPeriodNs: task.definition.period,
            effectivePeriodNs: config.CLOCK_PERIOD,
            revision: task.constraintRevisions?.at(-1) ?? null,
          },
        }
      : {}),
    constraintProvenance: constraintProvenance(task, config, admitted.dir),
    verificationPolicy: effectiveVerificationPolicy,
    ...(isAdaptive(effectiveVerificationPolicy)
      ? {
          verificationBudget: isRenewable(effectiveVerificationPolicy)
            ? PROGRESS_SETTINGS
            : {wallSeconds: 900, formalSeconds: 600},
          verificationEvidence: [
            'rtl-regression',
            'executed-sdc',
            'final-gate-regression',
            'independent-signoff',
          ],
          netlistVerificationStage:
            effectiveVerificationPolicy === FINAL_POLICY ? 'independent-signoff' : 'pre-pnr',
        }
      : {}),
    acceptancePreflightRequired: false,
    executionPolicy: executionPolicy(task, root),
  };
  if (physical || task.definition.benchmark) {
    identity.rtlHashes = Object.fromEntries(
      Object.entries(admitted.source_hashes).filter(
        ([name]) =>
          config.VERILOG_FILES.some((value) => path.matchesGlob(name, value.slice(5))) ||
          (/\.(?:vh|svh|mem|mif|hex)$/i.test(name) &&
            !/^(?:test|tests|verification|comparison\/verification)\//i.test(name)),
      ),
    );
    if (task.definition.benchmark)
      identity.benchmark = {...task.definition.benchmark, rtlHashes: identity.rtlHashes};
  }
  if (!physical && task.acceptance) identity.acceptanceAssets = task.acceptance.files;
  save(path.join(admitted.dir, 'task-requirements.json'), identity);
  return identity;
}
export function remember(root, item) {
  if (!item.evidence?.length) throw Error('Engineering notes require evidence references');
  const p = path.join(root, 'memory.jsonl');
  fs.mkdirSync(root, {recursive: true});
  fs.appendFileSync(
    p,
    JSON.stringify({...item, at: new Date().toISOString(), taskVersion: taskState(root)?.version}) +
      '\n',
  );
}
export function memory(root) {
  const p = path.join(root, 'memory.jsonl');
  return fs.existsSync(p)
    ? fs.readFileSync(p, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(JSON.parse)
    : [];
}

export function publicTask(root) {
  const t = taskState(root);
  if (!t) return null;
  const {sourceHashes, acceptance, ...rest} = t;
  return {
    ...rest,
    acceptanceReadiness: acceptanceReadiness(t),
    acceptanceContract: taskAcceptance(t),
    lastAcceptancePreflight: read(path.join(root, 'acceptance-preflight.json')),
    acceptance: acceptance
      ? {source: acceptance.source, scope: acceptance.scope, packageHash: acceptance.packageHash}
      : null,
  };
}
const definedFields = (record) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
export function engineeringContext(root) {
  const records = memory(root);
  return {
    task: publicTask(root),
    repairs: records
      .filter((m) => ['repair', 'failed-repair', 'failure'].includes(m.kind))
      .slice(-12)
      .map(({kind, text, changes, run, evidence, taskVersion}) =>
        definedFields({kind, text, changes, run, evidence, taskVersion}),
      ),
    designs: records
      .filter((m) => m.kind === 'implementation')
      .slice(-6)
      .map((m) =>
        definedFields({
          run: m.run,
          taskVersion: m.taskVersion,
          design: m.design,
          input: m.identity?.implementationHash,
          requirementHash: m.identity?.requirementHash,
          evidence: m.evidence,
        }),
      ),
    findings: records
      .filter((m) => ['hypothesis', 'finding', 'review', 'result'].includes(m.kind))
      .slice(-12)
      .map(({kind, text, run, evidence, taskVersion}) =>
        definedFields({kind, text, run, evidence, taskVersion}),
      ),
    totalRecords: records.length,
    archive: {file: 'memory.jsonl', access: 'task_memory(offset,limit)', retainedLosslessly: true},
  };
}
