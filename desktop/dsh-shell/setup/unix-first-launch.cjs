const {execFile} = require('node:child_process');
const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {promisify} = require('node:util');
const {setTimeout:delay} = require('node:timers/promises');
const {stageToolchain} = require('./stage-toolchain.cjs');
const manuals = require('../manual-library.cjs');
const {SETUP_COMPONENTS, verifySetupToolchain} = require('./toolchain-manifest.cjs');
const {stageEngine,markRuntimeReady,runtimeDirectory,unixRuntimeEnvironment,linuxSocket} = require('./managed-runtime.cjs');
const {provisionMacRuntime} = require('./macos-lima.cjs');
const {loadUbuntuToolchain} = require('./linux-rootless.cjs');

const exec = promisify(execFile);
const COMPONENTS = {
  darwin:SETUP_COMPONENTS['macos-x64'],
  linux:SETUP_COMPONENTS['linux-x64'],
};

async function unixSetupRequest(resources, baseUserData, platform = process.platform, arch = process.arch, argv = process.argv) {
  if (!COMPONENTS[platform] || (platform === 'linux' ? arch !== 'x64' : !['x64','arm64'].includes(arch))) return null;
  const setup = path.join(resources,'eda-setup');
  let mode;
  try {mode = (await fs.readFile(path.join(setup,'mode.txt'),'utf8')).trim();}
  catch (error) {if (error.code === 'ENOENT') return null; throw error;}
  if (!['online','offline'].includes(mode)) throw new Error('Invalid built-in setup mode');
  const target = (platform === 'darwin' ? 'macos' : 'linux')+'-'+arch;
  const file = path.join(setup,'toolchain-'+target+'.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 ** 2) throw new Error('Invalid installation manifest');
  let volumeDir = null;
  if (mode === 'offline' && platform === 'linux') {
    volumeDir = path.join(setup,'offline-volumes');
    const embedded = await fs.lstat(volumeDir).catch(error => {
      if (error.code === 'ENOENT') throw new Error('The Ubuntu offline package is missing its embedded volumes');
      throw error;
    });
    if (!embedded.isDirectory()) throw new Error('Invalid embedded Ubuntu toolchain directory');
  } else if (mode === 'offline') {
    const marker = path.join(baseUserData,'eda-setup','volumes.txt');
    const prefix = '--chipgo-setup-volumes=';
    const passed = argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
    volumeDir = passed ?? (await fs.readFile(marker,'utf8')).replace(/\r?\n$/,'');
    if (!path.isAbsolute(volumeDir) || /[\u0000-\u001f]/.test(volumeDir)) throw new Error('Offline install source is not available');
    if (passed) {
      await fs.mkdir(path.dirname(marker),{recursive:true,mode:0o700});
      await fs.writeFile(marker,volumeDir+'\n',{mode:0o600});
    }
  }
  return {mode,volumeDir,target,manifest:JSON.parse(await fs.readFile(file,'utf8'))};
}

async function runtimeExecutable(root,relative) {
  const resolved = await fs.realpath(path.join(root,relative));
  const confined = path.relative(await fs.realpath(root),resolved);
  if (!confined || confined.startsWith('..'+path.sep) || path.isAbsolute(confined) ||
      !(await fs.stat(resolved)).isFile()) throw new Error('Invalid packaged program: '+relative);
  await fs.access(resolved,constants.X_OK);
  return resolved;
}

async function extractTools({root,archive,sha256,programs},run) {
  const tools = path.join(root,'tools');
  try {
    const recorded = (await fs.readFile(path.join(tools,'.image-sha256'),'utf8')).trim();
    if (recorded !== sha256) throw new Error('Installed toolchain differs from the signed archive');
    for (const file of programs) await runtimeExecutable(tools,file);
    return tools;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {await fs.lstat(tools); throw new Error('Managed tools directory is incomplete');}
    catch (state) {if (state.code !== 'ENOENT') throw state;}
  }
  const temporary = await fs.mkdtemp(path.join(root,'.tools-'));
  try {
    // The installer has already authenticated this archive. Allow only
    // unprivileged extraction into a new owned directory.
    await run('/usr/bin/tar',['-xf',archive,'-C',temporary,'--no-same-owner'],{timeout:600000,maxBuffer:256 * 1024});
    for (const file of programs) await runtimeExecutable(temporary,file);
    await fs.writeFile(path.join(temporary,'.image-sha256'),sha256+'\n',{flag:'wx'});
    await fs.rename(temporary,tools);
  } finally {
    await fs.rm(temporary,{recursive:true,force:true});
  }
  return tools;
}

function unitArgument(value, command = true) {
  if (/[\u0000-\u001f]/.test(value)) throw new Error('Invalid rootless service path');
  const quoted = value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%');
  return '"' + (command ? quoted.replaceAll('$','$$$$') : quoted) + '"';
}

async function installUbuntuDependencies(component,mode,run) {
  const source = await fs.readFile(path.join(__dirname,'ubuntu-system-deps.py'),'utf8');
  const args = ['-I','-c',source,component.file,String(component.size),component.sha256,mode];
  const options = {timeout:900000,maxBuffer:1024 * 1024};
  // A new application version gets its own runtime directory. Query dpkg
  // before requesting authorization again for dependencies already present.
  try {
    await run('/usr/bin/python3',[...args,'--check'],options);
    return;
  } catch (error) {
    if (error.code !== 10) throw error;
  }
  await run('/usr/bin/pkexec',['/usr/bin/python3',...args],options);
}

async function startUbuntuEngine({root,tools,userData,version,env},run) {
  const socket = linuxSocket(userData,version);
  const config = path.join(root,'docker-daemon.json');
  const state = path.join(root,'rootless-state');
  const unitName = path.basename(socket,'.sock')+'.service';
  const units = path.join(process.env.XDG_CONFIG_HOME || path.join(require('node:os').homedir(),'.config'),'systemd','user');
  await fs.mkdir(units,{recursive:true,mode:0o700});
  await fs.mkdir(state,{recursive:true,mode:0o700});
  await fs.writeFile(config,JSON.stringify({features:{'containerd-snapshotter':true}})+'\n',{mode:0o600});
  const argv = [path.join(tools,'bin','dockerd-rootless.sh'),'--host','unix://'+socket,
    '--data-root',path.join(root,'container-data'),'--exec-root',socket.slice(0,-5),
    '--pidfile',socket+'.pid','--config-file',config];
  const unit = [
    '[Unit]','Description=ChipGO rootless container engine',
    '[Service]','Environment='+unitArgument('PATH='+env.PATH,false),
    'Environment='+unitArgument('DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR='+state,false),
    'ExecStart='+argv.map(unitArgument).join(' '),
    'Restart=on-failure','[Install]','WantedBy=default.target','',
  ].join('\n');
  const unitPath = path.join(units,unitName);
  try {await fs.writeFile(unitPath,unit,{flag:'wx',mode:0o644});}
  catch (error) {
    if (error.code !== 'EEXIST' || await fs.readFile(unitPath,'utf8') !== unit) throw error;
  }
  const options = {env:{...process.env,...env},timeout:90000,maxBuffer:256 * 1024};
  await run('/usr/bin/systemctl',['--user','daemon-reload'],options);
  await run('/usr/bin/systemctl',['--user','enable','--now',unitName],options);
  const docker = path.join(tools,'bin','docker');
  for (let attempt = 0; attempt < 30; attempt++) {
    try {await run(docker,['info','--format','{{.ServerVersion}}'],{...options,timeout:4000}); return {socket,docker};}
    catch (error) {if (attempt === 29) throw error; await delay(600);}
  }
}

async function runUnixSetup({appVersion, toolchainVersion = appVersion, resources, userData, target, manifest, mode, volumeDir,
  publicKey, platform = process.platform, arch = process.arch, userHome, onProgress, onStage = () => {}},run = exec) {
  const expected = (platform === 'darwin' ? 'macos' : platform)+'-'+arch;
  if (!COMPONENTS[platform] || target !== expected) throw new Error('Installer does not match this platform');
  const payload = verifySetupToolchain(manifest,{publicKey,appVersion:toolchainVersion,target});
  const root = runtimeDirectory(userData,appVersion);
  const cacheDir = path.join(root,'downloads');
  const args = {manifest,publicKey,appVersion:toolchainVersion,target,cacheDir,mode,volumeDir,onProgress};
  const withManuals=payload.components.some(component=>component.name===manuals.asset);
  const fromRegistry = platform==='linux' && mode==='online';
  const names = withManuals ? [...COMPONENTS[platform],manuals.asset] : COMPONENTS[platform];
  const staged = await stageToolchain(manifest,{...args,fromRegistry,
    componentNames:names.filter(name=>!fromRegistry || name!=='orfs-images.tar')});
  onStage('unix-unpack');
  if (withManuals) await manuals.installBundle(staged.find(row=>row.name===manuals.asset).path,userData,appVersion);
  const component = name => ({
    ...payload.components.find(value => value.name === name),
    file:staged.find(value => value.name === name).path,
  });
  const engineDir = stageEngine(resources,userData,appVersion);
  const engine = path.join(engineDir,'desktop','eda');
  const lock = JSON.parse(await fs.readFile(path.join(engine,'orfs-lock.json'),'utf8'));
  const env = unixRuntimeEnvironment(userData,appVersion,platform,userHome);
  const runtime = component(COMPONENTS[platform][0]);
  let report;
  if (platform === 'darwin') {
    const tools = await extractTools({root,archive:runtime.file,sha256:runtime.sha256,programs:['bin/limactl']},run);
    const guest = component('lima-guest.qcow2');
    onStage('runtime');
    ({report} = await provisionMacRuntime({arch,engineDir,guestImage:guest.file,guestSha256:guest.sha256,
      imageArchive:component('orfs-images.tar').file,lock,
      limactl:path.join(tools,'bin','limactl'),home:env.CHIPGO_LIMA_HOME,instance:env.CHIPGO_LIMA_INSTANCE,onStage},run));
  } else {
    const programs = ['bin/docker','bin/dockerd-rootless.sh','bin/python3','klayout/klayout'];
    const tools = await extractTools({root,archive:runtime.file,sha256:runtime.sha256,programs},run);
    const deps = component('ubuntu-system-debs.tar');
    const marker = path.join(root,'ubuntu-deps-sha256');
    const installed = await fs.readFile(marker,'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (installed.trim() !== deps.sha256) {
      onStage('ubuntu-dependencies');
      await installUbuntuDependencies(deps,mode,run);
      await fs.writeFile(marker,deps.sha256+'\n',{mode:0o600});
    }
    onStage('runtime');
    const {socket,docker} = await startUbuntuEngine({root,tools,userData,version:appVersion,env},run);
    onStage('images');
    await loadUbuntuToolchain({...args,version:appVersion,socket,docker,lock},run);
    onStage('verify');
    const probe = await run(path.join(tools,'bin','python3'),[path.join(engine,'doctor.py'),'--managed-setup'],{
      env:{...process.env,...env},timeout:120000,maxBuffer:256 * 1024,
    });
    report = JSON.parse(probe.stdout);
  }
  markRuntimeReady({userData,version:appVersion,platform,arch,report});
  return report;
}

module.exports = {extractTools,runUnixSetup,unixSetupRequest};
