'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {promisify} = require('node:util');
const run = promisify(require('node:child_process').execFile);
const {ensureDocker} = require('./docker-desktop.cjs');
const {dockerCommand,containerPath} = require('../docker-command.cjs');
const {stageEngine,markRuntimeReady,runtimeDirectory,unixRuntimeEnvironment,readReceipt} = require('./managed-runtime.cjs');
const {stageToolchain} = require('./stage-toolchain.cjs');
const {readStableSetupPublicKey,verifySetupToolchain} = require('./toolchain-manifest.cjs');
const {toolchainManifestVersion} = require('../../harness/release-series.json');
const manuals = require('../manual-library.cjs');
const {runtimeImages,registry} = require('./registry.cjs');
const controller = require('./controller.json');

async function prepareLinux({root,userData,version,stage,payload,onStage}) {
  const {extractTools,installUbuntuDependencies,startUbuntuEngine} = require('./unix-first-launch.cjs');
  const artifacts=await stage(['ubuntu-runtime.tar','ubuntu-system-debs.tar']);
  const component=name=>({...payload.components.find(x=>x.name===name),file:artifacts.find(x=>x.name===name).path});
  const runtime=component('ubuntu-runtime.tar');
  const tools=await extractTools({root,archive:runtime.file,sha256:runtime.sha256,programs:['bin/docker','bin/dockerd-rootless.sh']},run);
  onStage('ubuntu-dependencies');
  await installUbuntuDependencies(component('ubuntu-system-debs.tar'),'online',run);
  const env=unixRuntimeEnvironment(userData,version,'linux');
  const {socket,docker}=await startUbuntuEngine({root,tools,userData,version,env},run);
  return {cli:docker,endpoint:'unix://'+socket};
}

async function requireImage(cli,ref,id) {
  const inspect=async name=>(await cli(['image','inspect',name,'--format','{{.Id}} {{.Os}}/{{.Architecture}}'])).stdout.trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw Error('Invalid pinned Docker image');
  const expected=id+' linux/amd64';
  if(await inspect(id).catch(()=>null)===expected) return false;
  await cli(['pull','--platform=linux/amd64',ref]);
  if(await inspect(ref)!==expected || await inspect(id)!==expected)
    throw Error('Docker image identity mismatch. Select a local Docker engine with the containerd image store: '+ref);
  return true;
}

async function setupDocker({resources,userData,version,sourceWorkspace,onStage=()=>{},onProgress=()=>{}}) {
  const root=runtimeDirectory(userData,version);
  const cacheDir=path.join(root,'downloads');
  const manifestPath=sourceWorkspace ? path.join(sourceWorkspace,'toolchain/manifests') : path.join(resources,'eda-setup');
  const manifest=JSON.parse(fs.readFileSync(path.join(manifestPath,'toolchain-linux-x64.json'),'utf8'));
  const options={appVersion:toolchainManifestVersion,target:'linux-x64',publicKey:readStableSetupPublicKey()};
  const payload=verifySetupToolchain(manifest,{...options,requireManuals:true});
  const stage=componentNames=>stageToolchain(manifest,{...options,mode:'online',cacheDir,componentNames,fromRegistry:true,onProgress});
  onStage('docker-check');
  const {cli,endpoint}=await ensureDocker({onStage,linuxFallback:()=>prepareLinux({root,userData,version,stage,payload,onStage})});
  const workspace=sourceWorkspace || stageEngine(resources,userData,version);
  const engine=path.join(workspace,'desktop','eda');
  fs.mkdirSync(path.join(engine,'.runtime'),{recursive:true});
  const lock=JSON.parse(fs.readFileSync(path.join(engine,'orfs-lock.json'),'utf8'));
  // Pin only this app's subprocesses. Never change the user's current context.
  const env={CHIPGO_DOCKER_CLI:cli,CHIPGO_DOCKER_CONTROLLER:controller.id,
    // Finder and a newly installed Windows CLI may lack credential helpers on PATH.
    PATH:[path.dirname(cli),process.env.PATH].filter(Boolean).join(path.delimiter),
    DOCKER_HOST:endpoint,DOCKER_CONTEXT:'',EDA_WORKSPACE:workspace};
  const execute=(exe,args,timeout=2700000)=>run(exe,args,{timeout,windowsHide:true,maxBuffer:16*1024*1024,
    env:{...process.env,...env}});
  const docker=args=>execute(cli,args);
  if(process.platform==='linux') {
    const socket=endpoint.slice('unix://'.length);
    const info=JSON.parse((await docker(['info','--format','{{json .SecurityOptions}}'])).stdout);
    if (!info.includes('name=rootless')) {
      env.CHIPGO_DOCKER_USER=process.getuid()+':'+process.getgid();
      env.CHIPGO_DOCKER_GID=String(fs.statSync(socket).gid);
    }
    env.CHIPGO_DOCKER_SOCKET=socket;
  }
  const receipt=readReceipt(root);
  const previous=receipt?.controller===controller.id && receipt?.endpoint===endpoint;
  if ((!sourceWorkspace && !previous) || !fs.existsSync(manuals.installedBundle(userData,version))) {
    onStage('online-files');
    const [catalog]=await stage([manuals.asset]);
    await manuals.installBundle(catalog.path,userData,version);
  }
  onStage('images');
  let changed=await requireImage(docker,registry+'@'+controller.digest,controller.id);
  for (const {id,ref} of runtimeImages(lock)) {
    if(await requireImage(docker,ref,id)) changed=true;
  }
  const runtime={workspace,env};
  if (!sourceWorkspace && previous && !changed && receipt.identity?.sha256===require('./managed-runtime.cjs').engineIdentity(workspace).sha256) return runtime;
  onStage('verify');
  const script=containerPath(path.join(engine,'doctor.py'));
  const cmd=dockerCommand(['python3',script,'--managed-setup'],process.platform,env);
  const {stdout}=await execute(cmd.executable,cmd.args,300000);
  const report=JSON.parse(stdout);
  if (!report.passed) throw Error(report.error || 'ChipGO Docker self-check failed');
  if (!sourceWorkspace) markRuntimeReady({userData,version,report,controller:controller.id,endpoint});
  return runtime;
}
module.exports={setupDocker,requireImage};
