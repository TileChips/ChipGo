// Native builds use the current Node. Explicit macOS cross-builds download the
// target Node distribution, verify its checksum, and never copy a Linux/Windows binary.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');

// Use the same checked toolset as electron-builder. Only its notices stay on
// disk after installation. The extractor itself lives in the NSIS temp folder.
async function stageWindowsExtractor(projectDir) {
  const {getPath7za} = require('app-builder-lib/out/toolsets/7zip');
  const extractor = await getPath7za();
  const toolset = path.resolve(path.dirname(extractor), '..');
  const staging = path.join(projectDir, '.runtime', 'nsis');
  const notices = path.join(projectDir, '.runtime', 'host-runtime', '7zip');
  fs.mkdirSync(staging, {recursive:true});
  fs.mkdirSync(notices, {recursive:true});
  for (const file of ['LICENSE.txt', 'COPYING']) {
    fs.copyFileSync(path.join(toolset, file), path.join(notices, file));
  }
  fs.copyFileSync(extractor, path.join(staging, '7za.exe'));
}

module.exports = async context => {
  const arch = {0:'ia32',1:'x64',2:'arm',3:'arm64'}[context.arch];
  // Each supported Node 24 distribution uses the same module ABI.
  const nativeAbi = Number(process.versions.modules);
  const {stageRuntime} = await import('./stage-dsh-runtime.mjs');
  const {verifyWorkbench} = await import('./stage-workbench.mjs');
  verifyWorkbench();
  if (process.env.EDA_CROSS_MACOS === '1' && context.electronPlatformName === 'darwin' && process.platform === 'linux') {
    if (!['x64','arm64'].includes(arch)) throw Error('Unsupported macOS cross-build architecture');
    stageRuntime({platform:'darwin', arch, packaging:true});
    const version = fs.readFileSync(path.join(__dirname,'../../.nvmrc'),'utf8').trim();
    const name = `node-v${version}-darwin-${arch}`;
    const cache = path.join(context.packager.projectDir,'.runtime/node-downloads');
    fs.mkdirSync(cache,{recursive:true});
    const fetchBytes = async suffix => {
      const response = await fetch(`https://nodejs.org/dist/v${version}/${suffix}`);
      if (!response.ok) throw Error(`Node download failed: ${suffix} (${response.status})`);
      return Buffer.from(await response.arrayBuffer());
    };
    const sums = (await fetchBytes('SHASUMS256.txt')).toString('utf8');
    const expected = sums.split('\n').find(line => line.trim().endsWith(` ${name}.tar.gz`))?.split(/\s+/)[0];
    if (!/^[a-f0-9]{64}$/.test(expected || '')) throw Error('Official Node checksum missing');
    const bytes = await fetchBytes(`${name}.tar.gz`);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw Error('Node distribution checksum mismatch');
    const archive = path.join(cache,`${name}.tar.gz`);
    fs.writeFileSync(archive,bytes);
    execFileSync('tar',['-xzf',archive,'-C',cache]);
    const dest = path.join(context.packager.projectDir,'.runtime/host-runtime');
    fs.mkdirSync(dest,{recursive:true});
    const binary = fs.readFileSync(path.join(cache,name,'bin/node'));
    const {machoArchitectures} = require('./macho.cjs');
    if (!machoArchitectures(binary).includes(arch)) throw Error('Downloaded Node Mach-O architecture mismatch');
    fs.writeFileSync(path.join(dest,'node'),binary,{mode:0o755});
    fs.chmodSync(path.join(dest,'node'),0o755);
    fs.copyFileSync(path.join(cache,name,'LICENSE'),path.join(dest,'LICENSE'));
    fs.writeFileSync(path.join(dest,'runtime.json'),JSON.stringify({version,platform:'darwin',arch,nativeAbi,sha256:crypto.createHash('sha256').update(binary).digest('hex'),distributionSha256:expected,validation:'cross-built; not executed on macOS'},null,2));
    return;
  }
  if (process.versions.electron || !require('semver').satisfies(process.versions.node,require('../package.json').engines.node) || context.electronPlatformName !== process.platform || arch !== process.arch)
    throw Error('Host runtime packaging requires the supported native Node 24 runtime on the target architecture');
  stageRuntime({packaging:true});
  if (process.platform === 'win32') await stageWindowsExtractor(context.packager.projectDir);
  const dest = path.join(context.packager.projectDir, '.runtime/host-runtime');
  fs.mkdirSync(dest, {recursive:true});
  const binary = path.join(dest, process.platform === 'win32' ? 'node.exe' : 'node');
  fs.copyFileSync(process.execPath, binary);
  if (process.platform !== 'win32') fs.chmodSync(binary, 0o755);
  const candidates = [path.join(path.dirname(process.execPath),'LICENSE'), path.join(path.dirname(process.execPath),'../LICENSE')];
  const localLicense = candidates.find(file => fs.existsSync(file));
  const cachedLicense = path.join(dest, 'LICENSE');
  const license = localLicense ? fs.readFileSync(localLicense,'utf8') : fs.existsSync(cachedLicense)
    ? fs.readFileSync(cachedLicense,'utf8')
    : await (async () => {
      const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`);
      if (!response.ok) throw Error('Cannot obtain the matching Node license');
      return response.text();
    })();
  if (!license.includes('Node.js')) throw Error('Invalid Node runtime license');
  fs.writeFileSync(path.join(dest,'LICENSE'),license);
  fs.writeFileSync(path.join(dest,'runtime.json'),JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch,nativeAbi,sha256:crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')},null,2));
};
