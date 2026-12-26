import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const shell = path.resolve(import.meta.dirname, '../dsh-shell');
const output = path.resolve(shell, '../.runtime/chipgo-workbench');

function assets() {
  const files = new Map();
  for (const file of ['package.json', 'lib/index.js', 'lib/client.js', 'lib/layout-window.js'])
    files.set(file, fs.readFileSync(path.join(shell, 'eda-client', file)));
  files.set('layout-window.css', fs.readFileSync(path.join(shell, 'layout-window.css')));
  const html = fs.readFileSync(path.join(shell, 'layout-window.html'), 'utf8');
  if (!html.includes('./eda-client/lib/layout-window.js')) throw Error('Review layout viewer entry');
  files.set('layout-window.html', Buffer.from(html.replace('./eda-client/lib/', './lib/')));
  return files;
}

export function verifyWorkbench(root = output) {
  const files = assets();
  const names = fs.readdirSync(root, {recursive: true}).map(name => name.split(path.sep).join('/'));
  if (!isDeepStrictEqual(names.sort(), ['lib', ...files.keys()].sort()))
    throw Error('Unexpected ChipGO workbench contents');
  for (const [name, expected] of files) {
    const file = path.join(root, name);
    if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(expected))
      throw Error('Stale ChipGO workbench file: ' + name);
  }
  const pkg = JSON.parse(files.get('package.json'));
  if (pkg.chipgo?.bridgeApi !== 1 || !pkg.version || pkg.dsh?.client?.platform !== 'web')
    throw Error('Incompatible workbench manifest');
}

export function stageWorkbench() {
  fs.mkdirSync(path.join(output, 'lib'), {recursive: true});
  for (const [name, data] of assets()) {
    const target = path.join(output, name);
    if (fs.existsSync(target) && fs.readFileSync(target).equals(data)) continue;
    fs.writeFileSync(target + '.tmp', data);
    fs.renameSync(target + '.tmp', target);
  }
  verifyWorkbench();
}
