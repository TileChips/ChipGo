import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {isDeepStrictEqual} from 'node:util';

// A checkout uses the workspace lock. Standalone inspection targets carry their own.
export function installRoot(directory) {
  return path.basename(path.resolve(directory)) === 'desktop' &&
    !fs.existsSync(path.join(directory, 'package-lock.json'))
    ? path.resolve(directory, '..') : directory;
}

const harness = /^@deepseek-ai\/dsh(?:-[^/]+)?$/;
const cordis = /^@deepseek-ai\/cordis(?:-[^/]+)?$/;
export const managed = (name) => harness.test(name) || cordis.test(name);

// The CLI owns the production graph. Tests and client builds must use the
// same DSH/Cordis tarballs, even when a transitive peer has been hoisted.
export function verifyRuntimeLock(directory, shell, shellLock) {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(directory, 'runtime/dsh', file), 'utf8'));
  const runtime = read('package.json');
  const lock = read('package-lock.json');
  const version = runtime.dependencies['@deepseek-ai/dsh'];
  if (runtime.version !== version || lock.packages[''].version !== version)
    throw Error('Stale runtime version');
  for (const [name, pin] of Object.entries(runtime.dependencies)) {
    if (shell.devDependencies?.[name] !== pin || shell.dependencies?.[name] ||
        lock.packages[''].dependencies[name] !== pin ||
        lock.packages['node_modules/' + name]?.version !== pin)
      throw Error('Inconsistent desktop runtime dependency: ' + name);
  }
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!managed(location.split('node_modules/').at(-1))) continue;
    const dev = shellLock.packages[location];
    if (pkg.integrity !== dev?.integrity || pkg.version !== dev?.version)
      throw Error('Different Harness package in runtime lock: ' + location);
  }
  return verifyHarnessTree(directory, runtime, lock);
}

export function verifyClientManifest(local, upstream) {
  if (upstream == null || !isDeepStrictEqual(local.dsh?.client, upstream))
    throw Error('Check the upstream client manifest: ' + local.name);
}

export function clientOverrides(directory) {
  const clients = new Map();
  for (const folder of fs.readdirSync(path.join(directory, 'src'))) {
    if (!folder.endsWith('-client')) continue;
    const file = `src/${folder}/package.json`;
    const local = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    if (local.name.startsWith('@deepseek-ai/')) clients.set(file, local);
  }
  return clients;
}

function* unmetRequirements(pkg, lock) {
  for (const deps of [pkg.dependencies, pkg.peerDependencies]) {
    for (const [dependency, range] of Object.entries(deps ?? {})) {
      if (!managed(dependency)) continue;
      const selected = lock.packages['node_modules/' + dependency]?.version;
      if (!selected && pkg.peerDependenciesMeta?.[dependency]?.optional) continue;
      if (!semver.satisfies(selected, range)) yield {dependency, range, selected};
    }
  }
}

// The installer stops on a mismatch. The review report needs every affected consumer.
export function serviceConflicts(lock) {
  const conflicts = [];
  for (const [location, pkg] of Object.entries(lock.packages)) {
    const name = location.split('node_modules/').at(-1);
    if (!managed(name)) continue;
    if (location !== 'node_modules/' + name)
      conflicts.push({kind: 'nested', location, version: pkg.version});
    for (const row of unmetRequirements(pkg, lock))
      conflicts.push({kind: 'range', location, ...row, selected: row.selected ?? null});
  }
  return conflicts;
}

// DSH and its Cordis plugins share the same services. Check the checkout and
// the unpacked runtime against one dependency graph, including peer ranges.
export function verifyHarnessTree(directory, manifest, lock, {production = false} = {}) {
  const target = manifest.dependencies?.['@deepseek-ai/dsh'] ?? manifest.devDependencies?.['@deepseek-ai/dsh'];
  const roots = lock.packages.desktop ?? lock.packages[''];
  const install = production ? directory : installRoot(directory);
  for (const group of ['dependencies', 'devDependencies']) {
    for (const [name, pin] of Object.entries(manifest[group] ?? {})) {
      if (!managed(name)) continue;
      if (
        semver.valid(pin) !== pin ||
        roots[group]?.[name] !== pin ||
        lock.packages['node_modules/' + name]?.version !== pin
      )
        throw Error('Refresh the locked Harness dependency: ' + name);
    }
  }
  let count = 0;
  for (const [location, pkg] of Object.entries(lock.packages)) {
    const name = location.split('node_modules/').at(-1);
    // npm can trust the cached version field even if the tarball contains another release.
    if (pkg.resolved?.includes('/-/') && pkg.resolved.endsWith('.tgz') &&
        !pkg.resolved.endsWith('-' + pkg.version + '.tgz'))
      throw Error('Tarball version differs from the lockfile: ' + location);
    if (!managed(name)) continue;
    if (
      location !== 'node_modules/' + name ||
      (harness.test(name) && pkg.version !== target) ||
      !pkg.integrity
    )
      throw Error('Unexpected lock entry: ' + location);
    if (pkg.engines?.node && !semver.satisfies(process.version, pkg.engines.node))
      throw Error('Unsupported Node version for ' + name + '. Use ' + pkg.engines.node);
    for (const {dependency, range, selected} of unmetRequirements(pkg, lock))
      throw Error(`${name} requires ${dependency} ${range}, got ${selected}`);
    if (harness.test(name)) count++;
    if (production && pkg.dev) continue;
    const file = path.join(install, location, 'package.json');
    if (!fs.existsSync(file)) {
      if (pkg.optional) continue;
      throw Error('Missing required Harness dependency: ' + location);
    }
    const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (installed.name !== name || installed.version !== pkg.version)
      throw Error('Unexpected installed Harness dependency: ' + location);
  }
  return count;
}
