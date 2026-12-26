import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {installRoot} from './harness-lock.mjs';
import {compare} from './harness-report.mjs';

export function snapshotTree(desktop) {
  const modules = path.join(installRoot(desktop), 'node_modules');
  if (!fs.lstatSync(modules).isDirectory()) throw Error('UPSTREAM_LINK: ' + modules);
  const root = path.join(modules, '@deepseek-ai');
  const files = {};
  function visit(dir, prefix) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error('UPSTREAM_LINK: ' + dir);
    for (const item of fs.readdirSync(dir, {withFileTypes:true})) {
      const name = prefix + item.name;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) visit(file, name + '/');
      else if (item.isFile()) files[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      else throw Error('UPSTREAM_LINK: ' + name);
    }
  }
  visit(root, '');
  return files;
}

export function verifyTree(before, after) {
  const changes = compare(before, after);
  if (changes.length) throw Error('UPSTREAM_WRITE: ' + changes.join(', '));
}
