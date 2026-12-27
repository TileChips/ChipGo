const test = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const {gzipSync} = require('node:zlib');
const {payloadBytes,runtimeImages,registry} = require('../src/setup/registry.cjs');
const {requireImage} = require('../src/setup/docker-runtime.cjs');
const {matchesImage} = require('../../engine/runner/image-identity.cjs');

test('bootstrap unpacks a signed-size payload across tar record boundaries',async () => {
  const data = Buffer.alloc(9600,97);
  const tar = Buffer.alloc(Math.ceil((512+data.length+1024)/10240)*10240);
  tar.write('payload'); tar.write(data.length.toString(8).padStart(11,'0'),124); tar[156]=48;
  data.copy(tar,512);
  const unpack = async () => {
    const chunks=[];
    for await (const chunk of payloadBytes(Readable.from([gzipSync(tar)]),{size:data.length})) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  assert.deepEqual(await unpack(),data);
  tar[tar.length-1]=1;
  await assert.rejects(unpack,/payload trailer/);
});

test('a pulled image with another identity never enters the local Docker image map',async () => {
  const id='sha256:'+'a'.repeat(64);
  const [image]=runtimeImages({image_id:id,simulation_image_id:'sha256:'+'b'.repeat(64)});
  const calls=[];
  const ids={};
  await assert.rejects(requireImage(async args=>{
    calls.push(args);
    return {stdout:'sha256:other linux/amd64'};
  },image.ref,image.id,ids),/identity mismatch/);
  assert.deepEqual(calls.filter(args=>args[0]==='pull'),[['pull','--platform=linux/amd64',registry+'@'+id]]);
  assert.equal(calls.some(args=>args[0]==='tag'),false);
  assert.deepEqual(ids,{});
});

test('custom registry manifest digests remain distinct from local image IDs on another architecture',()=>{
  const digest=n=>'sha256:'+String(n).repeat(64);
  const lock={image_id:digest(1),simulation_image_id:digest(2),
    architecture:'linux/arm64',distribution:{repository:'internal.example:5443/chip/flow',imageDigest:digest(3),simulationDigest:digest(4)}};
  const images=runtimeImages(lock);
  assert.deepEqual(images.map(row=>row.id),[digest(1),digest(2)]);
  assert.deepEqual(images.map(row=>row.ref),[3,4].map(i=>lock.distribution.repository+'@'+digest(i)));
  for(const {id,ref} of images){
    assert.equal(matchesImage(id,id,lock.architecture),true);
    assert.equal(matchesImage(id,ref.split('@')[1],lock.architecture),false);
  }
});

test('toolchain rejects unsafe paths and keeps original evidence names for changed report keys',async()=>{
  const {validate}=require('../../engine/runner/toolchain.cjs');
  const base=require('../../engine/chipgo_engine/orfs-lock.json');
  for (const patch of [{root:'/tmp/../other'},{tools:{openroad:'/opt/bin/$(bad)'}},{targets:{route:'--eval'}},
    {reports:{route:'../route.json'}},{scripts:{'scripts/route.tcl':'../other'}},{metricKeys:{a:'x',b:'x'}},
    {image_id:'unstable'}, {lvsBundleSha256:'../untrusted'}, {arch:'typo'}])
    assert.throws(()=>validate({...base,...patch}),/Invalid ORFS/);
  const {orfsReports}=await import('../../plugins/dsh/agent/src/orfs-reports.mjs');
  const binding=orfsReports({toolchain:{lock:validate({...base,reports:{finish:'timing.json'},
    metricKeys:{finish__timing__setup__ws:'new_wns'}})}});
  assert.equal(binding.file('6_report.json'),'timing.json');
  assert.equal(binding.decode({new_wns:-0.4}).finish__timing__setup__ws,-0.4);
  assert.equal(binding.native('finish__timing__setup__ws'),'new_wns');
  assert.equal(binding.decode({finish__timing__setup__ws:2}).finish__timing__setup__ws,undefined);
});

test('standalone cloud bootstrap and Dockerfile are current with the release profile',async()=>{
  const fs=require('node:fs'),path=require('node:path');
  const {releaseFiles}=await import('../scripts/sync-toolchain.mjs');
  for(const [name,source] of releaseFiles())
    assert.equal(fs.readFileSync(path.resolve(__dirname,'../..',name),'utf8'),source,name);
});

test('task locks include simulator identity and survive target selection without a registry reread',async()=>{
  const {resolveTaskFlow,retargetOrfs,resolveFlow}=await import('../../engine/runner/flow-profiles.mjs');
  const local=resolveTaskFlow('orfs',{mode:'local'});
  assert.equal(local.toolchain.id,'bundled');
  assert.deepEqual(local.toolchain.lock,require('../../engine/chipgo_engine/orfs-lock.json'));
  assert.notEqual(local.digest,resolveFlow('orfs',null,{mode:'local'}).digest);
  const remote=retargetOrfs(local,{mode:'ssh',host:'lab',root:'/tmp/chipgo'});
  assert.notEqual(remote.digest,local.digest);
  assert.deepEqual(remote.toolchain,local.toolchain);
  assert.deepEqual(retargetOrfs(remote,{mode:'local'}),local);
});
