import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {python} from '../tooling/components.mjs';

export function distribution(target) {
  const {version, release, targets} = python.lock;
  const spec = targets[target];
  if (!spec) throw Error('Unsupported Python target: ' + target);
  const name = `cpython-${version}+${release}-${spec.triple}-install_only_stripped.tar.gz`;
  const base = 'https://github.com/astral-sh/python-build-standalone/releases/download';
  return {url: `${base}/${release}/${encodeURIComponent(name)}`, hash: spec.sha256};
}

export function stagePython(resources, target, desktop) {
  const {url, hash} = distribution(target);
  const cache = path.join(desktop, '.runtime/python-downloads');
  fs.mkdirSync(cache, {recursive:true});
  const archive = path.join(cache, hash + '.tar.gz');
  const tmp = fs.mkdtempSync(path.join(cache,'unpack-'));
  try {
    const cached = fs.existsSync(archive);
    const file = cached ? archive : path.join(tmp, 'python.tar.gz');
    if (!cached) execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl',
      ['-fsSL','--retry','3','--max-time','1200','-o',file,url], {stdio:'inherit'});
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash)
      throw Error('Python archive checksum mismatch: ' + file);
    if (!cached) fs.renameSync(file, archive);
    // GNU tar (including Git Bash) treats a Windows drive prefix as a remote host.
    // Both paths are direct children of the verified download cache.
    execFileSync('tar', ['-xzf', path.basename(archive), '-C', path.basename(tmp)], {cwd: cache});
    const source = path.join(tmp, 'python');
    const dest = path.join(resources, 'python-runtime');
    fs.mkdirSync(dest);
    // Keep the interpreter, shared libraries, standard library and notices.
    // Omit development tools, package managers and symlink aliases from the seal.
    const minor = python.lock.version.split('.').slice(0,2).join('.');
    fs.cpSync(source, dest, {recursive:true, filter(file) {
      const name = path.relative(source,file).split(path.sep).join('/');
      if (fs.lstatSync(file).isSymbolicLink()) return false;
      if (name.startsWith('bin/')) return name === 'bin/python' + minor;
      return !/^(?:include|share\/man|Scripts|Tools)(\/|$)|(?:^|\/)(?:site-packages|ensurepip|__pycache__)(?:\/|$)|\.pyc$/.test(name);
    }});
    python.bundledPython(resources, target);
  } finally {
    fs.rmSync(tmp, {recursive:true, force:true});
  }
}
