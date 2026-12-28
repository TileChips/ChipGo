const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {saveSettings, loadPrefs, takeImageRequest} = require('../src/profile.cjs');
const {runtimeStatus, readOptions, resourceEnv, validate} = require('../src/setup/runtime-options.cjs');
const {downloadMeter, progressLabel, progressDetail, engineSocket, pullImage} = require('../src/setup/image-progress.cjs');
const {prepareImage} = require('../src/setup/eda-image.cjs');

const id = 'sha256:' + 'a'.repeat(64);
const platform = 'linux/amd64';
function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-options-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env = path.join(root,'eda-environment');
  fs.mkdirSync(env);
  fs.writeFileSync(path.join(env,'ready.json'), JSON.stringify({runtime:{source:'pull',id,platform}}));
  return root;
}

test('scheduled switch is one-shot and cannot replace a healthy image before verification', t=>{
  const root = profile(t);
  const receipt = path.join(root,'eda-environment','ready.json');
  const original = fs.readFileSync(receipt,'utf8');
  for (const next of ['build','pull']) {
    const prefs = {jobs:3,reserve:2048,next};
    assert.deepEqual(saveSettings(root,loadPrefs(root),{runtimeOptions:prefs}).errors,{});
    assert.equal(takeImageRequest(root),next);
    assert.equal(takeImageRequest(root),null);
    assert.deepEqual(resourceEnv(readOptions(loadPrefs(root))),{EDA_BUILD_JOBS:'3',CHIPGO_EDA_RESERVE_MIB:'2048'});
    assert.equal(fs.readFileSync(receipt,'utf8'),original);
  }
  assert.deepEqual(resourceEnv(validate({})),{});
  for (const input of [null,[],{jobs:-1},{jobs:9},{reserve:1},{jobs:'1'},{next:'untrusted/image'}]) {
    assert.throws(()=>validate(input));
    assert.ok(saveSettings(root, loadPrefs(root),{runtimeOptions:input}).errors.runtimeOptions);
  }
  assert.equal(readOptions(loadPrefs(root)).jobs,3);
});

test('quick status reads the pinned ID and daemon without pulling, building or running tools', async t=>{
  const root = profile(t);
  const env = {CHIPGO_DOCKER_CLI:'/docker', CHIPGO_EDA_IMAGE:id, CHIPGO_EDA_PLATFORM:platform};
  const calls = [];
  const run = async (_,args)=>{
    calls.push(args);
    return {stdout:args[0]==='info'?'linux arm64 10 8589934592':id+' '+platform};
  };
  const status = await runtimeStatus(root,true,env,run);
  assert.ok(status.docker && status.available && status.canSwitch);
  assert.equal(status.memoryGiB,8);
  assert.deepEqual(calls.map(a=>a[0]),['info','image']);
  assert.equal(calls[1][2],id);
  const stopped = await runtimeStatus(root,true,env,async()=>{throw Error('offline');});
  assert.ok(!stopped.docker && !stopped.available);
  const wrong = await runtimeStatus(root,false,env,async()=>({stdout:id+' linux/arm64'}));
  assert.ok(!wrong.available && !wrong.canSwitch);
  assert.equal((await runtimeStatus(root,true,{...env,CHIPGO_EDA_IMAGE_SOURCE:'build'},run)).canSwitch,false);
});

test('parallel pull updates use cumulative layer bytes and ignore cached layers and extraction',()=>{
  const samples=[];
  let time=0;
  const update = downloadMeter(row=>samples.push(row),()=>time);
  const emit=(id,current,status='Downloading')=>update({status,id,progressDetail:{current,total:1048576}});
  emit('a',524288);
  emit('a',655360);
  time=1000;
  emit('b',1048576,'Extracting');
  emit('c',1048576,'Already exists');
  emit('d',-1);
  emit('b',393216);
  assert.equal(samples.length,2);
  assert.deepEqual(samples.at(-1),{stage:'image-pull',bytes:1048576,size:2097152,speed:1048576,remaining:1});
  assert.match(progressLabel(samples.at(-1),true),/1.0 MiB\/s.*~1s/);
  assert.match(progressLabel(samples.at(-1),false),/1 秒/);
});

test('image progress waits for unknown layer sizes and flushes completion without counting extraction',()=>{
  const samples=[];
  let now=0;
  const update=downloadMeter(sample=>samples.push(sample),()=>now);
  update({status:'Pulling fs layer',id:'a'});
  update({status:'Waiting',id:'b'});
  update({status:'Downloading',id:'a',progressDetail:{current:2**30,total:2**31}});
  const unknown=progressDetail(samples.at(-1));
  assert.equal(unknown.percent,null);
  assert.equal(unknown.en,'1.00 GiB');
  assert.equal(samples.at(-1).remaining,null);
  now=1000;
  update({status:'Already exists',id:'b'});
  assert.equal(progressDetail(samples.at(-1)).percent,50);
  update({status:'Download complete',id:'a'});
  update({status:'Pull complete',id:'a'});
  assert.equal(samples.length,3);
  assert.deepEqual(progressDetail(samples.at(-1)),{percent:100,en:'2.00 / 2.00 GiB',zh:'2.00 / 2.00 GiB'});
  update({status:'Downloading',id:'c',progressDetail:{current:1024}});
  assert.equal(progressDetail(samples.at(-1)).percent,null);
});

test('Docker streams use only local Unix sockets or Windows named pipes',()=>{
  const endpoint='npipe:////./pipe/dockerDesktopLinuxEngine';
  assert.equal(engineSocket(endpoint,'win32'),path.win32.join('//.','pipe','dockerDesktopLinuxEngine'));
  assert.equal(engineSocket(endpoint,'darwin'),undefined);
  for (const remote of ['npipe:////server/pipe/docker_engine','npipe:////./pipe/../other','tcp://host:1234']) {
    assert.equal(engineSocket(remote,'win32'),undefined);
  }
});

test('private mirrors and unsupported transports retain the authenticated CLI',async()=>{
  const ref='docker.io/other/toolchain@'+id;
  for (const endpoint of ['unix:///test','npipe:////./pipe/docker_engine']) {
    assert.deepEqual(await pullImage(endpoint,ref,platform,assert.fail,args=>args),['pull','--platform='+platform,ref]);
  }
});

test('a verified local build is inspected exactly once and never contacts a registry on restart',async()=>{
  const calls=[];
  const cli=async args=>{calls.push(args);return {stdout:id+' '+platform};};
  const image=await prepareImage(cli,undefined,{},{
    architecture:'arm64', lock:{architecture:platform},interpreter:()=>'/python',
    recipe:{sha256:'1'.repeat(64),cached:{id,recipe:'1'.repeat(64)},build:assert.fail},
  });
  assert.equal(image.id,id);
  assert.deepEqual(calls.map(args=>args.slice(0,3)),[['image','inspect',id]]);
});

test('an empty image store downloads through the local socket and an offline retry never activates an image',async t=>{
  const root=profile(t);
  const endpoint=process.platform==='win32' ? 'npipe:////./pipe/chipgo-download-'+require('node:crypto').randomUUID()
    : 'unix://'+path.join(root,'d.sock');
  const socket=engineSocket(endpoint);
  const lock=require('../../engine/chipgo_engine/orfs-lock.json');
  const config=require('../../engine/chipgo_engine/docker-identities.json')[lock.image_id].config;
  const progress=[], requests=[];
  let online=true, present=false;
  const server=require('node:http').createServer((req,res)=>{
    requests.push([req.method,new URL(req.url,'http://localhost')]);
    if (!online) return res.end('{"error":"offline"}\n');
    res.write('{"id":"1","status":"Downloading","progressDetail":');
    res.write('{"current":500,"total":1000}}\n');
    present=true;
    res.end('{"status":"Pull complete","id":"1"}\n');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  t.after(()=>server.close());
  const options={
    architecture:'arm64',lock,pull:'missing',interpreter:()=>'/python',
    download:(ref,target)=>pullImage(endpoint,ref,target,p=>progress.push(p),assert.fail),
  };
  const cli=async args=>{
    assert.equal(args[0],'image');
    if (!present) throw Error('empty');
    return {stdout:config+' '+platform};
  };
  const result=await prepareImage(cli,undefined,{},options);
  assert.equal(progress[0].bytes,500);
  assert.equal(progress.at(-1).bytes,1000);
  assert.equal(result.id,config);
  assert.equal(requests[0][0],'POST');
  assert.equal(requests[0][1].pathname,'/images/create');
  assert.equal(requests[0][1].searchParams.get('tag'),lock.image_id);
  assert.equal(requests[0][1].searchParams.get('platform'),platform);
  online=false;
  assert.deepEqual(await prepareImage(cli,undefined,{},options),result);
  assert.equal(requests.length,1);
  present=false;
  const env={};
  await assert.rejects(prepareImage(cli,undefined,env,options),/offline/);
  assert.deepEqual(env,{});
});
