import fs from 'node:fs';
import path from 'node:path';
import {clientOverrides, verifyHarnessTree} from './harness-lock.mjs';

const read = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

export function inventory(pkg, hashes, clients) {
  const direct = Object.keys({...pkg.dependencies, ...pkg.devDependencies}).filter((name) =>
    /^@deepseek-ai\/dsh(?:-|$)/.test(name),
  );
  const files = Object.keys(hashes).sort();
  return {
    dsh: pkg.dependencies['@deepseek-ai/dsh'],
    direct: direct.length,
    files,
    packages: [...new Set(files.map((file) => file.split('/')[0]))].sort(),
    overrides: [...clients].sort(),
  };
}

export function report(root) {
  const pkg = read(root, 'package.json');
  const locked = verifyHarnessTree(root, pkg, read(root, 'package-lock.json'));
  const clients = Array.from(clientOverrides(root).values(), (item) => item.name);
  return {...inventory(pkg, read(root, 'scripts/client-adapters.json'), clients), locked};
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  if (process.argv.length !== 2) throw Error('Use npm run harness:report');
  console.log(JSON.stringify(report(root), null, 2));
}
