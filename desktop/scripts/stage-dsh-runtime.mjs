import fs from 'node:fs';
import {zstdCompressSync} from 'node:zlib';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {adaptHarness} from './harness-adapters.mjs';
import {adaptClientBrand} from './build-client-brand.mjs';
import {verifyHarnessTree} from './harness-lock.mjs';
import {runtimeFiles, launch, unpackHostPreload} from '../tooling/components.mjs';
import manifest from '../runtime/dsh/package.json' with {type: 'json'};
import lock from '../runtime/dsh/package-lock.json' with {type: 'json'};

const desktop = path.resolve(import.meta.dirname, '..');
const development = path.join(desktop, '.runtime/dsh-runtime');
const inputs = ['runtime/dsh/package.json', 'runtime/dsh/package-lock.json', 'assets/icon.svg',
  'scripts/stage-dsh-runtime.mjs', 'tooling/components.mjs', 'scripts/harness-adapters.mjs', 'scripts/client-adapters.json',
  'scripts/build-client-brand.mjs', 'scripts/build-dsh-keyboard.mjs', 'src/runtime/runtime-files.cjs'];

function receipt(platform, arch) {
  const digest = createHash('sha256');
  for (const input of inputs) digest.update(fs.readFileSync(path.join(desktop, input)));
  return {platform, arch, version: manifest.version, flavor: 'adapted', inputs: digest.digest('hex')};
}

// Keep original files for native resolution and detached launchers. Batch
// small scripts and package manifests for one sequential read by the Host.
export function stagePreload(runtime, check = false) {
  const file = path.join(runtime, 'preload.zst');
  const entries = check ? unpackHostPreload(fs.readFileSync(file)) : new Map();
  function visit(relative) {
    const directory = path.join(runtime, 'node_modules', relative);
    for (const item of fs.readdirSync(directory, {withFileTypes:true})) {
      const name = relative + item.name;
      if (item.isDirectory()) visit(name + '/');
      else if (item.isFile() && /^[\w@./-]+(?:\.[cm]?js|\/package\.json)$/.test(name)) {
        const script = path.join(directory, item.name);
        if (fs.statSync(script).size > 16384) continue;
        const bytes = fs.readFileSync(script);
        if (!check) entries.set(name, bytes);
        else if (!entries.get(name)?.equals(bytes)) throw Error('Host preload mismatch: ' + name);
        else entries.delete(name);
      }
    }
  }
  visit('');
  if (check) {
    if (entries.size) throw Error('Unexpected Host preload entries');
    return;
  }
  const header = Array.from(entries, ([name, bytes]) => [name, bytes.length]);
  const raw = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...entries.values()]);
  fs.writeFileSync(file, zstdCompressSync(raw));
}

export function verifyRuntime(root, platform = process.platform, arch = process.arch, packaged = root !== development) {
  if (packaged) stagePreload(root, true);
  for (const file of ['package.json', 'package-lock.json']) {
    if (!fs.readFileSync(path.join(root, file)).equals(fs.readFileSync(path.join(desktop, 'runtime/dsh', file))))
      throw Error('Unexpected runtime manifest: ' + file);
  }
  const actual = JSON.parse(fs.readFileSync(path.join(root, 'receipt.json'), 'utf8'));
  if (JSON.stringify(actual) !== JSON.stringify(receipt(platform, arch))) throw Error('Stale DSH runtime');
  verifyHarnessTree(root, manifest, lock, {production: true});
  launch.checkRuntimePackages(root);
  adaptHarness(root, {check: true});
  adaptClientBrand(root, true, desktop);
  const dir = path.join(root, 'node_modules/node-pty/prebuilds', platform + '-' + arch);
  if (platform === 'win32') verifyWindowsHelper(root, arch);
  if (platform === 'darwin') fs.accessSync(path.join(dir, 'spawn-helper'), fs.constants.X_OK);
  fs.accessSync(path.join(dir, platform === 'win32' ? 'conpty.node' : 'pty.node'));
}

// The Windows adapter resolves its executable by .NET runtime identifier.
// Validate both the staged dependency tree and the installed package.
export function verifyWindowsHelper(root, arch) {
  const file = path.join(root, 'node_modules/@deepseek-ai/dsh-cua-windows/native/bin',
    'win-' + arch, 'dsh-cua-windows.exe');
  const stat = fs.statSync(file, {throwIfNoEntry: false});
  if (!stat?.isFile() || !stat.size) throw Error('Missing Windows DSH helper: ' + file);
}

// Exercise real ESM resolution in a disposable process without starting a server.
export function verifyBindings(root, shell, node) {
  const bindings = pathToFileURL(path.join(shell, 'src/runtime/bindings.cjs')).href;
  const parent = pathToFileURL(path.join(shell, '../plugins/dsh/agent/src/host.mjs')).href;
  const entry = pathToFileURL(path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js')).href;
  const script = `
    import assert from 'node:assert/strict';
    import {bindRuntime} from ${JSON.stringify(bindings)};
    bindRuntime();
    for (const name of ['cordis', 'cordis-plugin-timer', 'dsh-tools', 'dsh-llm', 'dsh-scope', 'dsh-session-store', 'dsh-util-values']) {
      const id = '@deepseek-ai/' + name;
      const cli = import.meta.resolve(id, ${JSON.stringify(entry)});
      const host = import.meta.resolve(id, ${JSON.stringify(parent)});
      assert.equal(host, cli, id);
      assert.equal(await import(host), await import(cli), id);
    }
    await import(${JSON.stringify(parent)});
  `;
  execFileSync(node, ['--experimental-import-meta-resolve', '--input-type=module', '-e', script],
    {cwd: root, timeout: 30000, stdio: ['ignore', 'ignore', 'inherit']});
}

// npm can include upstream diagnostic logs. The production tree bypasses
// electron-builder's file matcher, so apply the same policy at install time.
export function filterRuntimeFiles(root, platform = process.platform, arch = process.arch) {
  // Keep executable code, dynamic assets and notices. These development
  // artifacts and other node-pty targets are never loaded by this runtime.
  const target = platform + '-' + arch;
  // These packages ship their TypeScript sources alongside compiled JS.
  // Restrict pruning to the reviewed trees. Other dependencies run from src/.
  const compiledSource = /^node_modules\/(?:@deepseek-ai\/[^/]+|openai|@anthropic-ai\/sdk|zod)\/src\/.*\.tsx?$/;
  const unused = name => /\.(?:[cm]?js\.map|d\.[cm]?ts(?:\.map)?|pdb)$/i.test(name) ||
    compiledSource.test(name) || name.startsWith('node_modules/@mixmark-io/domino/test/') ||
    /^node_modules\/node-pty\/prebuilds\//.test(name) && name.split('/')[3] !== target;
  function visit(relative) {
    for (const entry of fs.readdirSync(path.join(root, relative), {withFileTypes:true})) {
      const name = relative + '/' + entry.name;
      if (entry.isDirectory()) visit(name);
      else if (!entry.isFile()) throw Error('Linked or special DSH file: ' + name);
      else if (unused(name) || !runtimeFiles.included(name)) fs.unlinkSync(path.join(root,name));
    }
  }
  visit('node_modules');
}

function install(dir, platform, arch) {
  for (const file of ['package.json', 'package-lock.json'])
    fs.copyFileSync(path.join(desktop, 'runtime/dsh', file), path.join(dir, file));
  const cli = process.env.npm_execpath || (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : null);
  const args = ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-bin-links',
    '--prefer-offline', '--os=' + platform, '--cpu=' + arch];
  execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {cwd: dir, stdio: 'inherit'});
  // npm's hidden lock describes the build machine, not a runtime input.
  fs.rmSync(path.join(dir, 'node_modules/.package-lock.json'), {force: true});
  filterRuntimeFiles(dir, platform, arch);
  if (platform === 'darwin')
    fs.chmodSync(path.join(dir, 'node_modules/node-pty/prebuilds', platform + '-' + arch, 'spawn-helper'), 0o755);
}

export function stageRuntime({check = false, refresh = false, rebuild = false, packaging = false,
  platform = process.platform, arch = process.arch} = {}) {
  const output = packaging ? path.join(desktop, '.runtime/pack/dsh-runtime') : development;
  if (check || (!packaging && !refresh && !rebuild && fs.existsSync(path.join(output, 'receipt.json')) &&
      fs.readFileSync(path.join(output, 'receipt.json'), 'utf8') === JSON.stringify(receipt(platform, arch)))) {
    verifyRuntime(output, platform, arch);
    return;
  }
  fs.mkdirSync(path.dirname(output), {recursive: true});
  const tmp = fs.mkdtempSync(path.join(path.dirname(output), 'dsh-stage-'));
  const next = path.join(tmp, 'next');
  const previous = path.join(tmp, 'previous');
  try {
    fs.mkdirSync(next);
    install(next, platform, arch);
    verifyHarnessTree(next, manifest, lock, {production: true});
    adaptHarness(next, {refresh});
    adaptClientBrand(next, false, desktop);
    if (packaging) stagePreload(next);
    fs.writeFileSync(path.join(next, 'receipt.json'), JSON.stringify(receipt(platform, arch)));
    // A fingerprint refresh needs a fresh process to reload the reviewed hashes.
    if (!refresh) verifyRuntime(next, platform, arch, packaging);
    if (fs.existsSync(output)) fs.renameSync(output, previous);
    try {
      fs.renameSync(next, output);
    } catch (error) {
      if (fs.existsSync(previous)) fs.renameSync(previous, output);
      throw error;
    }
    fs.rmSync(previous, {recursive: true, force: true});
  } finally {
    if (!fs.existsSync(previous)) fs.rmSync(tmp, {recursive: true, force: true});
  }
}

if (import.meta.main) {
  stageRuntime({check: process.argv.includes('--check'), rebuild: process.argv.includes('--rebuild')});
  verifyBindings(development, desktop, process.execPath);
  console.log('Verified managed DSH ' + manifest.version + ' (adapted)');
}
