import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const pluginCheckout = fileURLToPath(new URL('../../', import.meta.url));

// The plugin and the selected engine can come from different checkouts.
export function protectedSourceRoots(workspace) {
  const roots = [pluginCheckout, workspace].filter(root => root &&
    fs.existsSync(path.join(root, 'desktop/scripts/build-eda-client.mjs')) &&
    fs.existsSync(path.join(root, 'desktop/eda/engine.py')));
  for (const folder of ['.chipgo', '.chipmind']) {
    const settings = path.join(os.homedir(), folder, 'protected-source-roots.json');
    if (!fs.existsSync(settings)) continue;
    const configured = JSON.parse(fs.readFileSync(settings, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(configured) || !configured.every(root => typeof root === 'string' && path.isAbsolute(root)))
      throw Error('Invalid ChipGO protected directories');
    roots.push(...configured);
  }
  return [...new Set(roots.map(root => fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root)))];
}

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function overlaps(root, target) {
  if (contains(root, target) || contains(target, root)) return true;
  if (process.platform !== 'win32' || !/^[a-z]:/i.test(root)) return false;
  // Windows and WSL expose the same local drive through different share names.
  const share = /^\\\\([^\\]+)\\([^\\]+)/.exec(target);
  if (!share) return false;
  let drive;
  if (/^(wsl\$|wsl\.localhost)$/i.test(share[1])) {
    drive = path.join(share[0], 'mnt', root[0].toLowerCase());
  } else if ([os.hostname().toLowerCase(), 'localhost', '127.0.0.1'].includes(share[1].toLowerCase()) &&
             share[2].toLowerCase() === root[0].toLowerCase() + '$') {
    drive = share[0];
  } else return false;
  const mirror = path.join(drive, root.slice(3));
  return contains(mirror, target) || contains(target, mirror);
}

export function assertOutsideSource(target, roots = []) {
  if (!roots.length) return;
  const check = candidate => {
    if (roots.some(root => overlaps(root, candidate)))
      throw Error('CHIPGO_SOURCE_PROTECTED: Select a separate design directory. ChipGO development source is protected.');
  };
  const absolute = path.resolve(target);
  check(absolute);
  // Resolve junctions and directory aliases even for a not-yet-created file.
  let existing = absolute;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = path.resolve(fs.realpathSync.native(existing), path.relative(existing, absolute));
  if (real !== absolute) check(real);
}
