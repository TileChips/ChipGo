// Retire superseded images only in stores created by packaged desktop setup.
// Never use the host's default Docker context or run a global prune.
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {toolEnvironment} = require('../environment-command.cjs');
const {registry} = require('./registry.cjs');
const {managedRuntime,previousRuntimes,readReceipt,writeReceipt,installedImageIds,
  runtimeDirectory,unixRuntimeEnvironment,linuxSocket} = require('./managed-runtime.cjs');

async function removeReplacedImage(docker,id) {
  const present = async () => (await docker(['image','ls','--no-trunc','--quiet'])).split(/\s+/).includes(id);
  if (!await present()) return;
  const image = JSON.parse(await docker(['image','inspect',id,'--format','{{json .}}']));
  const tags = image.RepoTags ?? [];
  const digests = image.RepoDigests ?? [];
  const repository = ref => ref.split('@')[0].replace(/^docker\.io\//,'');
  const own = ref => [registry.slice('docker.io/'.length),'ericyexuanzhe/chipmind-toolchain'].includes(repository(ref));
  if (image.Id!==id || !(tags.length || digests.length) || tags.length>1 ||
      tags.some(tag=>!/^(?:docker\.io\/)?(?:chipgo|chipmind)\/orfs-simulation:(?:nangate45-v1|v\d+)$/.test(tag)) ||
      digests.some(ref=>!/@sha256:[a-f0-9]{64}$/.test(ref) || (!own(ref) && !['chipgo/orfs-simulation','chipmind/orfs-simulation'].includes(repository(ref))))) {
    throw Error('Image has unrecognized references');
  }
  if (await docker(['container','ls','--all','--quiet','--filter','ancestor='+id])) {
    throw Error('Image is still used by a container');
  }
  // A digest-only pull plus a simulator alias can count as two repositories.
  // Drop the immutable registry reference first. Never force an ID deletion.
  if (tags.length) {
    for (const ref of digests.filter(own)) await docker(['image','rm','--no-prune',ref]);
  }
  if (await present()) await docker(['image','rm','--no-prune',id]);
  if (await present()) throw Error('Docker retained the image');
}

async function withManagedDocker({userData,version,platform},target,act,run) {
  const env = toolEnvironment();
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_HOST;
  const call = async (file,args,timeout=30000) => {
    const {stdout} = await run(file,args,{env,timeout,windowsHide:true,maxBuffer:512*1024});
    return stdout.trim();
  };
  const guestArgs = ['docker','--host','unix:///var/run/docker.sock'];
  if (platform==='win32') {
    const prefix = ['-d','ChipGO-EDA-'+target.replaceAll('.','-'),'--exec'];
    const wsl = args => call('wsl.exe',[...prefix,...args],90000);
    if (target!==version) await wsl(['systemctl','start','docker.service']);
    return act(args=>wsl([...guestArgs,...args]));
  }
  if (platform==='linux') {
    const socket = linuxSocket(userData,target);
    if (target!==version && !fs.existsSync(socket)) {
      await call('/usr/bin/systemctl',['--user','start',path.basename(socket,'.sock')+'.service']);
    }
    const stat = fs.lstatSync(socket);
    if (!stat.isSocket() || stat.uid!==process.getuid()) throw Error('Invalid managed Docker socket');
    const cli = path.join(runtimeDirectory(userData,version),'tools','bin','docker');
    const docker = args=>call(cli,['--host','unix://'+socket,...args]);
    const security = JSON.parse(await docker(['info','--format','{{json .SecurityOptions}}']));
    if (!Array.isArray(security) || !security.includes('name=rootless')) throw Error('Expected rootless Docker');
    return act(docker);
  }
  const tools = unixRuntimeEnvironment(userData,version,platform);
  const instance = unixRuntimeEnvironment(userData,target,platform).CHIPGO_LIMA_INSTANCE;
  env.LIMA_HOME = tools.CHIPGO_LIMA_HOME;
  const lima = args=>call(tools.CHIPGO_LIMACTL,args,120000);
  const state = JSON.parse(await lima(['list','--json',instance]));
  if (state.name!==instance || !['Running','Stopped'].includes(state.status)) throw Error('Managed Lima VM unavailable');
  const docker = args=>lima(['shell','--tty=false','--workdir=/',instance,'--',...guestArgs,...args]);
  if (state.status==='Stopped') await lima(['start','--tty=false',instance]);
  try {
    await act(docker);
  } finally {
    if (state.status==='Stopped' && !await docker(['ps','--quiet'])) await lima(['stop',instance]);
  }
}

// Cleanup is best effort. A busy or unavailable store stays in the receipt
// for the next launch. Failed setup never commits a new ready receipt.
async function cleanupReplacedImages({userData,version,resources,platform=process.platform,arch=process.arch,log=console.warn},run=exec) {
  const root = runtimeDirectory(userData,version);
  const receipt = readReceipt(root);
  if (!receipt?.pendingImages) return;
  const current = managedRuntime({isPackaged:true,getVersion:()=>version},userData,platform,arch,resources);
  if (!current) return;
  const keep = new Set([receipt.identity.imageId,receipt.identity.simulationImageId]);
  const prior = previousRuntimes(userData,current.workspace,platform,arch);
  let changed = false;
  for (const [target,ids] of Object.entries(receipt.pendingImages)) {
    const old = prior.find(item=>item.version===target);
    if (target!==version && !old) continue;
    const allowed = old && new Set(installedImageIds(old));
    if (!Array.isArray(ids) || !ids.length || ids.some(id=>!/^sha256:[a-f0-9]{64}$/.test(id) ||
        keep.has(id) || (allowed && !allowed.has(id)))) continue;
    try {
      await withManagedDocker({userData,version,platform},target,async docker=>{
        for (const id of ids) await removeReplacedImage(docker,id);
      },run);
      if (old) {
        // Keep the engine and its evidence for history, but require setup on rollback.
        const previousRoot = runtimeDirectory(userData,target);
        const saved = readReceipt(previousRoot);
        if (saved?.identity?.sha256!==old.identity.sha256) throw Error('Previous installation changed');
        writeReceipt(previousRoot,{...saved,retiredImages:[...(saved.retiredImages??[]),...ids]});
      }
      delete receipt.pendingImages[target];
      changed = true;
      log('Retired superseded EDA images for '+target);
    } catch (error) {
      log('Deferred EDA image cleanup for '+target+': '+error.message);
    }
  }
  if (!Object.keys(receipt.pendingImages).length) delete receipt.pendingImages;
  if (changed && readReceipt(root)?.identity?.sha256===receipt.identity.sha256) writeReceipt(root,receipt);
}

module.exports = {cleanupReplacedImages,removeReplacedImage};
