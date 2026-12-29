const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {selectImage,prepareImage,runtimeManifest,imageSource,hubImage} = require('../src/setup/eda-image.cjs');
const pins = require('../../engine/chipgo_engine/docker-identities.json');

const amd = {id:'sha256:'+'1'.repeat(64),platform:'linux/amd64'};
const arm = {id:'sha256:'+'2'.repeat(64),platform:'linux/arm64'};
const manifest = {schema:1,images:[amd,arm]};

test('choose by Linux daemon architecture and never pick an unrelated local tag',()=>{
  for (const arch of ['arm64','aarch64']) assert.equal(selectImage(manifest,arch),arm);
  for (const arch of ['amd64','x86_64']) assert.equal(selectImage(manifest,arch),amd);
  assert.equal(selectImage({schema:1,images:[amd]},'arm64'),amd);
  assert.throws(()=>selectImage(manifest,'s390x'));
  assert.throws(()=>selectImage({schema:1,images:[{...arm,extra:'typo'}]},'aarch64'));
});

test('only the operator selects the runtime descriptor',()=>{
  const options={sourceWorkspace:path.resolve(__dirname,'fixture'),userData:__dirname};
  assert.equal(runtimeManifest(options,{}),undefined);
  assert.throws(()=>runtimeManifest(options,{CHIPGO_RUNTIME_MANIFEST:'relative.json'}),/absolute/);
});

test('explicit image is exact, offline and bound only after verification',async()=>{
  for(const line of [arm.id+' linux/arm64',amd.id+' linux/arm64',arm.id+' linux/amd64','']) {
    const env={}, seen=[];
    const result=prepareImage(async args=>{
      seen.push(args[0]);
      return {stdout:args[0]==='info'?'aarch64':line};
    },manifest,env,{interpreter:()=>'/bin/python',pull:'missing'});
    if (line===arm.id+' linux/arm64') {
      assert.deepEqual(await result,{...arm,python:'/bin/python'});
      assert.equal(env.CHIPGO_EDA_IMAGE,arm.id);
    } else {
      await assert.rejects(result,/unavailable/);
      assert.deepEqual(env,{});
    }
    assert.deepEqual(seen,['info','image']);
  }
});

test('resolve one pinned image offline or pull it once and verify its local identity',async()=>{
  const lock=require('../../engine/chipgo_engine/orfs-lock.json');
  const {config}=pins[lock.image_id];
  for (const actual of [config,lock.image_id,amd.id]) {
    const pulls=[], stages=[];
    const cli=async args=>{
      if(args[0]==='info') return {stdout:'aarch64'};
      if(args[0]==='pull') return pulls.push(args);
      if(!pulls.length || ![actual,lock.image].includes(args[2])) throw Error('missing');
      return {stdout:actual+' linux/amd64'};
    };
    const env={};
    const setup=()=>prepareImage(cli,undefined,env,{onStage:value=>stages.push(value),pull:'missing',interpreter:()=>'/bin/python'});
    if(actual===amd.id) {
      await assert.rejects(setup(),/identity mismatch/);
      assert.deepEqual(env,{});
    } else {
      for(let i=0;i<2;i++)assert.equal((await setup()).id,actual);
    }
    assert.deepEqual(stages,['image-pull','image-check']);
    assert.deepEqual(pulls,[['pull','--platform=linux/amd64',lock.image]]);
  }
});

test('first launch reuses only the same recipe and a verified local image', async()=>{
  const stages=[];
  let builds=0, available=false;
  const recipe={sha256:'a'.repeat(64),build:async()=>{builds++;available=true;return amd.id;}};
  const options={recipe,lock:{architecture:amd.platform},interpreter:()=>'/app/python',onStage:s=>stages.push(s)};
  const cli=async args=>{
    if(args[0]==='info')return {stdout:'arm64'};
    assert.equal(args[0],'image');
    if(!available)throw Error('no image');
    return {stdout:amd.id+' '+amd.platform};
  };
  const prepare=()=>prepareImage(cli,undefined,{},options);
  recipe.cached=await prepare();
  assert.deepEqual(stages,['image-build','image-check']);
  assert.deepEqual(await prepare(),recipe.cached);
  assert.equal(builds,1);
  available=false;
  await prepare();
  assert.equal(builds,2);
  recipe.sha256='b'.repeat(64);
  await prepare();
  assert.equal(builds,3);
  await assert.rejects(prepareImage(cli,{schema:0},{},options),/Invalid/);
  assert.equal(builds,3);
});

test('only explicit retry repeats setup and cancellation propagates the original error',async()=>{
  const {prepareDesktop}=require('../src/setup/docker-runtime.cjs');
  const failure=Error('Docker unavailable');
  let calls=0;
  const setup=async()=>{if(++calls%2)throw failure;return 'ready';};
  assert.equal(await prepareDesktop({},e=>e===failure,setup),'ready');
  assert.equal(calls,2);
  for(const retry of [null,()=>false]){
    calls=0;
    await assert.rejects(prepareDesktop({},retry,setup),e=>e===failure);
    assert.equal(calls,1);
  }
});

test('packaging extracts the verified Python archive from a cache path with spaces', async t => {
  const fs = require('node:fs');
  const {execFileSync} = require('node:child_process');
  const {createHash} = require('node:crypto');
  const {stagePython} = await import('../scripts/stage-python.mjs');
  const {lock, bundledPython} = require('../src/runtime/python.cjs');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo python cache '));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const cache = path.join(tmp, '.runtime/python-downloads');
  fs.mkdirSync(path.join(cache, 'python'), {recursive: true});
  fs.writeFileSync(path.join(cache, 'python', 'python.exe'), 'verified fixture');
  execFileSync('tar', ['-czf', 'fixture.tar.gz', 'python'], {cwd: cache});
  const archive = path.join(cache, 'fixture.tar.gz');
  const hash = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.renameSync(archive, path.join(cache, hash + '.tar.gz'));
  fs.rmSync(path.join(cache, 'python'), {recursive: true});
  const target = 'win32-x64';
  t.mock.property(lock.targets[target], 'sha256', hash);
  stagePython(tmp, target, tmp);
  assert.equal(fs.readFileSync(bundledPython(tmp, target), 'utf8'), 'verified fixture');
  assert.deepEqual(fs.readdirSync(cache), [hash + '.tar.gz']);
});

test('packaging rejects a damaged Python cache and missing bundled interpreter',async t=>{
  const fs=require('node:fs');
  const {stagePython,distribution}=await import('../scripts/stage-python.mjs');
  const {bundledPython}=require('../src/runtime/python.cjs');
  const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-python-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const target='darwin-arm64';
  const cache=path.join(tmp,'.runtime/python-downloads');
  fs.mkdirSync(cache,{recursive:true});
  fs.writeFileSync(path.join(cache,distribution(target).hash+'.tar.gz'),'damaged');
  assert.throws(()=>stagePython(tmp,target,tmp),/checksum mismatch/);
  assert.throws(()=>bundledPython(tmp,target),/Incomplete/);
  assert.throws(()=>distribution('unknown'),/Unsupported/);
});

test('image choice respects the manifest, the previous selection and a new user choice',async()=>{
  const lock={build:{published:true}};
  const unexpected=()=>assert.fail('unexpected prompt');
  assert.equal(await imageSource({lock,manifest,preferred:'build',choose:unexpected}),'manifest');
  assert.equal(await imageSource({lock,previous:{source:'build'},choose:unexpected}),'build');
  assert.equal(await imageSource({lock,preferred:'pull',previous:{source:'build'},choose:unexpected}),'pull');
  assert.equal(await imageSource({lock,choose:unexpected}),'pull');
  assert.equal(await imageSource({lock,previous:null,choose:unexpected}),'pull');
  assert.equal(await imageSource({lock,askAgain:true,previous:{source:'pull'},choose:()=> 'build'}),'build');
  assert.equal(await imageSource({lock,askAgain:true,choose:()=> 'cancel'}),'cancel');
  assert.equal(await imageSource({lock,askAgain:true,preferred:'pull',choose:unexpected}),'pull');
  assert.equal(await imageSource({lock,askAgain:true,manifest,choose:unexpected}),'manifest');
  assert.equal(await imageSource({lock}),'pull');
  assert.equal(await imageSource({lock:{},choose:unexpected}),'build');
  await assert.rejects(imageSource({lock:{},preferred:'pull'}),/No published/);
  await assert.rejects(imageSource({lock,preferred:'other'}),/pull or build/);
});

test('an explicit pull verifies the remote digest even with a cached local image',async()=>{
  const lock=require('../../engine/chipgo_engine/orfs-lock.json');
  const release=hubImage(lock,'docker.io/example/chipgo-toolchain');
  assert.equal(release.image,'docker.io/example/chipgo-toolchain@'+lock.image_id);
  assert.throws(()=>hubImage(lock,'example/chipgo-toolchain:mutable'),/namespace/);
  const calls=[];
  const cli=async args=>{
    calls.push(args);
    if(args[0]==='info')return {stdout:'aarch64'};
    if(args[0]==='pull')return;
    return {stdout:pins[lock.image_id].config+' linux/amd64'};
  };
  const env={};
  await prepareImage(cli,undefined,env,{lock:release,pull:'always',interpreter:()=>'/app/python'});
  assert.deepEqual(calls[1],['pull','--platform=linux/amd64',release.image]);
  assert.equal(calls[2][2],release.image);
  assert.equal(env.CHIPGO_EDA_IMAGE,pins[lock.image_id].config);
  const failed={};
  await assert.rejects(prepareImage(async args=>{
    if(args[0]==='pull') throw Error('offline');
    return cli(args);
  },undefined,failed,{lock:release,pull:'always',interpreter:()=>'/app/python'}),/offline/);
  assert.deepEqual(failed,{});
});
