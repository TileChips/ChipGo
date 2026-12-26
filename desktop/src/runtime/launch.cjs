const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';

// npm selects Node for normal source launches. Direct Electron invocations use
// the Node selected by the developer's PATH before the shell adds Docker paths.
function sourceNode(env = process.env) {
  if (env.npm_node_execpath) {
    if (!path.isAbsolute(env.npm_node_execpath)) throw Error('INVALID_SOURCE_NODE');
    return env.npm_node_execpath;
  }
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, nodeName);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  throw Error('Source Node runtime not found');
}

function privateFile(root, file, label) {
  const resolved = fs.realpathSync(file);
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..')
    throw Error(label + '_OUTSIDE_ROOT');
  if (!fs.statSync(resolved).isFile()) throw Error('INVALID_' + label);
  return resolved;
}

async function packagedNode(resources) {
  const root = fs.realpathSync(resources);
  const dir = path.join(root, 'host-runtime');
  const node = privateFile(dir, path.join(dir, nodeName), 'NODE');
  const manifest = privateFile(dir, path.join(dir, 'runtime.json'), 'MANIFEST');
  const runtime = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (
    runtime.platform !== process.platform ||
    runtime.arch !== process.arch ||
    !/^[a-f0-9]{64}$/.test(runtime.sha256) ||
    !/^24\.\d+\.\d+$/.test(runtime.version)
  ) {
    throw Error('Packaged Node runtime identity mismatch');
  }
  // Match the digest verified at packaging without buffering the Node binary in Electron.
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(node, {highWaterMark: 1024 * 1024}))
    hash.update(chunk);
  if (hash.digest('hex') !== runtime.sha256) throw Error('Packaged Node runtime identity mismatch');
  return node;
}

function checkRuntimePackages(root) {
  if (!fs.lstatSync(root).isDirectory()) throw Error('INVALID_RUNTIME_ROOT');
  const base = fs.realpathSync(root);
  const dependencies = require('../../runtime/dsh/package.json').dependencies;
  for (const name of ['dsh', 'cordis-plugin-timer', 'dsh-base', 'dsh-web-app']) {
    const specifier = '@deepseek-ai/' + name;
    const dir = path.join(base, 'node_modules', specifier);
    const manifest = privateFile(dir, path.join(dir, 'package.json'), 'PACKAGE');
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (
      pkg.name !== specifier ||
      pkg.version !== (dependencies[specifier] || dependencies['@deepseek-ai/dsh'])
    ) {
      throw Error('Private desktop runtime package mismatch: ' + specifier);
    }
    if (name === 'dsh') {
      if (pkg.bin?.dsh !== 'lib/bin.js') throw Error('Unexpected private DSH entry');
      privateFile(dir, path.join(dir, pkg.bin.dsh), 'CLI');
    } else if (name === 'cordis-plugin-timer') {
      privateFile(dir, path.resolve(dir, pkg.main), 'TIMER');
    } else {
      const patch = pkg.dsh?.bundle?.patch;
      const files = Array.isArray(patch) ? patch : [patch];
      if (!files.length || files.some((file) => typeof file !== 'string' || !file))
        throw Error('Missing private DSH bundle patch: ' + specifier);
      for (const file of files) privateFile(dir, path.resolve(dir, file), 'BUNDLE');
    }
  }
  // The CLI version alone cannot distinguish upstream from a reviewed build.
  // Keep the expected hashes in the shell rather than trusting the staged tree.
  const scope = path.join(base, 'node_modules/@deepseek-ai');
  for (const [relative, {adapted}] of Object.entries(require('../../scripts/client-adapters.json'))) {
    const file = privateFile(scope, path.join(scope, relative), 'ADAPTER');
    const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    if (createHash('sha256').update(text).digest('hex') !== adapted)
      throw Error('Unreviewed Harness adapter: ' + relative);
  }
}

function resolveLaunch({root, shellRoot = root, node, dshHome, profile, patch, bootstrap}) {
  if (
    ![root, shellRoot, node, dshHome, patch, bootstrap].every(
      (p) => typeof p === 'string' && path.isAbsolute(p),
    ) ||
    profile !== 'eda-studio' ||
    patch !== path.join(dshHome, 'profiles', profile, 'eda-patch.json')
  ) {
    throw Error('INVALID_LAUNCH');
  }
  const base = fs.realpathSync(root);
  const bin = privateFile(base, path.join(base, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'CLI');
  const executable = fs.realpathSync(node);
  fs.accessSync(executable, fs.constants.X_OK);
  if (!fs.statSync(executable).isFile()) throw Error('INVALID_NODE');
  return {
    executable,
    bin,
    dshHome,
    profile,
    patch: privateFile(fs.realpathSync(dshHome), patch, 'PATCH'),
    bootstrap: privateFile(fs.realpathSync(shellRoot), bootstrap, 'BOOTSTRAP'),
  };
}

module.exports = {resolveLaunch, sourceNode, packagedNode, checkRuntimePackages};
