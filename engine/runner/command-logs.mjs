import fs from 'node:fs';
import path from 'node:path';

// A resumed model may cite a command from an earlier turn of this same session.
// Resolve only UUID-named command artifacts, never arbitrary sibling paths.
export function resolveCommandLog(traceDir, reference) {
  const match = /^(?:command-)?([a-f0-9-]+)\.(json|log)$/.exec(reference);
  if (!match) throw Error('Use command:command-ID.json or ID.json without a path');
  const name = `command-${match[1]}.${match[2]}`;
  const current = path.resolve(traceDir), root = fs.realpathSync(path.dirname(current));
  const folders = [current, ...fs.readdirSync(root, {withFileTypes:true})
    .filter(e => e.isDirectory() && /^turn-\d+$/.test(e.name))
    .map(e => path.join(root,e.name))];
  const found = new Set();
  for (const folder of folders) {
    const candidate = path.join(folder,name);
    if (!fs.existsSync(candidate)) continue;
    const real = fs.realpathSync(candidate);
    if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) throw Error('Command evidence outside this session');
    found.add(real);
  }
  if (found.size !== 1) throw Error(found.size ? 'Ambiguous command evidence ID. Check the records.' : `Command ${name} missing in this session. Use the id/log returned by project_run.`);
  return [...found][0];
}
