const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {backendFor,hostEngine,unifiedLock} = require('../../runner/backends.cjs');
const {environmentCommand} = require('../../runner/environment-command.cjs');
const base = require('../../chipgo_engine/orfs-lock.json');
const id = 'sha256:'+'8'.repeat(64);
const root = path.resolve(__dirname,'../../..');
const engine = path.join(root,'engine/chipgo_engine');
const env = {EDA_WORKSPACE:root,CHIPGO_ENGINE_PYTHON:'python',CHIPGO_EDA_IMAGE:id,
  CHIPGO_DOCKER_CLI:process.execPath,CHIPGO_EDA_PLATFORM:'linux/amd64'};

test('native and SSH retain their own execution environment',()=>{
  assert.equal(backendFor({},env),'docker');
  for (const runtime of ['ssh','native']) assert.equal(backendFor({runtime},env),runtime);
  assert.equal(unifiedLock(base,{}),base);
  const lock=unifiedLock(base,env);
  const {validate}=require('../../runner/toolchain.cjs');
  assert.deepEqual(validate(lock),lock);
  assert.equal(lock.image_id,id);
  assert.equal(lock.build,undefined);
  assert.notEqual(base.image_id,id);
  assert.throws(()=>unifiedLock(base,{...env,CHIPGO_EDA_PLATFORM:'darwin/arm64'}));
});

test('trusted engine scripts receive a pinned lock and nested cost/profile variables without a shell',()=>{
  const file=path.join(engine,'doctor.py');
  const plan=hostEngine(['env','CHIPGO_COST_PHASE=delivery','env','CHIPGO_ORFS_PROFILE=orfs','python3','-X','utf8',file],env);
  const vars=JSON.parse(plan.args.at(-2));
  assert.equal(plan.executable,'python');
  assert.equal(plan.args.at(-1),file);
  assert.equal(vars.CHIPGO_COST_PHASE,'delivery');
  assert.equal(vars.CHIPGO_ORFS_PROFILE,'orfs');
  assert.equal(JSON.parse(Buffer.from(vars.CHIPGO_TOOLCHAIN_B64,'base64')).image_id,id);
  assert.equal(hostEngine(['python3',file],env,{registered:true}),null);
  assert.equal(hostEngine(['python3','-c','program'],env),null);
  assert.throws(()=>hostEngine(['python3',path.join(root,'doctor.py')],env));
  assert.throws(()=>hostEngine(['python3',path.join(engine,'cooperative_runner.py'),'cancel','python3',path.join(root,'verify.py')],env));
});

test('single-image workers never receive a Docker socket, including helper commands',()=>{
  for (const platform of ['win32','darwin','linux']) {
    const dir=platform==='win32'?path.win32.join('C:',path.win32.sep,'ChipGO 工作区'):'/tmp/ChipGO project';
    const config={...env,EDA_WORKSPACE:dir,CHIPGO_DOCKER_CLI:dir+'/docker',CHIPGO_EDA_PLATFORM:'linux/arm64'};
    for(const isolated of [true,false]) {
      const cmd=environmentCommand(['python3','-c','pass'],'Ubuntu',platform,config,{isolated});
      assert.equal(cmd.executable,config.CHIPGO_DOCKER_CLI);
      for (const flag of ['--network=none','--pull=never','--platform=linux/arm64','--read-only',id]) assert.ok(cmd.args.includes(flag));
      assert.doesNotMatch(cmd.args.join(' '),/docker\.sock/);
      if(isolated) assert.ok(!cmd.args.includes('-v'));
    }
  }
});

test('local default is frozen per flow and cannot drift across an engine restart',async t=>{
  const {resolveTaskFlow,retargetOrfs}=await import('../../runner/flow-profiles.mjs');
  const {pinDocker,supervisorEnv}=await import('../../runner/run-engine.mjs');
  const saved = {...process.env};
  t.after(()=>{process.env=saved;});
  Object.assign(process.env,env);
  const local=resolveTaskFlow('orfs',{mode:'local'});
  assert.equal(local.toolchain.lock.image_id,id);
  assert.equal(retargetOrfs(local,{mode:'ssh',host:'lab',root:'/work'}).version,base.image_id);
  const config={begin:{flowProfile:local},components:{imageId:id},engineSnapshot:engine};
  config.docker=pinDocker(config,env);
  assert.equal(supervisorEnv(config,env).CHIPGO_EDA_IMAGE,id);
  assert.throws(()=>supervisorEnv(config,{...env,CHIPGO_EDA_PLATFORM:'linux/arm64'}),/ENGINE_UNAVAILABLE/);
  assert.throws(()=>supervisorEnv(config,{...env,CHIPGO_EDA_IMAGE:base.image_id}),/ENGINE_UNAVAILABLE/);
});
