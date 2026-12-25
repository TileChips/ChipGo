const test = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const {gzipSync} = require('node:zlib');
const {payloadBytes,pullImages,registry} = require('../dsh-shell/setup/registry.cjs');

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

test('a pulled image with another identity is rejected before assigning the simulator alias',async () => {
  const id='sha256:'+'a'.repeat(64);
  const lock={image_id:id,simulation_image_id:'sha256:'+'b'.repeat(64),simulation_image:'chipmind/sim:v1'};
  const calls=[];
  await assert.rejects(pullImages(async args=>{
    calls.push(args);
    return {stdout:'sha256:other linux/amd64'};
  },lock),/differs from its lock/);
  assert.deepEqual(calls[0],['pull',registry+'@'+id]);
  assert.equal(calls.some(args=>args[0]==='tag'),false);
});

test('registry manifest digests and local image IDs can differ on another architecture',async()=>{
  const {pullImages}=require('../dsh-shell/setup/registry.cjs');
  const digest=n=>'sha256:'+String(n).repeat(64);
  const lock={image_id:digest(1),simulation_image_id:digest(2),simulation_image:'custom/sim:1',
    architecture:'linux/arm64',distribution:{repository:'internal.example:5443/chip/flow',imageDigest:digest(3),simulationDigest:digest(4)}};
  const calls=[];
  await pullImages(async args=>{
    calls.push(args);
    return {stdout:(args[2]?.endsWith(digest(3))?digest(1):digest(2))+' linux/arm64'};
  },lock);
  assert.deepEqual(calls[0],['pull',lock.distribution.repository+'@'+digest(3)]);
  assert.deepEqual(calls.at(-1),['tag',lock.distribution.repository+'@'+digest(4),'custom/sim:1']);
});

test('toolchain rejects unsafe paths and keeps original evidence names for changed report keys',async()=>{
  const {validate}=require('../harness/toolchain.cjs');
  const base=require('../eda/orfs-lock.json');
  for (const patch of [{root:'/tmp/../other'},{tools:{openroad:'/opt/bin/$(bad)'}},{targets:{route:'--eval'}},
    {reports:{route:'../route.json'}},{scripts:{'scripts/route.tcl':'../other'}},{metricKeys:{a:'x',b:'x'}},
    {image_id:'unstable'}, {lvsBundleSha256:'../untrusted'}, {arch:'typo'}])
    assert.throws(()=>validate({...base,...patch}),/Invalid ORFS/);
  const {orfsReports}=await import('../dsh-shell/eda/orfs-reports.mjs');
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
  const {resolveTaskFlow,retargetOrfs,resolveFlow}=await import('../harness/flow-profiles.mjs');
  const local=resolveTaskFlow('orfs',{mode:'local'});
  assert.equal(local.toolchain.id,'bundled');
  assert.deepEqual(local.toolchain.lock,require('../eda/orfs-lock.json'));
  assert.notEqual(local.digest,resolveFlow('orfs',null,{mode:'local'}).digest);
  const remote=retargetOrfs(local,{mode:'ssh',host:'lab',root:'/tmp/chipgo'});
  assert.notEqual(remote.digest,local.digest);
  assert.deepEqual(remote.toolchain,local.toolchain);
  assert.deepEqual(retargetOrfs(remote,{mode:'local'}),local);
});
