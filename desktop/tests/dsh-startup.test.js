const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DshHost} = require('../dsh-shell/host.cjs');
const {isHostUrl, assertDesktopSender} = require('../dsh-shell/navigation.cjs');
const {environmentCommand, previewCommand} = require('../dsh-shell/environment-command.cjs');

test('only the current Host main frame receives workbench browser permissions', () => {
  const {canUseWorkbenchPermission}=require('../dsh-shell/navigation.cjs');
  const url='http://127.0.0.1:43210';
  const wc={getURL:()=>url+'/workbench'}, window={isDestroyed:()=>false,webContents:wc};
  const allow=(frame=wc,permission='clipboard-read',origin=url,main=true)=>
    canUseWorkbenchPermission(frame,window,url,permission,origin,main);
  assert.ok(allow());
  assert.equal(allow(wc,'clipboard-read',url,false),false);
  assert.equal(allow(wc,'clipboard-read','https://example.invalid'),false);
  assert.equal(allow(wc,'geolocation'),false);
  assert.equal(allow(null),false);
});

test('workspace aliases preserve confined reads, frozen includes and session reattachment', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-root-alias-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const root = path.join(dir, 'real'), alias = path.join(dir, 'alias');
  fs.mkdirSync(root);
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(root,'a.log'), 'ok');
  fs.writeFileSync(path.join(root,'tb.v'), '`include "check.vh"\n');
  fs.writeFileSync(path.join(root,'check.vh'), 'initial $fatal;\n');
  const core = require('../compat/core');
  assert.equal(core.readFile(alias,'a.log').text, 'ok');
  assert.throws(() => core.readFile(alias,'../outside.log'));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => core.within(alias,'escape/new/nested.log',false), /[Ss]ymlink/);
  assert.equal(core.within(alias,'new/nested.log',false), path.join(fs.realpathSync(root),'new/nested.log'));
  const {verificationDependencies} = await import('../harness/verification-dependencies.mjs');
  assert.deepEqual(Object.keys(verificationDependencies(alias,'tb.v',{})), ['check.vh']);
  const {SessionStore} = await import('../dsh-shell/eda/state.mjs');
  const store = new SessionStore({workspace:alias});
  const {EdaSession} = await import('../dsh-shell/eda/state.mjs');
  const session = new EdaSession(store, {sessionId:'alias-test',cwd:alias}).ensure();
  const record = JSON.parse(fs.readFileSync(session.sessionFile));
  record.workspace = alias;
  fs.writeFileSync(session.sessionFile, JSON.stringify(record));
  assert.doesNotThrow(() => session.ensure());
  assert.equal(store.workspace, fs.realpathSync(root));
  store.dispose();
});

test('Host waits for a complete split startup URL, redacts tokens, and releases its log', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-host-'));
  const bin = path.join(dir, 'host.cjs');
  fs.writeFileSync(bin, "process.stderr.write('gateway ' + process.env.EDA_LLM_API_KEY + ' ?token=private-'); process.stdout.write('dsh web: http://127.0.0.1:123'); setTimeout(()=>{process.stderr.write('detail\\n');process.stdout.write('45/?token=secret-token\\n');},80); setInterval(()=>{},1000);");
  const host = new DshHost({bin, env: {...process.env,EDA_LLM_API_KEY:'model-fixture'}, logFile: path.join(dir, 'host.log'), profile: 'test', patch: 'unused'});
  t.after(async () => {await host.stop({timeoutMs: 100});fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  assert.equal(await host.start(5000), 'http://127.0.0.1:12345/?token=secret-token');
  await host.stop();
  assert.equal(host.running, false);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.match(host.stderr, /gateway <redacted> \?token=<redacted>/);
  assert.doesNotMatch(fs.readFileSync(host.logFile, 'utf8'), /secret-token|private-detail|model-fixture/);
});

test('Host startup timeout terminates the worker and does not report a ready-host crash', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-host-timeout-'));
  const bin = path.join(dir, 'host.cjs');
  fs.writeFileSync(bin, 'setInterval(()=>{},1000);');
  let crashes = 0;
  const host = new DshHost({bin, env: process.env, logFile: path.join(dir, 'host.log'), profile:'test',patch:'unused',onExit:()=>crashes++});
  t.after(async () => {await host.stop();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  await assert.rejects(host.start(150), /启动超时/);
  assert.equal(host.running, false);
  assert.equal(crashes, 0);
});

test('native IPC trusts only the current Host main frame, including after restart', () => {
  const first = 'http://127.0.0.1:12345/?token=x';
  const frame = {url: first};
  const win = {isDestroyed:()=>false,webContents:{mainFrame:frame}};
  const event = {sender:win.webContents,senderFrame:frame};
  assert.doesNotThrow(()=>assertDesktopSender(event,win,first));
  for(const target of ['https://example.com', 'file:///tmp/a.html', 'http://127.0.0.1:12346/', 'http://127.0.0.1.evil:12345/'])
    assert.equal(isHostUrl(target,first),false);
  assert.throws(()=>assertDesktopSender({...event,senderFrame:{url:first}},win,first));
  assert.throws(()=>assertDesktopSender(event,win,'http://127.0.0.1:12346/'));
});

test('environment commands select WSL only on Windows and preserve argv on Mac/Linux', () => {
  const argv = ['python3', '/a path/engine.py', 'one;two'];
  for(const platform of ['darwin','linux']) assert.deepEqual(environmentCommand(argv,'Ubuntu',platform),{executable:'python3',args:argv.slice(1)});
  assert.deepEqual(environmentCommand(argv,'Ubuntu','win32'),{executable:'wsl.exe',args:['-d','Ubuntu','--exec',...argv]});
  assert.throws(()=>environmentCommand(argv,'bad distro','win32'));
  const lima = {CHIPGO_LIMA_HOME:'/example/data with spaces',CHIPGO_LIMACTL:'/example/bin/limactl',
    CHIPGO_LIMA_INSTANCE:'chipgo-1-8-0'};
  assert.deepEqual(environmentCommand(argv,'Ubuntu','darwin',lima),{
    executable:'/usr/bin/env',args:['LIMA_HOME=/example/data with spaces','/example/bin/limactl',
      'shell','--tty=false','--workdir=/','--start','chipgo-1-8-0','--',
      'env','CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipmind/klayout',...argv],
  });
  assert.throws(()=>environmentCommand(argv,'Ubuntu','darwin',{...lima,CHIPGO_LIMA_INSTANCE:'other-instance'}));
});

test('preview rejects linked attempts outside the run, and supports native Python', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-preview-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=path.join(root,'desktop/eda/.runtime/runs/test');
  fs.mkdirSync(path.join(run,'attempt-01'),{recursive:true});
  const command=previewCommand(root,run,'attempt-01','Ubuntu','darwin');
  assert.equal(command.executable,'python3');
  assert.equal(command.args[1],fs.realpathSync(run));
  fs.mkdirSync(path.join(root,'outside'));
  fs.symlinkSync(path.join(root,'outside'),path.join(run,'attempt-02'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>previewCommand(root,run,'attempt-02','Ubuntu','darwin'),/escapes/);
  assert.throws(()=>previewCommand(root,root,'attempt-01','Ubuntu','darwin'));
});

test('environment probe parses its framed JSON despite WSL warnings and fails closed without it', async () => {
  const {environment}=await import('../harness/environment.mjs');
  const data={tools:{verilator:null},synlig:false};
  const project={run:async()=>({returncode:0,id:'probe',log:'log',tail:'w\0s\0l\0: proxy warning\nEDA_ENVIRONMENT_JSON='+JSON.stringify(data)+'\n'})};
  assert.equal((await environment(project)).commandId,'probe');
  assert.equal((await environment(project)).cached,true);
  await assert.rejects(environment({run:async()=>({returncode:0,tail:'{}'})}),/structured probe result/);
});


test('Windows DSH storage replacement retries transient locks without replaying the RPC',
  {skip:process.platform!=='win32'},()=>{
    const {spawnSync}=require('node:child_process');
    const bootstrap=path.resolve(__dirname,'../dsh-shell/host-bootstrap.cjs');
    const script=`
      const fs=require('node:fs/promises');
      const path=require('node:path');
      const assert=require('node:assert/strict');
      const dir=path.resolve(process.env.DSH_HOME,'storages');
      let attempts=0;
      fs.rename=async()=>{ if (++attempts===1) throw Object.assign(Error('reader lock'),{code:'EPERM'}); };
      require(${JSON.stringify(bootstrap)});
      import('node:fs/promises').then(async ({rename})=>{
        await rename(path.join(dir,'.workspace.tmp'),path.join(dir,'workspace.json'));
        assert.equal(attempts,2);
      }).catch(error=>{console.error(error);process.exitCode=1;});
    `;
    const child=spawnSync(process.execPath,['-e',script],{
      env:{...process.env,DSH_HOME:path.join(os.tmpdir(),'dsh-bootstrap-retry-fixture')},
      encoding:'utf8',timeout:5000,
    });
    assert.equal(child.status,0,child.stderr);
});
