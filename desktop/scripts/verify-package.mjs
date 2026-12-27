import {verifyDistribution} from './verify-distribution.mjs';
import {verifyRuntime, verifyBindings} from './stage-dsh-runtime.mjs';
import {verifyWorkbench} from './stage-workbench.mjs';
import {platformFiles} from '../../engine/runner/platform-files.mjs';
import {PDK_PLATFORMS as platforms} from '../../engine/runner/platforms.mjs';
import {runtimeFiles, compatibility, python} from '../tooling/components.mjs';
import releases from '../../engine/runner/api/runtime.cjs';
import inventory from '../../engine/runner/engine-inventory.cjs';
// Run after packaging and before publishing: stale unpacked runtime code must
// never be shipped alongside a newer source tag or archive integrity table.
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import macho from './macho.cjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const repository = path.dirname(desktop);
const metadata = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json')));
const app = path.resolve(process.argv[2] || path.join(desktop, metadata.build.directories.output, 'win-unpacked'));
const unpacked = path.join(app, app.endsWith('.app') ? 'Contents/Resources/app.asar.unpacked' : 'resources/app.asar.unpacked');
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const resources = path.dirname(unpacked);
const cross = process.argv[3] === '--cross-macos';
const series = JSON.parse(fs.readFileSync(path.join(desktop,'src/runtime/release-series.json')));
const expectedArch = cross ? process.argv[4] : process.arch;
const expectedPlatform = cross ? 'darwin' : process.platform;
if (cross && (!app.endsWith('.app') || !['x64','arm64'].includes(expectedArch))) throw Error('Invalid cross-verification target');
const componentSet = compatibility.verifyBundledSet(resources,{
  target:expectedPlatform+'-'+expectedArch,channel:series.channel === 'private' ? 'preview' : 'stable',
});
console.log('Verified bundled component set:', componentSet.id);
console.log('Verified bundled Python:', python.verifyPython(resources, expectedPlatform+'-'+expectedArch));
if (hash(path.join(resources,'eda-setup/Dockerfile')) !== hash(path.join(repository,'toolchain/Dockerfile')))
  throw Error('Packaged Dockerfile differs from release source');
const dshRoot = path.join(resources, 'dsh-runtime');
const edaSource = path.join(repository, 'engine/chipgo_engine');
const packagedEngine = path.join(resources, 'eda-engine', 'desktop', 'eda');
inventory.verifyStagedInventory(packagedEngine);
releases.packagedEngine(resources);
for (const [id, platform] of Object.entries(platforms)) {
  const rules = {...platform.localRules};
  if (platform.signoffBundle) rules[platform.signoffBundle.file] = platform.signoffBundle.sha256;
  for (const [file, digest] of Object.entries(platform.implementationAssets)) rules['platforms/'+file] = digest;
  for (const [file, digest] of Object.entries(rules)) {
    if (!file.startsWith('platforms/'+id+'/') || hash(path.join(packagedEngine, file)) !== digest) {
      throw Error('Packaged platform file differs from its lock: '+file);
    }
  }
}
for (const name of inventory.engineFiles(edaSource)) {
  if (hash(path.join(edaSource, name)) !== hash(path.join(packagedEngine, name))) {
    throw Error('Packaged EDA engine differs from release source: ' + name);
  }
}
const flowSource = path.join(desktop, 'examples/flow');
const packagedFlows = path.join(resources, 'flow-examples');
const flowTemplates = ['adapter.py', 'registry.json'];
const packagedTemplates = fs.readdirSync(packagedFlows, {withFileTypes: true});
if (packagedTemplates.length !== flowTemplates.length ||
    packagedTemplates.some(entry => !entry.isFile() || !flowTemplates.includes(entry.name))) {
  throw Error('Packaged flow example inventory differs from the published examples');
}
for (const name of flowTemplates) {
  if (hash(path.join(flowSource, name)) !== hash(path.join(packagedFlows, name)))
    throw Error('Packaged flow example differs from release source: ' + name);
}
const runtimeDir = path.join(resources, 'host-runtime');
const runtime = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'runtime.json')));
const expected = process.argv.includes('--private-collaborators') ? 'private' :
  process.argv.includes('--public') ? 'public' : series.channel;
if (series.channel !== expected) throw Error('Release source channel differs from requested distribution');
const channel = verifyDistribution(resources,expected === 'private',{
  mac:app.endsWith('.app'), testOnly:process.argv.includes('--test-package') || cross,
  target:process.argv.includes('--windows-setup') ? 'windows-x64' : undefined,
});
console.log('Distribution:',channel);
const node = path.join(runtimeDir, expectedPlatform === 'win32' ? 'node.exe' : 'node');
if (runtime.platform !== expectedPlatform || runtime.arch !== expectedArch || runtime.sha256 !== hash(node) || (!cross && execFileSync(node,['--version'],{encoding:'utf8'}).trim() !== 'v'+runtime.version))
  throw Error('Packaged Node runtime identity or architecture mismatch');
if (!cross && Number(execFileSync(node,['-p','process.versions.modules'],{encoding:'utf8'})) !== componentSet.components.runtime.nativeAbi)
  throw Error('Packaged Node native ABI mismatch');
if (cross) {
  const check = file => {
    if (!macho.machoArchitectures(fs.readFileSync(file)).includes(expectedArch)) throw Error('Wrong Mach-O architecture: '+file);
    if (!(fs.statSync(file).mode & 0o111)) throw Error('Missing executable permission: '+file);
  };
  check(node);
  check(path.join(app,'Contents/MacOS/ChipGO'));
  check(path.join(app,'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'));
  const modules = path.join(dshRoot,'node_modules');
  for (const name of [`node-addon-require-builtin-darwin-${expectedArch}`,`@koromix/koffi-darwin-${expectedArch}`,`@img/sharp-darwin-${expectedArch}`,`@img/sharp-libvips-darwin-${expectedArch}`,`sherpa-onnx-darwin-${expectedArch}`]) {
    const folder = path.join(modules,name);
    const binaries = [];
    const find = dir => { for(const entry of fs.readdirSync(dir,{withFileTypes:true})) { const file=path.join(dir,entry.name); if(entry.isDirectory()) find(file); else if(/\.(node|dylib)$/.test(entry.name)) binaries.push(file); } };
    find(folder);
    if (!binaries.length) throw Error('Missing native addon: '+name);
    for (const file of binaries) {
      if (!macho.machoArchitectures(fs.readFileSync(file)).includes(expectedArch)) throw Error('Wrong addon architecture: '+file);
    }
  }
  check(path.join(modules,`node-pty/prebuilds/darwin-${expectedArch}/spawn-helper`));
  if (!macho.machoArchitectures(fs.readFileSync(path.join(modules,`node-pty/prebuilds/darwin-${expectedArch}/pty.node`))).includes(expectedArch)) throw Error('Wrong node-pty architecture');
}
if (!fs.readFileSync(path.join(runtimeDir,'LICENSE'),'utf8').includes('Node.js')) throw Error('Missing Node runtime license');
if (expectedPlatform === 'win32') {
  const helper = path.join(dshRoot,'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/x64/dsh-cua-windows.exe');
  if (!fs.statSync(helper).size) throw Error('Missing Windows DSH helper');
  for (const file of ['LICENSE.txt','COPYING']) {
    if (!fs.statSync(path.join(runtimeDir,'7zip',file)).size) throw Error('Missing 7-Zip notice: '+file);
  }
}
if (fs.existsSync(path.join(unpacked, 'node_modules/@deepseek-ai')) ||
    fs.existsSync(path.join(unpacked, 'node_modules/node-pty')))
  throw Error('Duplicate Harness installation in Electron shell');
verifyRuntime(dshRoot, expectedPlatform, expectedArch);
verifyWorkbench(path.join(resources, 'chipgo-workbench'));
if (!cross) verifyBindings(dshRoot, path.join(unpacked, 'desktop'), node);
const deepseekModules = path.join(dshRoot, 'node_modules', '@deepseek-ai');
// electron-builder can omit a peer that npm installed only in the checkout.
const missingPeers = new Set();
if (fs.existsSync(deepseekModules)) {
  for (const entry of fs.readdirSync(deepseekModules, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const peerManifestPath = path.join(deepseekModules, entry.name, 'package.json');
    if (!fs.existsSync(peerManifestPath)) continue;
    let peerManifest;
    try {
      peerManifest = JSON.parse(fs.readFileSync(peerManifestPath, 'utf8'));
    } catch {
      continue;
    }
    for (const peer of Object.keys(peerManifest.peerDependencies || {})) {
      if (!peer.startsWith('@deepseek-ai/')) continue;
      if (!fs.existsSync(path.join(dshRoot, 'node_modules', peer))) {
        missingPeers.add(`${peer} (peer of ${peerManifest.name})`);
      }
    }
  }
}
if (missingPeers.size) throw Error('Packaged runtime is missing peer packages: ' + [...missingPeers].sort().join(', '));
for (const required of ['desktop/src/main.cjs', 'desktop/src/host-bootstrap.cjs', 'desktop/src/agent-host.cjs', 'plugins/dsh/agent/src/host.mjs',
  'desktop/src/setup/preview-public-key.pem', 'desktop/src/setup/stable-public-key.pem']) {
  const packaged = path.join(unpacked, required);
  if (!fs.existsSync(packaged)) throw Error(`Packaged supervisor entry is missing from app.asar.unpacked: ${required}`);
}
// Check the actual archive as well as the unpacked files. An exclusion in
// asarUnpack alone would still leak sources in app.asar.
const archive = createRequire(import.meta.url)('@electron/asar').listPackage(path.join(resources,'app.asar'));
const managedSource = /^(?:desktop|engine|plugins|core)\//;
for (const raw of archive) {
  const name = raw.split(path.sep).join('/').replace(/^\//,'');
  if (!runtimeFiles.included(name) || (managedSource.test(name) && !fs.existsSync(path.join(repository,name))) ||
      /^(?:\.runtime|dsh-home|eda-agent-api|\.git|\.env)(?:\/|$)/.test(name)) {
    throw Error('Unexpected file in application archive: '+name);
  }
}
if (!cross && expectedPlatform === 'darwin') {
  const output = execFileSync(node,['-e',[
    "const pty = require(process.argv[1]);",
    "const child = pty.spawn('/bin/sh',['-c','printf CHIPGO_TERMINAL_OK'],{env:{PATH:'/usr/bin:/bin'}});",
    "child.onData(data=>process.stdout.write(data));",
    "child.onExit(({exitCode})=>{process.exitCode=exitCode;});",
  ].join(''),path.join(dshRoot,'node_modules/node-pty')],{encoding:'utf8',timeout:15000});
  if (output.trim() !== 'CHIPGO_TERMINAL_OK') throw Error('Packaged terminal startup failed');
}
let checked = 0;
function installed(name) {
  return path.join(unpacked, name.startsWith('core' + path.sep) ? 'node_modules/@chipgo' : '', name);
}
function verify(relative) {
  const source = path.join(repository, relative);
  const packagedDir = installed(relative);
  if (fs.existsSync(packagedDir)) {
    for (const entry of fs.readdirSync(packagedDir,{withFileTypes:true})) {
      const name = path.join(relative,entry.name);
      if (entry.isSymbolicLink() || !fs.existsSync(path.join(repository,name))) {
        throw Error('Stale or linked packaged source: '+name);
      }
    }
  }
  for (const entry of fs.readdirSync(source, {withFileTypes: true})) {
    if (entry.name === 'node_modules' || entry.name === '__pycache__' ||
        entry.name.startsWith('.') || entry.name.endsWith('.pyc')) continue;
    const name = path.join(relative, entry.name);
    if (!runtimeFiles.included(name.split(path.sep).join('/'))) {
      if (fs.existsSync(installed(name))) throw Error('Unexpected packaged source: '+name);
      continue;
    }
    if (entry.isDirectory()) verify(name);
    else if (entry.isFile()) {
      const packaged = installed(name);
      const source = path.join(repository, name);
      if (!fs.existsSync(packaged)) {
        throw Error('Packaged runtime differs from release source: ' + name);
      }
      if (hash(source) !== hash(packaged)) {
        const checkoutText = /\.(?:[cm]?js|jsx|css|html|json|md|pem)$/.test(name);
        const readText = file => fs.readFileSync(file, 'latin1').replace(/\r\n/g, '\n');
        if (!checkoutText || readText(source) !== readText(packaged)) {
          throw Error('Packaged runtime differs from release source: ' + name);
        }
      }
      checked++;
    }
  }
}
verify('engine/runner');
verify('plugins/dsh/agent/src');
verify('plugins/dsh/shared');
verify('plugins/dsh/workbench/src');
verify(path.normalize('core/src'));
for (const name of ['core/package.json', 'plugins/dsh/agent/package.json', 'plugins/dsh/agent/host.mjs', 'plugins/dsh/agent/desktop.cjs', 'plugins/dsh/workbench/desktop.mjs']) {
  if (hash(installed(path.normalize(name))) !== hash(path.join(repository, name))) throw Error('Changed package entry: ' + name);
}
const coreLock = JSON.parse(fs.readFileSync(path.join(repository,'core/package-lock.json')));
for (const [dir, entry] of Object.entries(coreLock.packages)) {
  if (!dir) continue;
  const pkg = JSON.parse(fs.readFileSync(path.join(unpacked, dir, 'package.json')));
  if (pkg.version !== entry.version) throw Error('Unexpected Core dependency version: '+dir);
}
for (const name of ['skills.js','eda/references','adaptation','.runtime','.env','.git']) {
  if (fs.existsSync(path.join(unpacked,name))) throw Error('Unexpected packaged data: '+name);
}
verify('desktop/src');
for (const name of ['simulation-protocol.json', 'implementation-parameters.json', 'flow-stages.json', 'flow-providers.json', 'docker-identities.json', 'orfs-lock.json',
  ...Object.values(inventory.powerHelpers), ...platformFiles]) {
  const relative = path.join('engine/chipgo_engine', name);
  const packaged = path.join(unpacked, relative);
  if (!fs.existsSync(packaged) || hash(packaged) !== hash(path.join(repository, relative))) {
    throw Error('Packaged runtime differs from release source: ' + relative);
  }
  checked++;
}
console.log(`Verified ${checked} unpacked runtime files against release ${metadata.version}`);
if (cross) console.log(`macOS ${expectedArch}: static binary/source verification only; native execution NOT tested`);
