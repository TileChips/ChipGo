// Run with the Node executable included in the installed ChipGO app.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');

const resources = path.resolve(__dirname, '..');
const shellDir = path.join(resources, 'app.asar.unpacked', 'dsh-shell');
const setup = name => require(path.join(shellDir, 'setup', name + '.cjs'));
const {stageEngine, managedRuntime, markRuntimeReady, runtimeDirectory, unixRuntimeEnvironment} = setup('managed-runtime');
const {extractTools} = setup('unix-first-launch');
const {readStableSetupPublicKey} = setup('toolchain-manifest');
const {stageToolchain} = setup('stage-toolchain');
const registry = setup('registry');
const {macDataRoot, readPointer} = require(path.join(shellDir, 'data-dir.cjs'));
const manuals = require(path.join(shellDir, 'manual-library.cjs'));
const {toolchainManifestVersion} = require(path.join(shellDir, '../harness/release-series.json'));
const limaRelease = 'https://github.com/lima-vm/lima/releases/download/v2.3.1/';
const limaArchive = 'lima-2.3.1-Darwin-arm64.tar.gz';
const limaSha256 = '79d2b6c357cfd1c4a93ead440d7f545c5b5e159d1c2090c4a2b418cfa4198bc1';
const ubuntuArchive = 'ubuntu-26.04-server-cloudimg-arm64.img';
const ubuntuRelease = 'https://cloud-images.ubuntu.com/releases/resolute/';
const ubuntuDigest = 'sha256:acb311a9343b123eab094ffd2bc21ba29dea96a39d40f24f0aff3feef1492a89';

function progress(message) {
  if (process.connected) process.send(message, () => {});
}

async function downloadLima(cache, scratch) {
  const archive = path.join(cache, limaArchive);
  const hash = async file => {
    const sum = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) sum.update(chunk);
    return sum.digest('hex');
  };
  if (fs.existsSync(archive) && await hash(archive) === limaSha256) return archive;
  const temporary = path.join(scratch, limaArchive);
  execFileSync('/usr/bin/curl', ['--fail', '--location', '--retry', '3', '--output', temporary, limaRelease + limaArchive], {stdio:'inherit'});
  if (await hash(temporary) !== limaSha256) throw Error('Lima archive SHA-256 mismatch');
  fs.renameSync(temporary, archive);
  return archive;
}

async function install() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || process.getuid() === 0)
    throw Error('Run as the desktop user on an Apple Silicon Mac.');
  const version = execFileSync('/usr/libexec/PlistBuddy', ['-c','Print :CFBundleShortVersionString',path.join(resources,'../Info.plist')], {encoding:'utf8'}).trim();
  const base = process.argv[2] || process.env.EDA_STUDIO_TEST_DATA;
  const defaultRoot = base || macDataRoot(path.join(os.homedir(), 'Library/Application Support'));
  const userData = base || readPointer(defaultRoot) || defaultRoot;
  if (!path.isAbsolute(userData)) throw Error('The desktop data directory must be absolute.');
  const root = runtimeDirectory(userData, version);
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const lock = path.join(root,'.setup.lock');
  // Serialize the desktop setup with the command-line installer, even if the
  // desktop closes during a download. shlock also recovers a dead owner.
  const deadline = Date.now() + 30 * 60 * 1000;
  for (;;) {
    const result = spawnSync('/usr/bin/shlock',['-f',lock,'-p',String(process.pid)]);
    if (result.error) throw result.error;
    if (result.status === 0) break;
    if (!fs.existsSync(lock) || Date.now() >= deadline) throw Error('Could not acquire the macOS EDA setup lock.');
    await delay(1000);
  }
  try {
    await setupRuntime(userData,version,root);
    // The standalone installer can also run without a desktop process.
    if (!process.send) await setup('image-upgrade').cleanupReplacedImages({userData,version,resources})
      .catch(error=>console.warn('Deferred EDA image cleanup: '+error.message));
  }
  finally { fs.unlinkSync(lock); }
}

async function setupRuntime(userData, version, root) {
  const runtime = unixRuntimeEnvironment(userData, version);
  const instance = runtime.CHIPGO_LIMA_INSTANCE;
  const env = {...process.env,LIMA_HOME:runtime.CHIPGO_LIMA_HOME};
  const lima = (args, options = {}) => execFileSync(runtime.CHIPGO_LIMACTL, args, {env,encoding:'utf8',...options});
  const guest = (args, options) => lima(['shell','--tty=false','--workdir=/',instance,'--',...args], options);
  const verify = engine => {
    progress({stage:'verify'});
    const report = JSON.parse(guest(['env','CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipmind/klayout','python3',path.join(engine,'desktop/eda/doctor.py'),'--managed-setup']));
    markRuntimeReady({userData,version,report});
    console.log(JSON.stringify(report,null,2));
    console.log('Local EDA is ready. Open or restart ChipGO.');
  };
  const installed = managedRuntime({isPackaged:true,getVersion:()=>version},userData,process.platform,process.arch,resources);
  const instanceConfig = path.join(runtime.CHIPGO_LIMA_HOME, instance, 'lima.yaml');
  if (fs.existsSync(instanceConfig) && fs.existsSync(runtime.CHIPGO_LIMACTL)) {
    progress({stage:'runtime'});
    lima(['start','--tty=false',instance], {stdio:'inherit'});
    if (installed && fs.existsSync(manuals.installedBundle(userData,version))) {
      try { verify(installed.workspace); return; } catch (error) { console.error('Runtime check failed: ' + error.message); }
    }
    // A stopped daemon is itself repairable. With a running daemon, require a
    // successful container listing before restarting any guest services.
    if (guest(['systemctl','show','--property=ActiveState','--value','docker.service']).trim() === 'active' &&
        guest(['docker','ps','--quiet']).trim()) throw Error('Wait for the active EDA containers to finish before repairing the runtime.');
  }
  const cache = path.join(root, 'downloads');
  fs.mkdirSync(cache, {recursive:true,mode:0o700});
  const scratch = fs.mkdtempSync(path.join(cache, '.install-'));
  try {
    progress({stage:'online-files'});
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname,'toolchain-linux-x64.json'),'utf8'));
    const archives = await stageToolchain(manifest, {
      appVersion:toolchainManifestVersion, target:'linux-x64', publicKey:readStableSetupPublicKey(), cacheDir:cache,
      mode:'online', fromRegistry:true, componentNames:['ubuntu-runtime.tar',manuals.asset],
      onProgress:event => {
        if (event.state === 'staged') console.log('Verified ' + event.component);
        if (event.state === 'transferring') progress({stage:'online-files',fraction:event.fraction});
      },
    });
    const bundle = archives.find(entry => entry.name === 'ubuntu-runtime.tar').path;
    await manuals.installBundle(archives.find(entry => entry.name === manuals.asset).path, userData, version);
    const archive = await downloadLima(cache, scratch);
    progress({stage:'unix-unpack'});
    await extractTools({root,archive,sha256:limaSha256,programs:['bin/limactl']}, (cmd,args) => execFileSync(cmd,args,{stdio:'inherit'}));
    const engine = stageEngine(resources, userData, version);
    const projects = path.join(os.homedir(), 'ChipGO-Projects');
    const starter = path.join(userData, 'workspaces');
    for (const dir of [projects, starter, runtime.CHIPGO_LIMA_HOME]) fs.mkdirSync(dir, {recursive:true,mode:0o700});
    progress({stage:'runtime'});
    if (!fs.existsSync(instanceConfig)) {
      const config = {
        vmType:'vz', arch:'aarch64', cpus:Math.min(6,os.availableParallelism()), memory:'12GiB', disk:'72GiB',
        vmOpts:{vz:{rosetta:{enabled:true,binfmt:true}}},
        images:['release-20261129','release'].map(folder => ({location:ubuntuRelease + folder + '/' + ubuntuArchive,arch:'aarch64',digest:ubuntuDigest})),
        mountType:'virtiofs', mounts:[{location:engine,writable:true},{location:projects,writable:true},{location:starter,writable:true},
          {location:cache,mountPoint:'/mnt/chipgo-assets',writable:false}],
        containerd:{system:false,user:false},
      };
      const configFile = path.join(scratch,'guest.yaml');
      fs.writeFileSync(configFile, JSON.stringify(config), {mode:0o600});
      lima(['create','--tty=false','--name='+instance,configFile], {stdio:'inherit'});
    }
    lima(['start','--tty=false',instance], {stdio:'inherit'});
    const digest = path.basename(bundle);
    guest(['sudo','-n','bash','-s','--','/mnt/chipgo-assets/'+digest,digest,guest(['id','-un']).trim()], {
      input:fs.readFileSync(path.join(__dirname,'provision-guest.sh')), stdio:['pipe','inherit','inherit'],
    });
    const lock = JSON.parse(fs.readFileSync(path.join(engine,'desktop/eda/orfs-lock.json')));
    progress({stage:'images'});
    await registry.pullImages(args => {
      if (args[0] === 'pull') console.log('Pulling ' + args[1]);
      const stdout = guest(['env','DOCKER_DEFAULT_PLATFORM='+lock.architecture,'docker',...args],{maxBuffer:16*1024*1024});
      return {stdout};
    },lock);
    verify(engine);
  } finally {
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}

install().catch(error => {
  console.error(error.message);
  progress({error:error.message});
  process.exitCode = 1;
});
