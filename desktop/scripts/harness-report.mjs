import fs from 'node:fs';
import {previewAdapters} from './harness-adapters.mjs';
import {reviewPlan} from './harness-qualification.mjs';
import path from 'node:path';
import {inspectSelectors} from './harness-selectors.mjs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {installRoot, clientOverrides, verifyClientManifest, managed, serviceConflicts, verifyHarnessTree, verifyRuntimeLock} from './harness-lock.mjs';

const read = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

export function inventory(pkg, hashes, clients) {
  const direct = Object.keys({...pkg.dependencies, ...pkg.devDependencies}).filter((name) =>
    /^@deepseek-ai\/dsh(?:-|$)/.test(name),
  );
  const files = Object.keys(hashes).sort();
  return {
    dsh: pkg.dependencies['@deepseek-ai/dsh'] ?? pkg.devDependencies?.['@deepseek-ai/dsh'],
    direct: direct.length,
    files,
    packages: [...new Set(files.map((file) => file.split('/')[0]))].sort(),
    overrides: [...clients].sort(),
  };
}

export function report(root) {
  const pkg = read(root, 'package.json');
  const lock = read(installRoot(root), 'package-lock.json');
  const locked = verifyHarnessTree(root, pkg, lock);
  const runtimeLocked = verifyRuntimeLock(root, pkg, lock);
  const clients = Array.from(clientOverrides(root).values(), (item) => item.name);
  return {
    ...inventory(pkg, read(root, 'scripts/client-adapters.json'), clients),
    locked,
    runtimeLocked,
    selectors: inspectSelectors(installRoot(root)),
    adapters: adapterStatus(root),
  };
}

function digest(root, file) {
  try {
    const text = fs.readFileSync(path.join(installRoot(root), 'node_modules/@deepseek-ai', file), 'utf8');
    return createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function adapterStatus(root, expected = read(root, 'scripts/client-adapters.json')) {
  const status = {source: [], adapted: [], unknown: [], missing: []};
  for (const file of Object.keys(expected).sort()) {
    const actual = digest(root, file);
    if (!actual) status.missing.push(file);
    else if (actual === expected[file].source) status.source.push(file);
    else if (actual === expected[file].adapted) status.adapted.push(file);
    else status.unknown.push(file);
  }
  return status;
}

// Read candidate data only. Never import a candidate plugin or invoke its CLI.
function snapshot(root, baseline) {
  const lock = read(installRoot(root), 'package-lock.json');
  const versions = {};
  const fields = {};
  const files = new Set(baseline.files);
  for (const client of baseline.overrides) {
    const pkg = client.split('/')[1];
    files.add(pkg + '/lib/client.js');
    const manifest = 'node_modules/' + client + '/package.json';
    fields[pkg + '/package.json#dsh.client'] = fs.existsSync(path.join(installRoot(root), manifest))
      ? (read(installRoot(root), manifest).dsh?.client ?? null)
      : null;
  }
  for (const file of files) fields[file] = digest(root, file);
  for (const [location, entry] of Object.entries(lock.packages)) {
    // Preserve the installation path of a duplicate service, but never count
    // unrelated dependencies just because a DSH package owns their directory.
    if (!managed(location.split('node_modules/').at(-1))) continue;
    const name = location.slice('node_modules/'.length);
    versions[name] = entry.version;
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/cordis')) continue;
    for (const key of ['bin', 'engines', 'peerDependencies', 'integrity']) {
      if (entry[key] !== undefined) fields[name + '#' + key] = entry[key];
    }
  }
  return {versions, fields};
}

export function compare(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .sort();
}

export function compareInstallations(root, candidate) {
  const baseline = report(root);
  if (baseline.adapters.source.length !== baseline.files.length)
    throw Error(
      'Comparison requires a clean baseline. Run npm ci --ignore-scripts in an isolated copy before building.',
    );
  const adapters = read(root, 'scripts/client-adapters.json');
  if (adapterStatus(candidate, adapters).adapted.length)
    throw Error('Refusing an adapted candidate. Reinstall dependencies before comparison.');
  const a = snapshot(root, baseline);
  for (const [key, field] of Object.entries(a.fields)) {
    if (field === null) throw Error('Incomplete baseline: ' + key);
  }
  const b = snapshot(candidate, baseline);
  const target = b.versions['@deepseek-ai/dsh'];
  const pkg = read(candidate, 'package.json');
  if (!target || target !== read(candidate, 'runtime/dsh/package.json').dependencies['@deepseek-ai/dsh'])
    throw Error('Invalid candidate Harness lock');
  const missing = Object.keys(b.fields)
    .filter((key) => b.fields[key] === null)
    .sort();
  const changed = compare(a.fields, b.fields).filter((key) => b.fields[key] !== null);
  const result = {
    baseline: baseline.dsh,
    candidate: target,
    selectors: inspectSelectors(installRoot(candidate), {baseline: installRoot(root)}),
    changed,
    versions: compare(a.versions, b.versions),
    missing,
  };
  // Report independent failures together, even if the first lock is incompatible.
  // All validators run in this checkout. Never load candidate JavaScript.
  const lock = read(installRoot(candidate), 'package-lock.json');
  const checks = {
    development: () => verifyHarnessTree(candidate, pkg, lock),
    runtime: () => verifyRuntimeLock(candidate, pkg, lock),
    client: () => {
      for (const local of clientOverrides(root).values()) {
        const pkgName = local.name.split('/')[1];
        verifyClientManifest(local, b.fields[pkgName + '/package.json#dsh.client']);
      }
    },
  };
  result.staticChecks = {};
  for (const [key, validate] of Object.entries(checks)) {
    try {
      validate();
      result.staticChecks[key] = {status: 'passed'};
    } catch (error) {
      if (error.code || error instanceof SyntaxError) throw error;
      result.staticChecks[key] = {status: 'blocked', reason: error.message};
      result.validationError ??= error.message;
    }
  }
  return result;
}

// An inspection cannot grant approval. Keep the original comparison and
// runtime checks separate from suggested edits to the trusted checkout.
export function upgradeReview(root, candidate) {
  const result = compareInstallations(root, candidate);
  const install = installRoot(candidate);
  const adapters = previewAdapters(install, new Set(result.changed));
  const clients = [];
  for (const [file, local] of clientOverrides(root)) {
    const manifest = 'node_modules/' + local.name + '/package.json';
    const upstream = fs.existsSync(path.join(install, manifest))
      ? read(install, manifest).dsh?.client ?? null : null;
    if (!isDeepStrictEqual(local.dsh?.client, upstream))
      clients.push({file, package: local.name, current: local.dsh?.client, upstream});
  }
  const conflicts = {
    development: serviceConflicts(read(install, 'package-lock.json')),
    runtime: serviceConflicts(read(candidate, 'runtime/dsh/package-lock.json')),
  };
  const review = reviewPlan(result);
  if (adapters.some(row => row.status !== 'applicable') || clients.length ||
      conflicts.development.length || conflicts.runtime.length) review.blocked = true;
  return {...result, review, conflicts, clients, adapters};
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  const args = process.argv.slice(2);
  if (!args.length) {
    const result = report(root);
    console.log(JSON.stringify(result, null, 2));
    if (result.selectors.missing.length || result.adapters.missing.length || result.adapters.unknown.length) process.exitCode = 1;
  } else if (args.length === 2 && args[0] === '--compare' && path.isAbsolute(args[1])) {
    const result = upgradeReview(root, args[1]);
    console.log(JSON.stringify(result, null, 2));
    if (result.review.blocked) process.exitCode = 1;
  } else throw Error('Use npm run harness:report [-- --compare <absolute desktop path>]');
}
