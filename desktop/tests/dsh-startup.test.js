const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DshHost} = require('../src/host.cjs');
const {isHostUrl, assertDesktopSender} = require('../src/navigation.cjs');
const {environmentCommand, previewCommand, nativePython} = require('../../engine/runner/environment-command.cjs');

test('only the current Host main frame receives workbench browser permissions', () => {
  const {canUseWorkbenchPermission}=require('../src/navigation.cjs');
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
  const {ProjectTools, confined} = await import('../../engine/runner/project.mjs');
  const project = new ProjectTools({projectFolder: alias});
  t.after(() => project.dispose());
  assert.equal(project.read({path:'a.log'}).text, 'ok');
  assert.throws(() => project.read({path:'../outside.log'}));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => confined(alias,'escape/new/nested.log',true), /symlink/);
  assert.equal(confined(alias,'new/nested.log',true), path.join(fs.realpathSync(root),'new/nested.log'));
  const {verificationDependencies} = await import('../../engine/runner/verification-dependencies.mjs');
  assert.deepEqual(Object.keys(verificationDependencies(alias,'tb.v',{})), ['check.vh']);
  const {SessionStore} = await import('../../plugins/dsh/agent/src/state.mjs');
  const store = new SessionStore({workspace:alias});
  const {EdaSession} = await import('../../plugins/dsh/agent/src/state.mjs');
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

test('native diagnostic commands preserve argv without starting a guest', () => {
  const argv = ['python3', '/a path/engine.py', 'one;two'];
  for(const platform of ['win32','darwin','linux']) assert.deepEqual(environmentCommand(argv,'Ubuntu',platform,{}),{executable:'python3',args:argv.slice(1)});
});

test('preview confines attempts and maps real host paths into Docker', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-preview-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=path.join(root,'desktop/eda/.runtime/runs/test');
  fs.mkdirSync(path.join(run,'attempt-01'),{recursive:true});
  for (const name of ['render_preview_one.py','layout_view.py']) fs.writeFileSync(path.join(root,'desktop/eda',name),'');
  const env={CHIPGO_ENGINE_PYTHON:'python',CHIPGO_EDA_PLATFORM:'linux/amd64',CHIPGO_EDA_IMAGE:'sha256:'+'a'.repeat(64)};
  const command=previewCommand(root,run,'attempt-01',null,process.platform,env);
  assert.throws(()=>previewCommand(root,run,'attempt-01',null,process.platform,env,true,undefined,path.join(root,'new')), /LEGACY_SESSION_READ_ONLY/);
  assert.equal(command.executable,env.CHIPGO_ENGINE_PYTHON);
  const real=fs.realpathSync(run);
  assert.equal(command.args.at(-2),real);
  for (const [interactive,script] of [[true,'layout_view.py'],[false,'render_preview_one.py']]) {
    const local=previewCommand(root,run,'attempt-01',null,'win32',{},interactive);
    assert.deepEqual(local,{executable:nativePython('win32'),args:[path.join(root,'desktop/eda',script),real,'attempt-01']});
  }
  fs.mkdirSync(path.join(root,'outside'));
  fs.symlinkSync(path.join(root,'outside'),path.join(run,'attempt-02'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>previewCommand(root,run,'attempt-02',null,process.platform,env),/escapes/);
  assert.throws(()=>previewCommand(root,root,'attempt-01',null,process.platform,env));
});

test('environment probe parses its framed JSON despite WSL warnings and fails closed without it', async () => {
  const {environment}=await import('../../engine/runner/environment.mjs');
  const data={tools:{verilator:null},synlig:false};
  const project={run:async()=>({returncode:0,id:'probe',log:'log',tail:'w\0s\0l\0: proxy warning\nEDA_ENVIRONMENT_JSON='+JSON.stringify(data)+'\n'})};
  assert.equal((await environment(project)).commandId,'probe');
  assert.equal((await environment(project)).cached,true);
  await assert.rejects(environment({run:async()=>({returncode:0,tail:'{}'})}),/structured probe result/);
});


test('Windows DSH storage replacement retries transient locks without replaying the RPC',
  {skip:process.platform!=='win32'},()=>{
    const {spawnSync}=require('node:child_process');
    const bootstrap=path.resolve(__dirname,'../src/host-bootstrap.cjs');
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

test('managed host uses only the private CLI and home even with a global DSH first on PATH', async t => {
  const {resolveLaunch, sourceNode} = require('../src/runtime/launch.cjs');
  const profile = require('../src/profile.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'private-launch-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const fake = path.join(root,'global');
  fs.mkdirSync(fake);
  const sentinel = path.join(fake,'called');
  fs.writeFileSync(path.join(fake,'dsh'), '#!/bin/sh\ntouch "' + sentinel + '"\n',{mode:0o755});
  fs.writeFileSync(path.join(fake,'dsh.cmd'), '@echo bad>"' + sentinel + '"\r\n');
  fs.writeFileSync(path.join(fake,'plugin.cjs'), "require('fs').writeFileSync("+JSON.stringify(sentinel)+",'bad')");
  fs.writeFileSync(path.join(fake,'cordis.patch.yml'), '- insert: [{id: sentinel, name: ./plugin.cjs}]');
  const old = {DSH_HOME:process.env.DSH_HOME, PATH:process.env.PATH, NODE_OPTIONS:process.env.NODE_OPTIONS};
  t.after(() => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  Object.assign(process.env, {DSH_HOME:fake, PATH:fake + path.delimiter + path.dirname(process.execPath),
    NODE_OPTIONS:'--require "'+path.join(fake,'plugin.cjs')+'"'});
  const dshHome = path.join(root,'private-home');
  const patch = path.join(dshHome,'profiles/eda-studio/eda-patch.json');
  fs.mkdirSync(path.dirname(patch),{recursive:true});
  fs.writeFileSync(patch,'[]');
  const bootstrap = path.join(root,'bootstrap.cjs');
  fs.writeFileSync(bootstrap,'');
  const options = {root, node:sourceNode({PATH:process.env.PATH}), dshHome, profile:'eda-studio', patch, bootstrap};
  const bin = path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js');
  fs.mkdirSync(path.dirname(bin),{recursive:true});
  assert.throws(() => resolveLaunch(options), /bin\.js/);
  fs.writeFileSync(bin, `
    const fs = require('node:fs');
    const home = process.env.DSH_HOME;
    if (fs.existsSync(home+'/cordis.patch.yml')) require(home+'/plugin.cjs');
    if (home !== ${JSON.stringify(dshHome)}) throw Error('wrong home');
    console.log('dsh web: http://127.0.0.1:12345/');
    setInterval(()=>{},1000);
  `);
  const launch = resolveLaunch(options);
  assert.equal(launch.executable,fs.realpathSync(process.execPath));
  const env = profile.isolatedDshEnv(launch);
  const host = new DshHost({...launch, env, logFile:path.join(root,'host.log')});
  try { assert.equal(await host.start(5000),'http://127.0.0.1:12345/'); }
  finally { await host.stop(); }
  assert.equal(fs.existsSync(sentinel),false);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'external-cli-'));
  t.after(() => fs.rmSync(outside, {recursive:true,force:true}));
  assert.throws(() => resolveLaunch({...options, shellRoot:outside}), /BOOTSTRAP_OUTSIDE_ROOT/);
  fs.renameSync(path.dirname(bin),path.join(outside,'elsewhere'));
  fs.symlinkSync(path.join(outside,'elsewhere'),path.dirname(bin),'junction');
  assert.throws(() => resolveLaunch(options), /CLI_OUTSIDE_ROOT/);
});

test('a missing managed service cannot fall back to a development dependency', t => {
  const {createRequire} = require('node:module');
  const {bindRuntime} = require('../src/runtime/bindings.cjs');
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'service-root-')));
  const shell = path.join(sandbox, 'desktop');
  t.after(() => fs.rmSync(sandbox, {recursive:true, force:true}));
  const pkg = path.join(sandbox, 'node_modules/@deepseek-ai/cordis');
  fs.mkdirSync(pkg, {recursive:true});
  fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = "fallback";');
  const external = createRequire(path.join(shell,'outside.cjs'));
  const host = createRequire(path.join(shell,'../plugins/dsh/agent/src/host.cjs'));
  const hook = bindRuntime(shell);
  try {
    assert.throws(() => host('@deepseek-ai/cordis'), /outside managed runtime/);
    assert.equal(external('@deepseek-ai/cordis'), 'fallback');
  } finally {
    hook.deregister();
  }
});

test('installed host requires the private Node and matching runtime metadata', async t => {
  const {packagedNode} = require('../src/runtime/launch.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-host-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const runtime = path.join(root, 'host-runtime');
  const file = path.join(runtime, process.platform === 'win32' ? 'node.exe' : 'node');
  const manifest = path.join(runtime, 'runtime.json');
  fs.mkdirSync(runtime);
  await assert.rejects(packagedNode(root), /ENOENT/);
  fs.writeFileSync(file, 'fixture', {mode:0o755});
  const identity = {version:'24.24.0', platform:process.platform, arch:process.arch,
    sha256:require('node:crypto').createHash('sha256').update('fixture').digest('hex')};
  fs.writeFileSync(manifest, JSON.stringify({...identity, arch:'unknown'}));
  await assert.rejects(packagedNode(root), /identity mismatch/);
  fs.writeFileSync(manifest, JSON.stringify(identity));
  assert.equal(await packagedNode(root), fs.realpathSync(file));
  fs.writeFileSync(file, 'tamper!');
  await assert.rejects(packagedNode(root), /identity mismatch/);
  const renamed = path.join(root, 'elsewhere');
  fs.renameSync(runtime, renamed);
  fs.symlinkSync(renamed, runtime, 'junction');
  await assert.rejects(packagedNode(root), /OUTSIDE_ROOT/);
});

test('private DSH composes the managed profile with ordinary stored preferences', t => {
  const {spawnSync} = require('node:child_process');
  const {resolveLaunch, checkRuntimePackages} = require('../src/runtime/launch.cjs');
  const profile = require('../src/profile.cjs');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'private-config-'));
  t.after(() => fs.rmSync(data, {recursive:true,force:true}));
  const app = {isPackaged:false};
  const root = path.join(profile.componentRoot(app), 'dsh-runtime');
  checkRuntimePackages(root);
  const {dshHome, patch, profileDir} = profile.ensureProfile(app, data);
  fs.writeFileSync(path.join(profileDir,'cordis.patch.yml'),
    "- id: locale\n  name: '@deepseek-ai/dsh-client-locale'\n  config:\n    preference: zh-CN\n");
  profile.ensureProfile(app, data);
  const launch = resolveLaunch({root, shellRoot:profile.runtimeRoot(app), node:process.execPath, dshHome, profile:profile.PROFILE_ID, patch,
    bootstrap:path.join(profile.pluginRoot(app),'host-bootstrap.cjs')});
  const result = spawnSync(launch.executable, ['--require', launch.bootstrap, launch.bin,
    '--profile', launch.profile, '--patch', launch.patch, '--dump-config'], {
    cwd:data, env:{...profile.isolatedDshEnv(launch), HOME:data, USERPROFILE:data},
    encoding:'utf8', timeout:15000, maxBuffer:4*1024*1024,
  });
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/@agentic-eda\/dsh-plugin-eda/);
  assert.match(result.stdout,/preference: zh-CN/);
  profile.ensureProfile(app, data);
});

test('the managed launcher rejects stock DSH without the reviewed prompt isolation adapter', () => {
  const {checkRuntimePackages} = require('../src/runtime/launch.cjs');
  assert.throws(() => checkRuntimePackages(path.resolve(__dirname,'../..')), /Harness adapter/);
});

test('managed web bundle checks every declared patch inside its own package', t => {
  const {checkRuntimePackages} = require('../src/runtime/launch.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-runtime-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const scope = path.join(root,'node_modules/@deepseek-ai');
  const installed = path.resolve(__dirname,'../../node_modules/@deepseek-ai');
  for (const name of ['dsh','cordis-plugin-timer','dsh-base','dsh-web-app']) {
    const dir = path.join(scope,name);
    fs.mkdirSync(dir, {recursive:true});
    const pkg = JSON.parse(fs.readFileSync(path.join(installed,name,'package.json'),'utf8'));
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(pkg));
    const files = pkg.dsh?.bundle?.patch ?? (name === 'dsh' ? pkg.bin.dsh : pkg.main);
    for (const relative of [files].flat()) {
      const dest = path.join(dir,relative);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.writeFileSync(dest,'');
    }
  }
  for (const file of Object.keys(require('../scripts/client-adapters.json'))) {
    const src = path.resolve(__dirname,'../.runtime/dsh-runtime/node_modules/@deepseek-ai',file);
    const dest = path.join(scope,file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.copyFileSync(src, dest);
  }
  checkRuntimePackages(root);
  const web = path.join(scope,'dsh-web-app');
  const file = path.join(web,'package.json');
  const pkg = JSON.parse(fs.readFileSync(file,'utf8'));
  pkg.dsh.bundle.patch.push('../dsh-base/cordis.patch.yml');
  fs.writeFileSync(file,JSON.stringify(pkg));
  assert.throws(() => checkRuntimePackages(root), /OUTSIDE_ROOT/);
});

test('secondary display keeps automated windows noninteractive through hotplug and resize', () => {
  const {EventEmitter} = require('node:events');
  const {showSecondary} = require('../src/test-display.cjs');
  const makeDisplay = (id, x, width) => {
    const bounds = {x, y: 0, width, height: 900};
    return {id, bounds, workArea: bounds};
  };
  const primary = makeDisplay(1, 0, 1600);
  let displays = [primary, makeDisplay(2, -1400, 1400)];
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => primary,
    getAllDisplays: () => displays,
  });
  const bounds = {width: 1000, height: 700};
  const win = Object.assign(new EventEmitter(), {
    getSize: () => [bounds.width, bounds.height],
    getBounds: () => bounds,
    setPosition: (x, y) => Object.assign(bounds, {x, y}),
    setOpacity: (opacity) => {
      win.opacity = opacity;
    },
    setFocusable: (value) => {
      win.focusable = value;
    },
    setIgnoreMouseEvents: (value) => {
      win.ignoreMouse = value;
    },
    isVisible: () => win.visible,
    showInactive: () => {
      win.visible = true;
    },
  });
  showSecondary(win, screen);
  assert.equal(win.focusable, false);
  assert.equal(win.ignoreMouse, true);
  assert.equal(win.visible, true);
  assert.equal(win.opacity, 1);
  assert.equal(bounds.x, -1200);
  bounds.width = 1920;
  win.emit('resize');
  assert.equal(bounds.x + bounds.width, 0);
  displays = [primary];
  screen.emit('display-removed');
  assert.equal(win.opacity, 0);
  displays.push(makeDisplay(3, 1600, 1400));
  screen.emit('display-added');
  assert.equal(bounds.x, 1600);
  assert.equal(win.opacity, 1);
  showSecondary(win, screen);
  assert.equal(screen.listenerCount('display-added'), 1);
  win.emit('closed');
  assert.equal(screen.eventNames().length, 0);
});
