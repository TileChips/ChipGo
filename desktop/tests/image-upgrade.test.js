const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createServer} = require('node:net');
const {stageEngine,markRuntimeReady,managedRuntime,readReceipt,runtimeDirectory,linuxSocket,unixRuntimeEnvironment} =
  require('../dsh-shell/setup/managed-runtime.cjs');
const {cleanupReplacedImages,removeReplacedImage} = require('../dsh-shell/setup/image-upgrade.cjs');
const {registry,pullImages} = require('../dsh-shell/setup/registry.cjs');
const lock = require('../eda/orfs-lock.json');
const legacy = 'sha256:3d37842e9b5137ebcdc54f0d8a91d438fd40014b13977bb57912c9a372421777';
const previous = {...lock,simulation_image_id:legacy,simulation_image:'chipmind/orfs-simulation:nangate45-v1'};
const oldVersion = '0.0.1';

function setup(t,platform) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-up-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const userData = path.join(base,'data');
  const resources = path.join(base,'resources');
  const engine = path.join(resources,'eda-engine','desktop','eda');
  for (const file of require('../harness/engine-inventory.json')) {
    fs.mkdirSync(path.dirname(path.join(engine,file)),{recursive:true});
    fs.writeFileSync(path.join(engine,file),file);
  }
  const arch = platform==='darwin'?'arm64':'x64';
  const settings = {userData,resources,platform,arch,log:()=>{}};
  const replace = data=>fs.writeFileSync(path.join(engine,'orfs-lock.json'),JSON.stringify(data));
  const stage = version=>stageEngine(resources,userData,version);
  const ready = (version,data)=>markRuntimeReady({...settings,version,report:{passed:true,native_lvs:'KLayout',
    image_id:data.image_id,simulation_image_id:data.simulation_image_id}});
  const check = version=>managedRuntime({isPackaged:true,getVersion:()=>version},userData,platform,arch,resources);
  const clean = (version,run)=>cleanupReplacedImages({...settings,version},run);
  const receipt = version=>readReceipt(runtimeDirectory(userData,version));
  replace(previous);
  const old = stage(oldVersion);
  ready(oldVersion,previous);
  replace(lock);
  return {settings,old,stage,ready,check,clean,receipt,replace};
}

function store() {
  const image = {Id:legacy,RepoTags:[previous.simulation_image],RepoDigests:[registry+'@'+legacy]};
  const calls = [];
  const state = {busy:false,calls,image,present:true};
  state.docker = async args=>{
    calls.push(args);
    if (args[0]==='info') return '["name=rootless"]';
    if (args[0]==='container') return state.busy?'existing-job':'';
    if (args[0]==='ps') return '';
    if (args[1]==='ls') return [lock.image_id,lock.simulation_image_id,...(state.present?[legacy]:[])].join('\n');
    if (args[1]==='inspect') return JSON.stringify(image);
    if (args[1]==='rm' && args[2]==='--no-prune') {
      if (args[3]===legacy) state.present=false;
      else if (args[3]!==registry+'@'+legacy) throw Error('Unexpected deletion');
      return '';
    }
    throw Error('Unexpected Docker command: '+args.join(' '));
  };
  return state;
}

test('replacement at the same version cannot reuse the previous lock or retire images on failed setup',async t=>{
  const f = setup(t,'win32');
  assert.equal(f.check(oldVersion),null);
  const history = path.join(f.old,'desktop','eda','.runtime','history');
  fs.mkdirSync(path.dirname(history),{recursive:true});
  fs.writeFileSync(history,'preserve');
  f.stage(oldVersion);
  await assert.rejects(pullImages(async()=>{throw Error('network unavailable');},lock),/network/);
  assert.throws(()=>f.ready(oldVersion,previous),/probe/);
  let calls=0;
  await f.clean(oldVersion,async()=>{calls++;});
  assert.equal(calls,0);
  assert.equal(f.receipt(oldVersion).identity.simulationImageId,legacy);
  f.ready(oldVersion,lock);
  assert.ok(f.check(oldVersion));
  assert.deepEqual(f.receipt(oldVersion).pendingImages,{[oldVersion]:[legacy]});
  const s=store();
  const run=async (file,args)=>({stdout:await s.docker(args.slice(args.indexOf('--host')+2))});
  s.busy=true;
  await f.clean(oldVersion,run);
  assert.equal(s.calls.some(a=>a.includes('rm')),false);
  assert.ok(f.receipt(oldVersion).pendingImages);
  s.busy=false;
  await f.clean(oldVersion,run);
  assert.equal(s.present,false);
  assert.equal(f.receipt(oldVersion).pendingImages,undefined);
  await f.clean(oldVersion,async()=>{calls++;});
  assert.equal(calls,0);
  assert.equal(fs.readFileSync(history,'utf8'),'preserve');
});

for (const platform of ['win32','darwin','linux']) {
  test('upgrading on '+platform+' retires only the replaced simulator in the previous managed store',
    {skip:platform==='linux' && process.platform==='win32'},async t=>{
      const f=setup(t,platform);
      const {userData}=f.settings;
      const version='0.0.2';
      f.stage(version);
      f.ready(version,lock);
      assert.deepEqual(f.receipt(version).pendingImages,{[oldVersion]:[legacy]});
      if (platform==='linux') {
        const saved=process.env.XDG_RUNTIME_DIR;
        process.env.XDG_RUNTIME_DIR='/tmp';
        t.after(()=>{if(saved===undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR=saved;});
        const server=createServer();
        await new Promise((resolve,reject)=>server.once('error',reject).listen(linuxSocket(userData,oldVersion),resolve));
        t.after(()=>server.close());
      }
      const s=store(),commands=[];
      const oldLima=platform==='darwin'?unixRuntimeEnvironment(userData,oldVersion,platform):null;
      await f.clean(version,async (file,args,options)=>{
        commands.push({file,args,env:options.env});
        if (args[0]==='list') return {stdout:JSON.stringify({name:oldLima.CHIPGO_LIMA_INSTANCE,status:'Stopped'})};
        if (!args.includes('--host')) return {stdout:''};
        return {stdout:await s.docker(args.slice(args.indexOf('--host')+2))};
      });
      assert.equal(s.present,false);
      assert.equal(f.receipt(version).pendingImages,undefined);
      assert.deepEqual(f.receipt(oldVersion).retiredImages,[legacy]);
      assert.ok(fs.existsSync(f.old));
      f.ready(version,lock);
      assert.equal(f.receipt(version).pendingImages,undefined);
      for (const {file,args,env} of commands) {
        assert.equal(env.DOCKER_HOST,undefined);
        assert.equal(env.DOCKER_CONTEXT,undefined);
        if (platform==='win32') {
          assert.equal(file,'wsl.exe');
          assert.deepEqual(args.slice(0,3),['-d','ChipGO-EDA-0-0-1','--exec']);
        } else if (platform==='darwin') {
          assert.equal(env.LIMA_HOME,oldLima.CHIPGO_LIMA_HOME);
          assert.ok(args.includes(oldLima.CHIPGO_LIMA_INSTANCE));
        } else assert.deepEqual(args.slice(0,2),['--host','unix://'+linuxSocket(userData,oldVersion)]);
      }
      if (platform==='darwin') assert.equal(commands.at(-1).args[0],'stop');
      f.replace(previous);
      assert.equal(f.check(oldVersion),null);
    });
}

test('unexpected tags, other repositories and mismatched IDs block removal',async()=>{
  for (const patch of [{RepoTags:['user/backup:keep']},{RepoTags:['chipmind/orfs-simulation:backup']},
    {RepoDigests:['another/project@'+legacy]},
    {Id:lock.simulation_image_id},{RepoTags:[],RepoDigests:[]}]) {
    const s=store();
    Object.assign(s.image,patch);
    await assert.rejects(removeReplacedImage(s.docker,legacy),/unrecognized/);
    assert.equal(s.calls.some(args=>args.includes('rm')),false);
  }
});

test('cleanup waits for the managed store, and never contacts an unverified old runtime',async t=>{
  const f=setup(t,'win32');
  const version='0.0.2';
  f.stage(version);
  f.ready(version,lock);
  let calls=0;
  const unavailable=async ()=>{calls++; throw Error('service unavailable');};
  await f.clean(version,unavailable);
  assert.equal(calls,1);
  assert.ok(f.check(version));
  assert.deepEqual(f.receipt(version).pendingImages,{[oldVersion]:[legacy]});
  fs.writeFileSync(path.join(f.old,'desktop','eda','orfs-lock.json'),'{}');
  await f.clean(version,unavailable);
  assert.equal(calls,1);
});

test('a new desktop version with unchanged image IDs does not enter the old store',async t=>{
  const f=setup(t,'win32');
  f.replace(previous);
  f.stage('0.0.2');
  f.ready('0.0.2',previous);
  assert.equal(f.receipt('0.0.2').pendingImages,undefined);
});
