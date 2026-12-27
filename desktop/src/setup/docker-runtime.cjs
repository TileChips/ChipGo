'use strict';
const {EDA_RUNTIME_RELATIVE} = require('../../../engine/runner/runtime-paths.cjs');

const {engineDirectory} = require('../../../engine/runner/engine-directory.cjs');

const fs = require('node:fs');
const path = require('node:path');
const {promisify} = require('node:util');
const run = promisify(require('node:child_process').execFile);
const {ensureDocker} = require('./docker-desktop.cjs');
const {dockerCommand,containerPath} = require('../../../engine/runner/docker-command.cjs');
const {stageEngine,prepareEngineWorkspace,markRuntimeReady,runtimeDirectory,rootlessRuntime,readReceipt} = require('./managed-runtime.cjs');
const {stageToolchain} = require('./stage-toolchain.cjs');
const {readStableSetupPublicKey,verifySetupToolchain} = require('./toolchain-manifest.cjs');
const {toolchainManifestVersion} = require('../runtime/release-series.json');
const manuals = require('../manual-library.cjs');
const {runtimeImages,registry} = require('./registry.cjs');
const controller = require('../../../engine/runner/controller.json');

async function prepareLinux({userData,stage,payload,onStage}) {
  const {extractTools,checkUserService,installUbuntuDependencies,startUbuntuEngine} = require('./unix-first-launch.cjs');
  await checkUserService(run);
  const artifacts=await stage(['ubuntu-runtime.tar','ubuntu-system-debs.tar']);
  const component=name=>({...payload.components.find(x=>x.name===name),file:artifacts.find(x=>x.name===name).path});
  const runtime=component('ubuntu-runtime.tar');
  const {root,version}=rootlessRuntime(userData,runtime);
  let directory = userData;
  for (const part of path.relative(userData, root).split(path.sep)) {
    directory = path.join(directory, part);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory,{mode:0o700});
    if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid managed rootless runtime directory');
  }
  const tools=await extractTools({root,archive:runtime.file,sha256:runtime.sha256,programs:['bin/docker','bin/dockerd-rootless.sh']},run);
  onStage('ubuntu-dependencies');
  await installUbuntuDependencies(component('ubuntu-system-debs.tar'),'online',run);
  const {socket,docker}=await startUbuntuEngine({root,tools,userData,version},run);
  return {cli:docker,endpoint:'unix://'+socket};
}

const {matchesImage} = require('../../../engine/runner/image-identity.cjs');

async function requireImage(cli,ref,id,ids={}) {
  const inspect=async name=>(await cli(['image','inspect',name,'--format','{{.Id}} {{.Os}}/{{.Architecture}}'])).stdout.trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw Error('Invalid pinned Docker image');
  const resolve=async name=>{
    const result=await inspect(name).catch(()=>null);
    if (!result) return false;
    const [actual,platform]=result.split(' ');
    if (platform!=='linux/amd64' || !matchesImage(id,actual)) return false;
    // Runs use the immutable local ID, never a tag or an unchecked alias.
    if (actual!==name && await inspect(actual).catch(()=>null)!==result) return false;
    ids[id]=actual;
    return true;
  };
  if (await resolve(id) || await resolve(ref)) return false;
  await cli(['pull','--platform=linux/amd64',ref]);
  if (!await resolve(ref)) throw Error('Docker image identity mismatch for linux/amd64: '+ref);
  return true;
}

async function setupDocker({resources,userData,version,engine:reference,sourceWorkspace,onStage=()=>{},onProgress=()=>{}}) {
  const root=runtimeDirectory(userData,version);
  const cacheDir=path.join(root,'downloads');
  const manifestPath=sourceWorkspace ? path.join(sourceWorkspace,'toolchain/manifests') : path.join(resources,'eda-setup');
  const manifest=JSON.parse(fs.readFileSync(path.join(manifestPath,'toolchain-linux-x64.json'),'utf8'));
  const options={appVersion:toolchainManifestVersion,target:'linux-x64',publicKey:readStableSetupPublicKey()};
  const payload=verifySetupToolchain(manifest,{...options,requireManuals:true});
  const stage=componentNames=>stageToolchain(manifest,{...options,mode:'online',cacheDir,componentNames,fromRegistry:true,onProgress});
  onStage('docker-check');
  const {cli,endpoint}=await ensureDocker({onStage,linuxFallback:()=>prepareLinux({userData,stage,payload,onStage})});
  if (!sourceWorkspace) stageEngine(resources,userData,reference);
  const workspace=sourceWorkspace || prepareEngineWorkspace(userData,reference);
  const engine=engineDirectory(workspace);
  fs.mkdirSync(path.join(workspace, EDA_RUNTIME_RELATIVE),{recursive:true});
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
  const receipt=readReceipt(path.join(userData,'eda-environment'));
  const previous=receipt?.controller===controller.id && receipt?.endpoint===endpoint;
  if ((!sourceWorkspace && !previous) || !fs.existsSync(manuals.installedBundle(userData,version))) {
    onStage('online-files');
    const [catalog]=await stage([manuals.asset]);
    await manuals.installBundle(catalog.path,userData,version);
  }
  onStage('images');
  const imageIds={};
  let changed=await requireImage(docker,registry+'@'+controller.digest,controller.id,imageIds);
  for (const {id,ref} of runtimeImages(lock)) {
    if(await requireImage(docker,ref,id,imageIds)) changed=true;
  }
  env.CHIPGO_DOCKER_CONTROLLER=imageIds[controller.id];
  env.CHIPGO_DOCKER_IMAGE_IDS=JSON.stringify(imageIds);
  if (Object.entries(imageIds).some(([id,local])=>receipt?.imageIds?.[id]!==local)) changed=true;
  const runtime={workspace,env};
  if (!sourceWorkspace && previous && !changed && receipt.schema===3 && receipt.engineVersion===reference.version &&
      receipt.identity?.sha256===reference.sha256 && receipt.platform===process.platform && receipt.arch===process.arch) return runtime;
  onStage('verify');
  const script=containerPath(path.join(engine,'doctor.py'));
  const cmd=dockerCommand(['python3',script,'--managed-setup'],process.platform,env);
  const {stdout}=await execute(cmd.executable,cmd.args,300000);
  const report=JSON.parse(stdout);
  if (!report.passed) throw Error(report.error || 'ChipGO Docker self-check failed');
  if (!sourceWorkspace) markRuntimeReady({userData,version,engine:reference,report,controller:controller.id,endpoint,imageIds});
  return runtime;
}
module.exports={setupDocker,requireImage};
