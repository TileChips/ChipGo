const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {ensureDocker,findDocker,installDesktop}=require('../src/setup/docker-desktop.cjs');
const {environmentCommand}=require('../../engine/runner/environment-command.cjs');
const {containerPath}=require('../../engine/runner/docker-command.cjs');
const image = 'sha256:'+'a'.repeat(64);

test('reuse a running Linux engine and refuse remote or Windows containers',async()=>{
  const find=()=>({cli:'/example/docker'});
  const run=async (exe,args)=>({stdout:args[0]==='info'?'linux':'unix:///example/docker.sock'});
  const install=()=>assert.fail('should reuse Docker');
  assert.equal((await ensureDocker({env:{},find,run,install})).endpoint,'unix:///example/docker.sock');
  await assert.rejects(ensureDocker({env:{DOCKER_HOST:'tcp://remote'},find,run,install}),/local Docker/);
  await assert.rejects(ensureDocker({env:{},find,run:async()=>({stdout:'windows'}),install}),/Linux containers/);
});

test('only install missing Docker Desktop, start a stopped instance, then recheck',async()=>{
  for(const exists of [true,false]){
    let installed=exists,running=false;
    const find=()=>installed?{cli:'/example/docker',app:'/example/Docker.app'}:{};
    const install=async()=>{assert.equal(installed,false); installed=true;};
    const run=async(exe,args)=>{
      if(exe==='/usr/bin/open'){running=true;return;}
      if (!running) throw Error('stopped');
      return {stdout:args[0]==='info'?'linux':'unix:///example/docker.sock'};
    };
    await ensureDocker({platform:'darwin',env:{},find,install,run,pause:async()=>{}});
    assert.ok(running && installed);
  }
  assert.equal((await ensureDocker({platform:'linux',find:()=>({}),linuxFallback:async()=>({cli:'rootless'})})).cli,'rootless');
  const base=path.win32.join('Z:',path.win32.sep,'local');
  const found=findDocker('win32',{LOCALAPPDATA:base},()=>true);
  assert.equal(found.app,path.win32.join(base,'Programs','DockerDesktop','Docker Desktop.exe'));
  assert.ok(found.cli.endsWith('docker.exe'));
});

test('Windows Docker Desktop setup requires a verified publisher before user installation',async t=>{
  const fs=require('node:fs/promises');
  const saved=process.env.SystemRoot;
  t.after(()=>{if(saved===undefined)delete process.env.SystemRoot;else process.env.SystemRoot=saved;});
  process.env.SystemRoot=path.join(require('node:os').tmpdir(),'Windows');
  for(const trusted of [false,true]){
    let installer,verified=false,installed=false;
    const run=async(exe,args,opts)=>{
      if(path.basename(exe)==='curl.exe'){
        assert.ok(args.includes('=https'));
        installer=args.at(-1);
        await fs.writeFile(installer,'synthetic installer');
      }else if(path.basename(exe)==='powershell.exe'){
        assert.equal(opts.env.CHIPGO_INSTALLER,installer);
        assert.match(args.at(-1),/Get-AuthenticodeSignature/);
        if(!trusted)throw Error('Invalid Docker publisher');
        verified=true;
      }else{
        assert.equal(exe,installer);
        assert.ok(verified);
        assert.deepEqual(args,['install','--user']);
        installed=true;
      }
    };
    const result=installDesktop('win32',run);
    if(trusted)await result;else await assert.rejects(result,/Invalid Docker publisher/);
    assert.equal(installed,trusted);
    await assert.rejects(fs.stat(installer),{code:'ENOENT'});
  }
});

test('macOS rejects an unverified Docker installation and detaches its read-only image',async()=>{
  const calls=[];
  const run=async(exe,args)=>{
    calls.push([exe,...args]);
    if(exe==='/usr/bin/codesign')throw Error('Docker signature rejected');
  };
  await assert.rejects(installDesktop('darwin',run),/Docker signature rejected/);
  assert.deepEqual(calls.map(([exe])=>path.basename(exe)),['curl','hdiutil','codesign','hdiutil']);
  assert.ok(calls[1].includes('-readonly'));
  assert.equal(calls[3][1],'detach');
  assert.equal(calls[3].at(-1),calls[1][calls[1].indexOf('-mountpoint')+1]);
});

test('isolate project commands on all platforms',()=>{
  for(const platform of ['win32','darwin','linux']){
    const win=platform==='win32';
    const dir=win?path.win32.join('Z:',path.win32.sep,'ChipGO 工程'):'/example/ChipGO project';
    const env={CHIPGO_DOCKER_CLI:win?path.win32.join(dir,'docker.exe'):'/example/docker',CHIPGO_EDA_IMAGE:image,CHIPGO_EDA_PLATFORM:'linux/amd64',
      EDA_WORKSPACE:dir,EDA_BUILD_JOBS:'2',DEEPSEEK_API_KEY:'forbidden',CHIPGO_LIMA_HOME:'ignore'};
    const transport=(argv,options)=>environmentCommand(argv,'Ubuntu',platform,env,options);
    assert.equal(containerPath(dir,platform),win?'/run/desktop/mnt/host/z/ChipGO 工程':dir);
    const argv=['python3','-u','a b.py','arg;$()'];
    const {executable,args}=transport(argv);
    assert.equal(executable,env.CHIPGO_DOCKER_CLI);
    assert.deepEqual(args.slice(-5),[image,...argv]);
    assert.ok(args.includes('--network=none') && args.includes('--read-only'));
    assert.equal(args[args.indexOf('--tmpfs')+1],'/tmp:rw,nosuid,mode=1777,size=512m');
    assert.ok(args.includes('HOME=/tmp'));
    const user=environmentCommand(argv,'Ubuntu',platform,{...env,CHIPGO_DOCKER_USER:'1001:1002'}).args;
    assert.equal(user[user.indexOf('--user')+1],'1001:1002');
    assert.ok(user.includes('HOME=/tmp') && user.includes('--read-only'));
    assert.ok(!args.join(' ').includes('forbidden'));
    assert.ok(!args.some(value=>value.includes('docker.sock')));
    assert.ok(!transport(['bash'],{isolated:true}).args.some(value=>value.includes('docker.sock')));
    assert.deepEqual(transport(['docker','info']).args,['info']);
  }
  assert.throws(()=>containerPath('relative','win32'),/local drive/);
});

test('Linux adapters use Docker capacity for admission and recovery, native adapters retain host checks',async t=>{
  const {adapterMemory}=await import('../../plugins/dsh/agent/src/preflight.mjs');
  const session={id:'fixture'};
  const calls=[];
  const options={flow:{runtime:'linux'},session,env:{CHIPGO_EDA_IMAGE:image,CHIPGO_EDA_PLATFORM:'linux/amd64'},
    probe:async (actual,args)=>{assert.equal(actual,session);calls.push(args);return {admission:{ready:false}};}};
  assert.equal((await adapterMemory(128,options)).admission.ready,false);
  await adapterMemory(2048,{...options,args:{container:'example'}});
  assert.deepEqual(calls,[{minimum_memory_mib:512},{container:'example',minimum_memory_mib:2048}]);
  const native={...options,flow:{runtime:'native'}};
  const boundary=128*1048576;
  let bytes=boundary;
  t.mock.method(process,'availableMemory',()=>bytes);
  assert.deepEqual(adapterMemory(128,native).admission,
    {ready:true,availableMiB:128,requiredMiB:128,status:'host-memory'});
  bytes=boundary-1;
  assert.deepEqual(adapterMemory(128,native).admission,
    {ready:false,availableMiB:127,requiredMiB:128,status:'host-memory'});
  assert.equal(adapterMemory(128,{...options,env:{}}).admission.status,'host-memory');
  assert.equal(calls.length,2);
});

test('different engine builds never share an execution directory', () => {
  const {engineRelease} = require('../../engine/runner/engine-release.cjs');
  const version = '1.0.0';
  const dir = sha256 => engineRelease('root',{version,sha256});
  const sha256 = 'a'.repeat(64);
  assert.equal(dir(sha256),path.join('root','eda-environment','engines',version,sha256));
  assert.notEqual(dir(sha256),dir('b'.repeat(64)));
  assert.throws(() => dir('../escape'),/ENGINE_ID/);
  assert.throws(() => engineRelease('root',{version:'../escape',sha256}),/ENGINE_ID/);
});

test('managed rootless Docker state follows the instance and signed toolchain across shell upgrades',()=>{
  const {rootlessRuntime,linuxSocket}=require('../src/setup/managed-runtime.cjs');
  const instance=path.resolve('instance');
  const runtime={sha256:'a'.repeat(64)};
  const first=rootlessRuntime(instance,{...runtime,version:'1.0.0'});
  const next=rootlessRuntime(instance,{...runtime,version:'2.0.0'});
  assert.deepEqual(first,next);
  assert.equal(first.root,path.join(instance,'eda-environment','rootless',runtime.sha256));
  assert.equal(linuxSocket(instance,first.version),linuxSocket(instance,next.version));
  assert.notEqual(linuxSocket(instance,first.version),linuxSocket(path.resolve('different'),first.version));
  const changed=rootlessRuntime(instance,{sha256:'b'.repeat(64)});
  assert.notEqual(changed.root,first.root);
  assert.notEqual(linuxSocket(instance,first.version),linuxSocket(instance,changed.version));
  assert.throws(()=>rootlessRuntime(instance,{sha256:'../invalid'}),/Invalid/);
});
