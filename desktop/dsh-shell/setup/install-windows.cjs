const fs = require('node:fs/promises');
const path = require('node:path');
const {parseArgs} = require('node:util');
const {stageToolchain} = require('./stage-toolchain.cjs');
const manuals = require('../manual-library.cjs');
const {toolchainManifestVersion: pinnedToolchainVersion} = require('../../harness/release-series.json');
const {SETUP_COMPONENTS,readStableSetupPublicKey} = require('./toolchain-manifest.cjs');
const {provisionWindowsRuntime} = require('./windows-wsl.cjs');
const {stageEngine,markRuntimeReady} = require('./managed-runtime.cjs');

async function installWindows({manifest, publicKey, version, toolchainVersion = version, cacheDir, mode, volumeDir,
  phase, managedDir, engineDir, userData, onProgress}, run) {
  if (!['prepare','system','user'].includes(phase)) throw new Error('Invalid Windows setup phase');
  const componentNames = {
    prepare:SETUP_COMPONENTS['windows-x64'],
    system:['wsl-runtime.msi'],
    user:['wsl-rootfs.tar','orfs-images.tar'],
  };
  if (phase!=='system' && manifest.components.some(component=>component.name===manuals.asset))
    componentNames[phase]=[...componentNames[phase],manuals.asset];
  const staged = await stageToolchain(manifest, {
    publicKey, appVersion:toolchainVersion, target:'windows-x64', cacheDir, mode, volumeDir, onProgress,
    fromRegistry:mode==='online',
    componentNames:componentNames[phase].filter(name=>mode!=='online' || name!=='orfs-images.tar'),
  });
  if (phase === 'prepare') return {prepared:true};
  if (phase === 'system') return {path:staged[0].path, sha256:manifest.components.find(({name}) => name === 'wsl-runtime.msi').sha256};
  const parent = path.join(managedDir,'wsl');
  await fs.mkdir(parent,{recursive:true});
  const files = new Map(staged.map(item => [item.name,item.path]));
  if (files.has(manuals.asset)) await manuals.installBundle(files.get(manuals.asset),userData,version);
  const lock = JSON.parse(await fs.readFile(path.join(engineDir,'desktop','eda','orfs-lock.json'),'utf8'));
  return provisionWindowsRuntime({
    version, rootfs:files.get('wsl-rootfs.tar'), imageArchive:files.get('orfs-images.tar'), cacheDir,
    installDir:path.join(parent,version), engineDir, lock, started:onProgress,
  },run);
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 setup only');
  const {values} = parseArgs({options:{
    manifest:{type:'string'}, cache:{type:'string'}, volumes:{type:'string'}, mode:{type:'string'}, version:{type:'string'},
    phase:{type:'string'}, 'managed-dir':{type:'string'}, 'resources-dir':{type:'string'}, 'profile-dir':{type:'string'},
  }});
  if (!values.version || !values.manifest || !values.cache ||
      (values.phase === 'user' && (!values['managed-dir'] || !values['resources-dir'] || !values['profile-dir']))) {
    throw new Error('Windows setup version, manifest and installation directories are required');
  }
  const meta = await fs.lstat(values.manifest);
  if (!meta.isFile() || meta.size > 8 * 1024 ** 2) throw new Error('Invalid setup manifest file');
  const manifest = JSON.parse(await fs.readFile(values.manifest,'utf8'));
  const publicKey = readStableSetupPublicKey();
  const userPhase = values.phase === 'user';
  const userData = userPhase ? path.resolve(values['profile-dir']) : null;
  const engineDir = userPhase ? stageEngine(path.resolve(values['resources-dir']),userData,values.version) : null;
  const result = await installWindows({
    manifest, publicKey, version:values.version, toolchainVersion:pinnedToolchainVersion, cacheDir:path.resolve(values.cache), mode:values.mode,
    volumeDir:values.volumes, phase:values.phase, managedDir:userPhase ? path.resolve(values['managed-dir']) : null,
    engineDir, userData, onProgress:value => process.stderr.write(JSON.stringify(value)+'\n'),
  });
  if (userPhase) markRuntimeReady({userData,version:values.version,report:result.report});
  process.stdout.write(JSON.stringify(result)+'\n');
}

module.exports = {installWindows};
if (require.main === module) main().catch(error => {
  process.stderr.write(error.message+'\n');
  process.exitCode = 1;
});
