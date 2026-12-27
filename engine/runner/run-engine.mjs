import {engineDirectory} from './engine-directory.cjs';
// Execution identities are relative to this instance. Never accept an engine
// path from a run record or look in another installation for missing files.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import releases from './engine-release.cjs';
import version from './engine-version.json' with {type: 'json'};
import controller from './controller.json' with {type: 'json'};
import executionFiles from './execution-files.json' with {type: 'json'};
export const {runtimeRoot} = releases;

export const supervisorScript = fileURLToPath(new URL('./supervisor.mjs', import.meta.url));
const hash = (data) => createHash('sha256').update(data).digest('hex');
const pin = (value) => hash(JSON.stringify(value));
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const unavailable = (cause) =>
  Object.assign(Error('ENGINE_UNAVAILABLE: cannot verify the original execution files', {cause}), {
    code: 'ENGINE_UNAVAILABLE',
  });

export function selectEngine(workspace, components, bridgeCommand) {
  try {
    const instance = path.dirname(workspace);
    if (workspace === releases.instanceWorkspace(path.dirname(instance))) {
      if (bridgeCommand) throw Error('ENGINE_ID: cannot substitute a managed bridge');
      let ref;
      if (components) {
        ref = {version: components.engineVersion, sha256: components.engineSha256};
      } else {
        const receipt = read(path.join(instance, 'ready.json'));
        if (
          receipt.schema !== 3 ||
          receipt.controller !== controller.id ||
          receipt.platform !== process.platform ||
          receipt.arch !== process.arch
        )
          throw Error('ENGINE_ID');
        ref = {version: receipt.engineVersion, sha256: receipt.identity.sha256};
      }
      return {...ref, root: releases.verifiedEngine(path.dirname(instance), ref)};
    }
    // A test bridge has no installed EDA inventory. Bind the exact command
    // separately so the synthetic receipt cannot masquerade as a release.
    if (bridgeCommand) return {version: '0.0.0-test', sha256: pin(bridgeCommand), root: workspace};
    return {
      ...version,
      ...releases.directoryIdentity(engineDirectory(fs.realpathSync(workspace))),
      root: workspace,
    };
  } catch (cause) {
    throw unavailable(cause);
  }
}

// Only execution code is bound here. Engine, platform and image data have
// their own versioned pins. Normalize the packaged Core layout to source names.
function runnerDigest() {
  const root = path.resolve(import.meta.dirname, '../..');
  const installed = !fs.existsSync(path.join(root, 'core/src'));
  return pin(
    executionFiles.map((name) => {
      const file = installed ? name.replace(/^core\//, 'node_modules/@chipgo/core/') : name;
      return [name, hash(fs.readFileSync(path.join(root, file)))];
    }),
  );
}

export function runComponents(engine, begin, runSchema) {
  const flow = begin?.flowProfile;
  const source = engineDirectory(engine.root);
  const orfs = !flow?.adapters && engine.version !== '0.0.0-test';
  const lock = flow?.toolchain?.lock ?? (orfs ? read(path.join(source, 'orfs-lock.json')) : null);
  const technology = flow?.technology;
  let pdkDigest = technology ? pin(technology) : null;
  if (orfs && technology?.pdk) {
    if (!/^[a-zA-Z0-9_-]+$/.test(technology.pdk)) throw Error('ENGINE_ID: invalid PDK');
    const assets = read(path.join(source, 'platforms', technology.pdk, 'lock.json'));
    pdkDigest = pin({technology, assets, toolchain: lock.platformHashes?.[technology.pdk]});
  }
  return {
    engineVersion: engine.version,
    engineSha256: engine.sha256,
    runnerSha256: runnerDigest(),
    supervisorSha256: hash(fs.readFileSync(supervisorScript)),
    runSchema,
    flowDigest: flow?.digest ?? (flow ? pin(flow) : null),
    imageId: lock?.image_id ?? null,
    simulationImageId: lock?.simulation_image_id ?? null,
    toolchainDigest: lock ? pin(lock) : null,
    pdkDigest,
  };
}

// Only carry the two portable image IDs and their checked aliases across
// upgrades. The active Host still owns the Docker executable and endpoint.
export function pinDocker({engineSnapshot, components, begin}, env = process.env) {
  const flow = begin?.flowProfile;
  if (
    !engineSnapshot ||
    !components?.imageId ||
    !env.CHIPGO_DOCKER_CONTROLLER ||
    flow?.adapters ||
    ['native', 'ssh'].includes(flow?.runtime)
  )
    return null;
  const ids = JSON.parse(env.CHIPGO_DOCKER_IMAGE_IDS || '{}');
  const pins = [components.imageId, components.simulationImageId].filter(Boolean);
  return {
    endpoint: hash(env.DOCKER_HOST ?? ''),
    ids: Object.fromEntries(pins.map((id) => [id, ids[id] ?? id])),
  };
}

export function supervisorEnv(config, env = process.env) {
  const {docker, engineSnapshot, components} = config;
  if (!docker) return env;
  if (!env.CHIPGO_DOCKER_CONTROLLER || docker.endpoint !== hash(env.DOCKER_HOST ?? ''))
    throw unavailable();
  const aliases = read(path.join(engineSnapshot, 'docker-identities.json'));
  const ids = {};
  for (const pin of [components.imageId, components.simulationImageId].filter(Boolean)) {
    const local = docker.ids[pin];
    if (
      typeof local !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(local) ||
      ![pin, aliases[pin]?.config, aliases[pin]?.manifest].includes(local)
    )
      throw unavailable();
    ids[pin] = local;
  }
  return {...env, CHIPGO_DOCKER_IMAGE_IDS: JSON.stringify(ids)};
}

function verifySnapshot(directory, expected) {
  const root = fs.realpathSync(directory);
  if (path.relative(directory, root)) throw Error('Linked execution snapshot');
  const manifest = read(path.join(root, 'snapshot-manifest.json'));
  if (!expected || manifest.sha256 !== expected || pin(manifest.files) !== expected)
    throw Error('Invalid execution snapshot manifest');
  for (const [name, digest] of Object.entries(manifest.files)) {
    if (
      path.isAbsolute(name) ||
      name.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')
    )
      throw Error('Invalid execution snapshot path');
    const file = path.join(root, name);
    if (path.relative(file, fs.realpathSync(file)) || hash(fs.readFileSync(file)) !== digest)
      throw Error('Execution snapshot changed');
  }
}

// Check before writing a restore request and again in the detached supervisor.
// A missing release remains inspectable, but cannot resume under current code.
export function verifyExecution(workspace, runDir, run, config) {
  try {
    if (
      config.workspace !== workspace ||
      (run.workspace && run.workspace !== workspace) ||
      config.runId !== run.runId ||
      config.tag !== run.tag ||
      config.runDir !== runDir
    )
      throw Error('Invalid run binding');
    if (!Object.hasOwn(run, 'components') && !Object.hasOwn(config, 'components')) return;
    if (
      !run.components ||
      run.workspace !== workspace ||
      config.runFile !== path.join(runDir, 'run.json')
    )
      throw Error('Invalid run location');
    const engine = selectEngine(workspace, run.components, config.bridgeCommand);
    const expected = runComponents(engine, run.begin, run.schema);
    // Previous records only pinned the supervisor. Never allow a mixed pair.
    if (
      !Object.hasOwn(run.components, 'runnerSha256') &&
      !Object.hasOwn(config.components, 'runnerSha256')
    )
      delete expected.runnerSha256;
    if (
      !isDeepStrictEqual(run.components, expected) ||
      !isDeepStrictEqual(run.components, config.components) ||
      !isDeepStrictEqual(run.begin, config.begin) ||
      !isDeepStrictEqual(run.docker, config.docker) ||
      run.engineSnapshot !== config.engineSnapshot
    )
      throw Error('Changed run configuration');
    if (run.engineSnapshot) {
      const directory = path.join(runDir, 'engine');
      if (directory !== run.engineSnapshot) throw Error('Invalid execution directory');
      verifySnapshot(directory, run.begin.execution_code_sha256);
      supervisorEnv(config);
    } else if (!config.bridgeCommand) throw Error('Missing execution snapshot');
  } catch (cause) {
    throw unavailable(cause);
  }
}
