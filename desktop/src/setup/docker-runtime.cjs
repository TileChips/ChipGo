'use strict';
const {EDA_RUNTIME_RELATIVE} = require('../../../engine/runner/runtime-paths.cjs');

const {engineDirectory} = require('../../../engine/runner/engine-directory.cjs');

const fs = require('node:fs');
const path = require('node:path');
const {promisify} = require('node:util');
const run = promisify(require('node:child_process').execFile);
const {ensureDocker} = require('./docker-desktop.cjs');
const {createHash} = require('node:crypto');
const {buildImage} = require('./build-image.cjs');
const {bundledPython} = require('../runtime/python.cjs');
const {stageEngine,prepareEngineWorkspace,markRuntimeReady,runtimeDirectory,rootlessRuntime,readReceipt} = require('./managed-runtime.cjs');
const {stageToolchain} = require('./stage-toolchain.cjs');
const {readStableSetupPublicKey,verifySetupToolchain} = require('./toolchain-manifest.cjs');
const {toolchainManifestVersion} = require('../runtime/release-series.json');

async function prepareLinux({resources,userData,version:appVersion,sourceWorkspace,onProgress,onStage}) {
  const cacheDir=path.join(runtimeDirectory(userData,appVersion),'downloads');
  const manifestPath=sourceWorkspace ? path.join(sourceWorkspace,'toolchain/manifests') : path.join(resources,'eda-setup');
  const manifest=JSON.parse(fs.readFileSync(path.join(manifestPath,'toolchain-linux-x64.json'),'utf8'));
  const options={appVersion:toolchainManifestVersion,target:'linux-x64',publicKey:readStableSetupPublicKey()};
  const payload=verifySetupToolchain(manifest,options);
  const stage=componentNames=>stageToolchain(manifest,{...options,mode:'online',cacheDir,componentNames,fromRegistry:true,onProgress});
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

const {validRuntimeReceipt} = require('../../../engine/runner/image-identity.cjs');
const {runtimeManifest, prepareImage, hubImage, imageSource} = require('./eda-image.cjs');
const {environmentCommand} = require('../../../engine/runner/environment-command.cjs');

async function dockerEnvironment({cli,endpoint},workspace) {
  // Pin only this app's subprocesses. Never change the user's current context.
  const env={CHIPGO_DOCKER_CLI:cli,
    // Finder and a newly installed Windows CLI may lack credential helpers on PATH.
    PATH:[path.dirname(cli),process.env.PATH].filter(Boolean).join(path.delimiter),
    DOCKER_HOST:endpoint,DOCKER_CONTEXT:'',EDA_WORKSPACE:workspace};
  const execute=(exe,args,timeout=2700000)=>run(exe,args,{timeout,windowsHide:true,maxBuffer:16*1024*1024,
    env:{...process.env,...env}});
  const docker=args=>execute(cli,args);
  if(process.platform==='linux') {
    const info=JSON.parse((await docker(['info','--format','{{json .SecurityOptions}}'])).stdout);
    if (!info.includes('name=rootless')) {
      env.CHIPGO_DOCKER_USER=process.getuid()+':'+process.getgid();
    }
  }
  return {env,execute,docker};
}

async function existingDocker(sourceWorkspace) {
  const daemon=await ensureDocker({inspectOnly:true});
  if (!daemon) throw Error('Start a local Docker engine');
  const {env,docker}=await dockerEnvironment(daemon,sourceWorkspace);
  const manifest=runtimeManifest({sourceWorkspace});
  await prepareImage(docker,manifest,env,{architecture:daemon.architecture});
  return env;
}

async function setupDocker({resources,userData,version,engine:reference,prepareEngine,completeEngine,sourceWorkspace,onStage=()=>{},onProgress=()=>{},chooseImage,askAgain=false}) {
  onStage('docker-check');
  const {cli,endpoint,architecture}=await ensureDocker({onStage,linuxFallback:()=>prepareLinux({resources,userData,version,sourceWorkspace,onProgress,onStage})});
  let workspace = sourceWorkspace;
  if (!sourceWorkspace) {
    if (prepareEngine) {
      ({engine:reference, workspace} = await prepareEngine());
    } else {
      stageEngine(resources,userData,reference);
      workspace=prepareEngineWorkspace(userData,reference);
    }
  }
  const engine=engineDirectory(workspace);
  fs.mkdirSync(path.join(workspace, EDA_RUNTIME_RELATIVE),{recursive:true});
  const lock=JSON.parse(fs.readFileSync(path.join(engine,'orfs-lock.json'),'utf8'));
  const {env,execute,docker}=await dockerEnvironment({cli,endpoint},workspace);
  const manifestImage=runtimeManifest({userData,resources,sourceWorkspace});
  const receipt=readReceipt(path.join(userData,'eda-environment'));
  const previous=validRuntimeReceipt(receipt) && receipt.endpoint===endpoint;
  onStage('images');
  const repository=process.env.CHIPGO_EDA_REPOSITORY;
  const request=!sourceWorkspace && manifestImage===undefined && !process.env.CHIPGO_EDA_IMAGE_SOURCE
    ? require('../profile.cjs').takeImageRequest(userData) : null;
  const next=askAgain ? null : request;
  const source=await imageSource({manifest:manifestImage,lock,repository,
    preferred:process.env.CHIPGO_EDA_IMAGE_SOURCE || next,previous:previous ? receipt.runtime : null,choose:chooseImage,askAgain});
  if (source==='cancel') return null;
  const recipe = source==='build' ? fs.readFileSync(sourceWorkspace
    ? path.join(sourceWorkspace,'toolchain/Dockerfile') : path.join(resources,'eda-setup/Dockerfile')) : null;
  const image=await prepareImage(docker,manifestImage,env,{
    lock:source==='pull' ? hubImage(lock,repository) : lock,
    architecture, onStage,
    pull:source==='pull' ? (next==='pull' ? 'always' : 'missing') : 'never',
    download:(ref,platform)=>require('./image-progress.cjs').pullImage(endpoint,ref,platform,onProgress,docker),
    interpreter:sourceWorkspace ? undefined : () => bundledPython(resources),
    recipe: recipe && {
      sha256:createHash('sha256').update(recipe).digest('hex'),
      cached:previous && !next ? receipt.runtime : null,
      build:()=>buildImage(recipe,{cli,env:{...process.env,...env},platform:lock.architecture,onProgress}),
    },
  });
  if (source!=='manifest') image.source=source;
  if (!sourceWorkspace) {
    env.PATH=path.dirname(image.python)+path.delimiter+env.PATH;
    env.PYTHONDONTWRITEBYTECODE='1';
  }
  const changed=receipt?.runtime?.id!==image.id || receipt.runtime.platform!==image.platform ||
      receipt.runtime.python!==image.python || receipt.runtime.source!==image.source || receipt.runtime.recipe!==image.recipe;
  const runtime={workspace,env};
  if (!sourceWorkspace && previous && !next && !changed && receipt.schema===3 && receipt.engineVersion===reference.version &&
      receipt.identity?.sha256===reference.sha256 && receipt.platform===process.platform && receipt.arch===process.arch) return runtime;
  onStage('verify');
  const script=path.join(engine,'doctor.py');
  const cmd=environmentCommand(['python3',script,'--managed-setup'],
    undefined,process.platform,env);
  const {stdout}=await execute(cmd.executable,cmd.args,300000);
  const report=JSON.parse(stdout);
  if (!report.passed) throw Error(report.error || 'ChipGO Docker self-check failed');
  if (!sourceWorkspace) {
    const receiptData = {version,engine:reference,report,endpoint,runtime:image};
    if (completeEngine) await completeEngine(receiptData);
    else markRuntimeReady({userData,...receiptData});
  }
  return runtime;
}

// A retry never creates a second window, session or component trial.
async function prepareDesktop(options, retry, setup = setupDocker) {
  for (;;) {
    try {
      return await setup(options);
    } catch (error) {
      if (!retry || !await retry(error)) throw error;
      options={...options,askAgain:true};
    }
  }
}
module.exports={setupDocker,existingDocker,prepareDesktop};
