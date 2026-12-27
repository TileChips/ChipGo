const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {ensureDocker,findDocker,installDesktop}=require('../src/setup/docker-desktop.cjs');
const {requireImage}=require('../src/setup/docker-runtime.cjs');
const {environmentCommand}=require('../../engine/runner/environment-command.cjs');
const {containerPath}=require('../../engine/runner/docker-command.cjs');
const lock=require('../../engine/runner/controller.json');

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

test('route the controller to Docker and isolate project commands on all platforms',()=>{
  for(const platform of ['win32','darwin','linux']){
    const win=platform==='win32';
    const dir=win?path.win32.join('Z:',path.win32.sep,'ChipGO 工程'):'/example/ChipGO project';
    const env={CHIPGO_DOCKER_CLI:win?path.win32.join(dir,'docker.exe'):'/example/docker',CHIPGO_DOCKER_CONTROLLER:lock.id,
      EDA_WORKSPACE:dir,EDA_BUILD_JOBS:'2',DEEPSEEK_API_KEY:'forbidden',CHIPGO_LIMA_HOME:'ignore'};
    const transport=(argv,options)=>environmentCommand(argv,'Ubuntu',platform,env,options);
    assert.equal(containerPath(dir,platform),win?'/run/desktop/mnt/host/z/ChipGO 工程':dir);
    const argv=['python3','-u','/example/a b.py','arg;$()'];
    const {executable,args}=transport(argv);
    assert.equal(executable,env.CHIPGO_DOCKER_CLI);
    assert.deepEqual(args.slice(-5),[lock.id,...argv]);
    assert.ok(args.includes('--network=none') && args.includes('--read-only'));
    assert.ok(!args.join(' ').includes('forbidden'));
    assert.ok(args.some(value=>value.includes('/var/run/docker.sock')));
    assert.ok(!transport(['bash'],{isolated:true}).args.some(value=>value.includes('docker.sock')));
    assert.deepEqual(transport(['docker','info']).args,['info']);
  }
  assert.throws(()=>containerPath('relative','win32'),/local drive/);
});

test('controller and tool pulls require an exact image identity and amd64 platform',async()=>{
  const ref='example/image@'+lock.digest;
  let pulls=0;
  const cli=async args=>{
    if (args[0]==='pull'){assert.deepEqual(args,['pull','--platform=linux/amd64',ref]);pulls++;return;}
    if(!pulls) throw Error('missing');
    return {stdout:lock.id+' linux/amd64'};
  };
  assert.equal(await requireImage(cli,ref,lock.id),true);
  assert.equal(await requireImage(cli,ref,lock.id),false);
  assert.equal(pulls,1);
  await assert.rejects(requireImage(async()=>({stdout:lock.id+' linux/arm64'}),ref,lock.id),/identity mismatch/);
});

test('Linux adapters use Docker capacity for admission and recovery, native adapters retain host checks',async t=>{
  const {adapterMemory}=await import('../../plugins/dsh/agent/src/preflight.mjs');
  const session={id:'fixture'};
  const calls=[];
  const options={flow:{runtime:'linux'},session,env:{CHIPGO_DOCKER_CONTROLLER:lock.id},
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

test('classic and containerd stores resolve pinned IDs offline and preserve the platform', async()=>{
  const pins=require('../../engine/chipgo_engine/docker-identities.json');
  const {localImageId}=require('../../engine/runner/image-identity.cjs');
  const images=[{id:lock.id,ref:'controller@'+lock.digest},
    ...require('../src/setup/registry.cjs').runtimeImages(require('../../engine/chipgo_engine/orfs-lock.json'))];
  for (const kind of ['index','manifest','config']) {
    const ids={};
    for (const {id,ref} of images) {
      const actual=kind==='index'?id:pins[id][kind];
      let available=false;
      const cli=async args=>{
        if (args[0]==='pull') {
          assert.equal(available,false);
          assert.deepEqual(args,['pull','--platform=linux/amd64',ref]);
          available=true;
          return;
        }
        if (!available || ![actual,ref].includes(args[2])) throw Error('missing');
        return {stdout:actual+' linux/amd64'};
      };
      assert.equal(await requireImage(cli,ref,id,ids),true);
      assert.equal(await requireImage(cli,ref,id,ids),false);
      assert.equal(ids[id],actual);
      assert.equal(localImageId(id,{CHIPGO_DOCKER_IMAGE_IDS:JSON.stringify(ids)}),actual);
    }
    for (const platform of ['win32','darwin','linux']) {
      const root=platform==='win32'?path.win32.join('Z:',path.win32.sep,'work'):'/work';
      const env={CHIPGO_DOCKER_CLI:root+'/docker',EDA_WORKSPACE:root,
        CHIPGO_DOCKER_CONTROLLER:ids[lock.id],CHIPGO_DOCKER_IMAGE_IDS:JSON.stringify(ids)};
      const command=isolated=>environmentCommand(['python3'],'Ubuntu',platform,env,{isolated}).args;
      assert.equal(command(false).at(-2),ids[lock.id]);
      assert.ok(command(false).includes('CHIPGO_DOCKER_IMAGE_IDS='+JSON.stringify(ids)));
      assert.ok(!command(true).some(arg=>arg.startsWith('CHIPGO_DOCKER_IMAGE_IDS=')));
    }
  }
});

test('reject unpinned IDs, wrong platforms and dangling local Docker references',async()=>{
  const {config}=require('../../engine/chipgo_engine/docker-identities.json')[lock.id];
  const ref='example@'+lock.digest;
  const unknown='sha256:'+'f'.repeat(64);
  for (const [actual,platform,dangling] of [[unknown,'linux/amd64'],[config,'linux/arm64'],[config,'linux/amd64',true]]) {
    const cli=async args=>{
      if (args[0]==='pull') return;
      if (args[2]!==ref && (dangling || args[2]!==actual)) throw Error('missing');
      return {stdout:actual+' '+platform};
    };
    await assert.rejects(requireImage(cli,ref,lock.id),/identity mismatch/);
  }
  const {localImageId}=require('../../engine/runner/image-identity.cjs');
  assert.throws(()=>localImageId(lock.id,{CHIPGO_DOCKER_IMAGE_IDS:JSON.stringify({[lock.id]:unknown})}),/Unrecognized/);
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

test('a parked Docker worker reuses only its own checked tool and simulation IDs', async()=>{
  const {pinDocker,supervisorEnv}=await import('../../engine/runner/run-engine.mjs');
  const ids=require('../../engine/chipgo_engine/docker-identities.json');
  const {image_id:tool,simulation_image_id:sim}=require('../../engine/chipgo_engine/orfs-lock.json');
  const components={imageId:tool,simulationImageId:sim};
  const initial={DOCKER_HOST:'unix:///test.sock', CHIPGO_DOCKER_CONTROLLER:lock.id,
    CHIPGO_DOCKER_IMAGE_IDS:JSON.stringify({[tool]:ids[tool].config,[sim]:ids[sim].manifest,extra:'unexpected'})};
  const config={engineSnapshot:path.resolve(__dirname,'../../engine/chipgo_engine'),components,begin:{}};
  config.docker=pinDocker(config,initial);
  const changed={...initial,CHIPGO_DOCKER_IMAGE_IDS:'{}'};
  const restored=supervisorEnv(config,changed);
  assert.deepEqual(JSON.parse(restored.CHIPGO_DOCKER_IMAGE_IDS),{[tool]:ids[tool].config,[sim]:ids[sim].manifest});
  assert.equal(changed.CHIPGO_DOCKER_IMAGE_IDS,'{}');
  assert.throws(()=>supervisorEnv(config,{...changed,DOCKER_HOST:'unix:///other.sock'}),/ENGINE_UNAVAILABLE/);
  assert.equal(pinDocker({...config,begin:{flowProfile:{runtime:'ssh'}}},initial),null);
  config.docker.ids[tool]=ids[sim].manifest;
  assert.throws(()=>supervisorEnv(config,changed),/ENGINE_UNAVAILABLE/);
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

test('trusted helpers share one controller per Docker scope and release it after the last user', async () => {
  const {EventEmitter} = require('node:events');
  const {PassThrough} = require('node:stream');
  const {createControllerPool} = require('../../engine/runner/docker-controller.cjs');
  const {setTimeout:delay} = require('node:timers/promises');
  const children = [];
  const pool = createControllerPool({idleMs:20, launch(executable, args) {
    const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough(), unref(){}});
    children.push({child,args});
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  }});
  const env = {CHIPGO_DOCKER_CONTROLLER:lock.id,CHIPGO_DOCKER_CLI:path.join(__dirname,'docker'),EDA_WORKSPACE:path.resolve(__dirname,'../..')};
  const run = (name,options,patch={},invoke=plan=>plan.args) => {
    const scope = {...env,...patch};
    return pool(environmentCommand(['python3',name],null,process.platform,scope,options),invoke,scope);
  };
  let finish;
  const pending = run('a',{}, {},plan => new Promise(resolve => { finish=()=>resolve(plan.args); }));
  const second = await run('b');
  assert.deepEqual(second.slice(2),['python3','b']);
  assert.equal(second[0],'exec');
  assert.equal(children.length,1);
  assert.ok(children[0].args.includes('--read-only'));
  assert.ok(!children[0].args.includes('b'));
  assert.notEqual((await run('c',{}, {EDA_WORKSPACE:path.dirname(__dirname)}))[1],second[1]);
  assert.notEqual((await run('c',{}, {EDA_BUILD_JOBS:'2'}))[1],second[1]);
  assert.notEqual((await run('c',{}, {DOCKER_HOST:'unix:///other'}))[1],second[1]);
  assert.equal((await run('d',{isolated:true}))[0],'run');
  assert.equal((await run('d',{project:__dirname}))[0],'run');
  assert.equal(children.length,4);
  await delay(50);
  assert.equal(children[0].child.stdin.writableEnded,false);
  assert.ok(children.slice(1).every(({child})=>child.stdin.writableEnded));
  finish();
  assert.equal((await pending)[1],second[1]);
  await delay(50);
  assert.equal(children[0].child.stdin.writableEnded,true);
  let executions=0;
  await assert.rejects(run('bad',{},{},()=>{ executions++; throw Error('aborted'); }),/aborted/);
  assert.equal(executions,1);
  assert.equal(children.at(-1).child.stdin.writableEnded,true);
});

test('controller startup failure falls back once before any helper was executed', async () => {
  const {createControllerPool}=require('../../engine/runner/docker-controller.cjs');
  const {EventEmitter}=require('node:events');
  const {PassThrough}=require('node:stream');
  const pool = createControllerPool({launch() {
    const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
    queueMicrotask(()=>child.emit('close',125));
    return child;
  }});
  const env = {CHIPGO_DOCKER_CONTROLLER:lock.id,CHIPGO_DOCKER_CLI:'/usr/bin/docker',EDA_WORKSPACE:'/work'};
  const command = environmentCommand(['python3','probe.py'],null,'linux',env);
  let calls=0;
  assert.equal(await pool(command, plan => {calls++;return plan;},env),command);
  assert.equal(calls,1);
});

test('concurrent startup timeouts terminate the stalled CLI before either one-shot fallback', {timeout:5000}, async t => {
  const {createControllerPool} = require('../../engine/runner/docker-controller.cjs');
  const {spawn} = require('node:child_process');
  const {once} = require('node:events');
  let child, closed;
  const pool = createControllerPool({startupMs:20, launch() {
    assert.equal(child,undefined);
    child = spawn(process.execPath,['-e','setInterval(() => {}, 1000)'],{
      windowsHide:true, stdio:['pipe','pipe','ignore'],
    });
    closed = once(child,'close');
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    return child;
  }});
  const env = {CHIPGO_DOCKER_CONTROLLER:lock.id,CHIPGO_DOCKER_CLI:'/usr/bin/docker',EDA_WORKSPACE:'/work'};
  const calls = [];
  const run = name => {
    const command = environmentCommand(['python3',name],null,'linux',env);
    return pool(command,async plan => {
      assert.equal(plan,command);
      assert.ok(child.stdin.writableEnded);
      assert.ok(child.killed);
      calls.push(name);
      await closed;
      return name;
    },env);
  };
  assert.deepEqual(await Promise.all([run('a'),run('b')]),['a','b']);
  assert.deepEqual(calls.sort(),['a','b']);
});

test('retiring a ready controller preserves its running peer and the replacement controller', async () => {
  const {createControllerPool} = require('../../engine/runner/docker-controller.cjs');
  const {EventEmitter} = require('node:events');
  const {PassThrough} = require('node:stream');
  const {setTimeout:delay} = require('node:timers/promises');
  const children = [];
  const pool = createControllerPool({startupMs:5, launch() {
    const child = Object.assign(new EventEmitter(), {
      stdin:new PassThrough(), stdout:new PassThrough(), unref(){},
      kill(){assert.fail('ready controllers must not be killed by a startup timer');},
    });
    children.push(child);
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  }});
  const env = {CHIPGO_DOCKER_CONTROLLER:lock.id,CHIPGO_DOCKER_CLI:'/usr/bin/docker',EDA_WORKSPACE:'/work'};
  const command = environmentCommand(['python3','probe.py'],null,'linux',env);
  const finish = Promise.withResolvers();
  const pending = pool(command,async plan => {await finish.promise; return plan.args;},env);
  const failed = await pool(command,plan => ({args:plan.args,timedOut:true}),env);
  assert.equal(failed.args[0],'exec');
  const replacement = await pool(command,plan => plan.args,env);
  assert.equal(replacement[0],'exec');
  assert.notEqual(replacement[1],failed.args[1]);
  await delay(15);
  assert.equal(children[0].stdin.writableEnded,false);
  finish.resolve();
  assert.deepEqual(await pending,failed.args);
  assert.equal(children[0].stdin.writableEnded,true);
  children[0].emit('close',0);
  assert.deepEqual(await pool(command,plan => plan.args,env),replacement);
  assert.equal(children.length,2);
  children[1].emit('close',0);
});
