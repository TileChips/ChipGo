import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {checkedTree} from './release-source.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const [commit, file] = process.argv.slice(2);
if (!file) throw Error('Usage: node scripts/export-reviewed-source.mjs <reviewed full commit> <new tar file>');
const tree = checkedTree(root,commit);
const fd = fs.openSync(file,'wx',0o600);
try {
  execFileSync('git',['archive','--format=tar',tree],{cwd:root,stdio:['ignore',fd,'inherit']});
} catch (error) {
  fs.unlinkSync(file);
  throw error;
} finally { fs.closeSync(fd); }
console.log('Exported source tree '+tree);
