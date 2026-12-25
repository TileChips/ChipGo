import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import semver from 'semver';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => JSON.parse(fs.readFileSync(path.join(desktop, file), 'utf8'));
const manifest = read('package.json');
const version = manifest.dependencies['@deepseek-ai/dsh'];
const args = process.argv.slice(2);
const pin = args[0] === '--pin';
const target = pin ? args[1] : version;
if (semver.valid(target) !== target || !target || args.length !== (pin ? 2 : 0))
  throw Error('Use npm run harness:pin -- <exact-version> or npm run harness:check');
if (!semver.satisfies(process.version, manifest.engines.node))
  throw Error('Use Node ' + fs.readFileSync(path.join(desktop, '.nvmrc'), 'utf8').trim());
const packages = new Map();
for (const group of ['dependencies', 'devDependencies']) {
  for (const [name, selected] of Object.entries(manifest[group])) {
    if (!/^@deepseek-ai\/dsh(?:-|$)/.test(name)) continue;
    if (selected !== version) throw Error('Mixed Harness versions: ' + name);
    packages.set(name, selected);
    manifest[group][name] = target;
  }
}
const changes = new Map([['package.json', manifest]]);
for (const folder of fs.readdirSync(path.join(desktop, 'dsh-shell'))) {
  if (!folder.endsWith('-client')) continue;
  const file = `dsh-shell/${folder}/package.json`;
  const local = read(file);
  if (!local.name.startsWith('@deepseek-ai/')) continue;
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
      '. Resolve the lockfile in a clean checkout and review adapters before refreshing fingerprints.',
  );
} else {
  const lock = read('package-lock.json');
  let count = 0;
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!/node_modules\/@deepseek-ai\/dsh(?:-[^/]+)?$/.test(location)) continue;
    if (pkg.version !== target || !pkg.integrity) throw Error('Unexpected lock entry: ' + location);
    const installed = path.join(desktop, location, 'package.json');
    if (fs.existsSync(installed)) {
      if (read(location + '/package.json').version !== target)
        throw Error('Mixed installed Harness versions: ' + location);
    } else if (!pkg.optional) {
      throw Error('Missing required Harness dependency: ' + location);
    }
    count++;
  }
  for (const [name] of packages) {
    const key = 'node_modules/' + name;
    const installed = read(key + '/package.json');
    if (lock.packages[key]?.version !== target || installed.version !== target)
      throw Error('Install the pinned dependency: ' + name);
    const local = [...changes.values()].find((item) => item.name === name);
    if (local && JSON.stringify(local.dsh.client) !== JSON.stringify(installed.dsh.client))
      throw Error('Check the upstream client manifest: ' + name);
  }
  console.log(
    `Harness ${version}: ${count} locked packages, ${packages.size} direct dependencies and desktop overrides checked`,
  );
}
