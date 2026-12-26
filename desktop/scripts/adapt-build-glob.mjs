import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {replaceOne} from './build-dsh-keyboard.mjs';

export function adaptBuildGlob(desktop, check) {
  // ASAR and rimraf still expect glob's old callbacks. Their locked versions
  // use only the callback and synchronous search operations.
  const patches = [
    ['@electron/asar/lib/crawlfs.js', 'const glob = (0, util_1.promisify)(glob_1.glob);', 'const glob = glob_1.glob;'],
    ['rimraf/rimraf.js', 'var glob = require("glob")', `var modernGlob = require("glob")
var glob = (pattern, options, callback) => modernGlob.glob(pattern, options).then(matches => callback(null, matches), callback)
glob.sync = modernGlob.globSync
glob.hasMagic = modernGlob.hasMagic`],
  ];
  for (const [relative, before, after] of patches) {
    const target = path.join(desktop, '../node_modules', relative);
    if (relative.startsWith('rimraf/') && !fs.existsSync(target)) continue;
    const source = fs.readFileSync(target, 'utf8');
    if (source.includes(after)) continue;
    if (typeof createRequire(target)('glob').globSync !== 'function') throw Error('Install the current desktop lockfile with npm ci');
    if (check) throw Error(`Run npm run build:eda-client to adapt ${relative}`);
    fs.writeFileSync(target, replaceOne(source, before, after));
  }
}
