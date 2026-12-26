'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {verifyStagedInventory} = require('./engine-inventory.cjs');
const REQUIRED = require('./engine-inventory.json');
const {version} = require('./engine-version.json');
const {EDA_RUNTIME_RELATIVE} = require('./runtime-paths.cjs');

function instanceWorkspace(userData) {
  return path.join(userData, 'eda-environment', 'workspace');
}

function runtimeRoot(workspace) {
  const root = path.join(workspace, EDA_RUNTIME_RELATIVE);
  // Existing source/legacy checkouts retain the workspace binding selected by
  // the profile. Managed state may never redirect into another installation.
  if (workspace === instanceWorkspace(path.dirname(path.dirname(workspace)))) {
    for (const directory of [root, path.join(root, 'dsh'), path.join(root, 'runs')]) {
      const stat = fs.lstatSync(directory, {throwIfNoEntry: false});
      if (stat && !stat.isDirectory()) throw Error('ENGINE_ID: linked instance state');
    }
  }
  return root;
}

function engineRelease(root, {version, sha256} = {}) {
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version) ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256)
  )
    throw Error('ENGINE_ID');
  return path.join(root, 'eda-environment', 'engines', version, sha256);
}

function engineIdentity(root, inventory = REQUIRED) {
  return directoryIdentity(path.join(fs.realpathSync(root), 'desktop', 'eda'), inventory);
}

function directoryIdentity(engine, inventory = REQUIRED) {
  const files = Object.create(null);
  for (const name of inventory) {
    if (
      typeof name !== 'string' ||
      !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(name) ||
      name.split('/').some((part) => part === '.' || part === '..')
    )
      throw Error('ENGINE_ID: invalid inventory');
    const file = path.join(engine, name);
    if (path.relative(file, fs.realpathSync(file)) || !fs.lstatSync(file).isFile())
      throw Error('Invalid managed EDA engine file: ' + name);
    files[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  const lock = JSON.parse(fs.readFileSync(path.join(engine, 'orfs-lock.json'), 'utf8'));
  return {
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    imageId: lock.image_id,
    simulationImageId: lock.simulation_image_id,
  };
}

// Approval comes from the signed installer, never from files at the destination.
function packagedEngine(resources) {
  const marker = path.join(resources, 'eda-setup', 'engine-release.json');
  const source = path.join(resources, 'eda-engine');
  if (!fs.lstatSync(marker).isFile() || !fs.lstatSync(source).isDirectory())
    throw Error('ENGINE_ID');
  const ref = JSON.parse(fs.readFileSync(marker, 'utf8'));
  verifyStagedInventory(path.join(source, 'desktop', 'eda'));
  const identity = engineIdentity(source);
  if (
    ref.version !== version ||
    ref.sha256 !== identity.sha256 ||
    ref.imageId !== identity.imageId ||
    ref.simulationImageId !== identity.simulationImageId ||
    ![identity.imageId, identity.simulationImageId].every((id) => /^sha256:[0-9a-f]{64}$/.test(id))
  )
    throw Error('ENGINE_ID: packaged engine differs from the approved release');
  return {version, ...identity};
}

function verifiedEngine(userData, ref) {
  const directory = engineRelease(fs.realpathSync(userData), ref);
  if (path.relative(directory, fs.realpathSync(directory))) throw Error('ENGINE_ID: linked engine');
  // Old releases can have a different file inventory. The digest also covers
  // each inventory key, so the stored list cannot omit a previously pinned file.
  const inventory = path.join(directory, 'inventory.json');
  if (!fs.lstatSync(inventory).isFile()) throw Error('ENGINE_ID: invalid inventory');
  const files = JSON.parse(fs.readFileSync(inventory, 'utf8'));
  if (
    !Array.isArray(files) ||
    !files.includes('orfs-lock.json') ||
    !files.includes('harness_bridge.py') ||
    engineIdentity(directory, files).sha256 !== ref.sha256
  )
    throw Error('ENGINE_ID: installed engine changed');
  return directory;
}

function publishEngine(resources, userData, ref) {
  const approved = packagedEngine(resources);
  const directory = engineRelease(userData, ref);
  if (ref.version !== approved.version || ref.sha256 !== approved.sha256)
    throw Error('ENGINE_ID: release not approved by the installer');
  fs.mkdirSync(userData, {recursive: true, mode: 0o700});
  const parent = path.dirname(directory);
  // Refuse links before creating subdirectories outside this instance.
  let current = userData;
  for (const part of path.relative(userData, parent).split(path.sep)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) fs.mkdirSync(current, {recursive: true, mode: 0o700});
    if (!fs.lstatSync(current).isDirectory()) throw Error('ENGINE_ID: invalid engine directory');
  }
  if (fs.existsSync(directory)) {
    const existing = verifiedEngine(userData, ref);
    verifyStagedInventory(path.join(existing, 'desktop', 'eda'));
    return existing;
  }
  const staging = fs.mkdtempSync(path.join(parent, '.staging-'));
  try {
    const target = path.join(staging, 'desktop', 'eda');
    fs.cpSync(path.join(resources, 'eda-engine', 'desktop', 'eda'), target, {recursive: true});
    verifyStagedInventory(target);
    if (engineIdentity(staging).sha256 !== ref.sha256)
      throw Error('ENGINE_ID: staged engine changed');
    fs.writeFileSync(path.join(staging, 'inventory.json'), JSON.stringify(REQUIRED), {flag: 'wx'});
    fs.renameSync(staging, directory);
  } finally {
    fs.rmSync(staging, {force: true, recursive: true});
  }
  return verifiedEngine(userData, ref);
}

module.exports = {
  instanceWorkspace,
  runtimeRoot,
  engineRelease,
  engineIdentity,
  directoryIdentity,
  packagedEngine,
  verifiedEngine,
  publishEngine,
};
