// Only outputs reproducible from this checkout. Profiles, run directories,
// configuration, virtual environments and Docker storage are not build output.
import {lstatSync, rmSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';

const outputs = [
  'node_modules', 'desktop/node_modules', 'dist/community',
  'desktop/src/preload.bundle.cjs',
  ...['agent-preset', 'model-selection', 'terminal', 'trajectory', 'workspace']
    .map(name => `desktop/src/${name}-client/lib`),
  'plugins/dsh/workbench/lib/client.js', 'plugins/dsh/workbench/lib/layout-window.js',
  ...['dsh-runtime', 'chipgo-workbench', 'host-runtime', 'parser-deps', 'pack/dsh-runtime',
    'eda-runtime.json', 'python-downloads', 'nsis'].map(name => 'desktop/.runtime/' + name),
  'desktop/eda/.runtime/simulator-cache',
];

export function clean(root, dryRun) {
  root = resolve(root);
  const existing = outputs.filter(name => {
    const file = join(root, name);
    for (let p = dirname(file); p !== root; p = dirname(p)) {
      if (lstatSync(p, {throwIfNoEntry:false})?.isSymbolicLink())
        throw Error('Refusing to clean through a link: ' + p);
    }
    return lstatSync(file, {throwIfNoEntry:false});
  });
  for (const name of existing) {
    console.log(dryRun ? 'Would remove' : 'Removing', name);
    if (!dryRun) rmSync(join(root, name), {recursive:true, force:true, maxRetries:3});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {values} = parseArgs({options:{'dry-run':{type:'boolean'}}});
  clean(resolve(import.meta.dirname, '..'), values['dry-run']);
}
