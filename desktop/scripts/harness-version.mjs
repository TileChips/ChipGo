import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import semver from 'semver';
import {inspectSelectors} from './harness-selectors.mjs';
import {installRoot, clientOverrides, verifyHarnessTree, verifyRuntimeLock} from './harness-lock.mjs';

const args = process.argv.slice(2);
// A trusted checkout can validate another installation without executing its scripts.
const inspect = args[0] === '--check-install' && args.length === 2 && path.isAbsolute(args[1]);
const desktop = inspect ? args[1] : fileURLToPath(new URL('../', import.meta.url));
const read = (file, dir = desktop) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
const manifest = read('package.json');
const runtime = read('runtime/dsh/package.json');
const version = runtime.dependencies['@deepseek-ai/dsh'];
const pin = args[0] === '--pin';
const target = pin ? args[1] : version;
if (semver.valid(target) !== target || !target || args.length !== (pin || inspect ? 2 : 0))
  throw Error('Use npm run harness:pin -- <exact-version> or npm run harness:check');
if (!semver.satisfies(process.version, manifest.engines.node))
  throw Error('Use Node ' + fs.readFileSync(path.join(installRoot(desktop), '.nvmrc'), 'utf8').trim());
const packages = new Map();
for (const group of ['dependencies', 'devDependencies']) {
  for (const [name, selected] of Object.entries(manifest[group])) {
    if (!/^@deepseek-ai\/dsh(?:-|$)/.test(name)) continue;
    if (selected !== version) throw Error('Mixed Harness versions: ' + name);
    packages.set(name, selected);
    manifest[group][name] = target;
  }
}
for (const [name, pin] of Object.entries(runtime.dependencies)) {
  if (!/^@deepseek-ai\/dsh(?:-|$)/.test(name)) continue;
  if (pin !== version || !packages.has(name)) throw Error('Mixed runtime versions: ' + name);
  runtime.dependencies[name] = target;
}
runtime.version = target;
const changes = new Map([['package.json', manifest], ['runtime/dsh/package.json', runtime]]);
for (const [file, local] of clientOverrides(desktop)) {
  if (local.version !== version) throw Error('Stale client pin: ' + file);
  packages.set(local.name, version);
  local.version = target;
  changes.set(file, local);
}
if (pin) {
  for (const [file, body] of changes)
    fs.writeFileSync(path.join(desktop, file), JSON.stringify(body, null, 2) + '\n');
  for (const file of [
    '../docs/THIRD_PARTY_NOTICES.md',
    'THIRD_PARTY_NOTICES.md',
    'licenses/browser-dependencies.txt',
  ]) {
    const location = path.join(desktop, file);
    fs.writeFileSync(location, fs.readFileSync(location, 'utf8').replaceAll(version, target));
  }
  console.log(
    'Pinned ' +
      target +
      '. Resolve both lockfiles in a clean checkout and review adapters before refreshing fingerprints.',
  );
} else {
  const lock = read('package-lock.json', installRoot(desktop));
  const count = verifyHarnessTree(desktop, manifest, lock);
  const production = verifyRuntimeLock(desktop, manifest, lock);
  for (const [name] of packages) {
    const key = 'node_modules/' + name;
    const installed = read(key + '/package.json', installRoot(desktop));
    if (lock.packages[key]?.version !== target || installed.version !== target)
      throw Error('Install the pinned dependency: ' + name);
    const local = [...changes.values()].find((item) => item.name === name);
    if (local && JSON.stringify(local.dsh.client) !== JSON.stringify(installed.dsh.client))
      throw Error('Check the upstream client manifest: ' + name);
  }
  const selectors = inspectSelectors(installRoot(desktop));
  if (selectors.missing.length)
    throw Error('Missing Workbench bindings. Run harness:report to inspect DSH clients. ' + selectors.missing.join(', '));
  console.log(
    `Harness ${version}: ${production} runtime, ${count} development packages, ${packages.size} direct dependencies, desktop overrides and ${selectors.checked} Workbench bindings checked`,
  );
}
