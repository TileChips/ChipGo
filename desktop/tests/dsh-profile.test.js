// Pure-node tests for the DSH-mode shell profile/config helpers.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const profile=require('../src/profile.cjs');

const tmp=prefix=>fs.mkdtempSync(path.join(os.tmpdir(),prefix));
const rm=dir=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
const defaultPrefs={...profile.DEFAULT_SETTINGS};

test('settings can disable optional panels only', async () => {
  const {chooseModules} = await import('../../plugins/dsh/workbench/src/module-choice.mjs');
  const entries = [{id:'approval',required:true},{id:'metrics',required:false}];
  assert.deepEqual(chooseModules(entries,['approval','metrics','external']), ['approval']);
  assert.deepEqual(chooseModules(entries,[]), ['approval','metrics']);
  assert.deepEqual(chooseModules(entries,'metrics'), ['approval','metrics']);
});

test('the client accepts the legacy desktop bridge and rejects unsupported API versions', async t => {
  const {desktopBridge, loadBootstrap, loadSettings} = await import('../../plugins/dsh/workbench/src/bridge.js');
  t.after(() => { delete global.window; });
  assert.equal(desktopBridge(), undefined);
  const bridge = {getBootstrap: async () => ({bridgeApi:1}), getSettings: async () => ({ok:true})};
  global.window = {__EDA_DESKTOP__:bridge};
  assert.equal(desktopBridge(), bridge);
  bridge.bridgeApi = 1;
  assert.equal((await loadBootstrap({refresh:true})).bridgeApi, 1);
  assert.ok((await loadSettings()).ok);
  bridge.bridgeApi = 2;
  assert.equal(desktopBridge(), undefined);
  assert.ok((await loadBootstrap({refresh:true})).error);
  await assert.rejects(loadSettings);
  bridge.bridgeApi = 1;
  bridge.getBootstrap = async () => ({bridgeApi:2});
  assert.ok((await loadBootstrap({refresh:true})).error);
  assert.equal(desktopBridge(), undefined);
});

test('workbench panel choices survive restart and reset independently of legacy preferences', t => {
  const dir = tmp('eda-panels-');
  t.after(() => rm(dir));
  const file = path.join(dir, 'settings.json');
  const legacy = {appearanceTheme:'jade', model:'my-model', encryptedKey:'private', distro:'CustomLinux'};
  fs.writeFileSync(file, JSON.stringify(legacy));
  const current = profile.loadPrefs(dir);
  assert.deepEqual(profile.publicSettings(current, '')['chipgo.ui'], {disabledPanels:[]});
  const ui = {disabledPanels:['metrics','run-details']};
  assert.deepEqual(profile.saveSettings(dir, current, {'chipgo.ui':ui}).errors, {});
  const loaded = profile.loadPrefs(dir);
  assert.deepEqual(loaded, {...current, 'chipgo.ui':ui});
  assert.deepEqual(profile.publicSettings(loaded, '')['chipgo.ui'], ui);
  assert.deepEqual(profile.saveSettings(dir, loaded, {'chipgo.ui':{disabledPanels:[]}}).errors, {});
  assert.deepEqual(profile.loadPrefs(dir), current);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), current);
});

test('the workbench reads saved panels on mount and reacts only to successful saves', async t => {
  const {installAppearance, getEnabledPanels, subscribeAppearance} = await import('../../plugins/dsh/workbench/src/appearance.js');
  const {saveSettings} = await import('../../plugins/dsh/workbench/src/bridge.js');
  const dir = tmp('eda-panel-live-');
  t.after(() => rm(dir));
  profile.saveSettings(dir, defaultPrefs, {'chipgo.ui':{disabledPanels:['metrics']}});
  global.document = {body:{dataset:{}, toggleAttribute(){}, removeAttribute(){}}};
  global.window = new EventTarget();
  window.__EDA_DESKTOP__ = {
    bridgeApi:1,
    getSettings: () => ({ok:true, settings:profile.publicSettings(profile.loadPrefs(dir), '')}),
    saveSettings: incoming => {
      const {prefs, errors} = profile.saveSettings(dir, profile.loadPrefs(dir), incoming);
      return {ok:!Object.keys(errors).length, settings:profile.publicSettings(prefs, '')};
    },
  };
  const ready = Promise.withResolvers();
  const unsubscribe = subscribeAppearance(ready.resolve);
  const dispose = installAppearance({theme:{getTheme:() => ({preference:'system'})}, on:() => () => {}});
  t.after(() => { unsubscribe(); dispose(); delete global.window; delete global.document; });
  await ready.promise;
  assert.deepEqual(getEnabledPanels(), ['run-details']);
  assert.equal((await saveSettings({'chipgo.ui':{disabledPanels:['approval']}})).ok, false);
  assert.deepEqual(getEnabledPanels(), ['run-details']);
  await saveSettings({'chipgo.ui':{disabledPanels:[]}});
  assert.deepEqual(getEnabledPanels(), ['metrics','run-details']);
});

test('host refuses invalid panel settings atomically and only exposes approved IDs', t => {
  const dir = tmp('eda-panel-errors-');
  t.after(() => rm(dir));
  const file = path.join(dir, 'settings.json');
  const current = {'chipgo.ui':{disabledPanels:['metrics','approval','unknown'], key:'private'}};
  fs.writeFileSync(file, JSON.stringify(current));
  assert.deepEqual(profile.publicSettings(profile.loadPrefs(dir), '')['chipgo.ui'], {disabledPanels:['metrics']});
  for (const ui of [null, [], {}, {disabledPanels:'metrics'}, {disabledPanels:[],approved:true},
    ...['approval','execution','unknown','../../plugin','https://example.com/a.js',null,{},'metrics']
      .map(id => ({disabledPanels:['metrics',id]}))]) {
    const result = profile.saveSettings(dir, current, {model:'changed', 'chipgo.ui':ui});
    assert.ok(result.errors['chipgo.ui'], JSON.stringify(ui));
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(current));
  }
});

test('managed host discards inherited resolver, home and credential overrides', t => {
  const blocked = ['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','DSH_HOME','DSH_BUNDLED_SKILL_DIR',
    'dsh_unknown','Node_Path','DeepSeek_Api_Key','eda_llm_api_key'];
  const keep = ['DOCKER_HOST', 'SSH_AUTH_SOCK'];
  const old = new Map([...blocked, ...keep].map(name => [name, process.env[name]]));
  const home = tmp('private-host-');
  t.after(() => {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rm(home);
  });
  for (const name of old.keys()) process.env[name] = 'external';
  const env = profile.isolatedDshEnv({dshHome: home});
  assert.equal(env.DSH_HOME, home);
  for (const name of blocked.filter(name => name !== 'DSH_HOME')) assert.equal(env[name], undefined, name);
  for (const name of keep) assert.equal(env[name], 'external', name);
});

test('appearance presets survive profile reload without changing execution preferences', t => {
  const dir=tmp('eda-appearance-');t.after(()=>rm(dir));
  const current={...defaultPrefs,distro:'CustomLinux',encryptedKey:'KEEP_PRIVATE'};
  for(const appearanceTheme of require('../../plugins/dsh/shared/appearance.cjs').themes){
    const result=profile.saveSettings(dir,current,{appearanceTheme,reduceTransparency:true});
    assert.deepEqual(result.errors,{});
    const loaded=profile.loadPrefs(dir);
    assert.equal(loaded.appearanceTheme,appearanceTheme);
    assert.equal(loaded.reduceTransparency,true);
    assert.equal(loaded.distro,'CustomLinux');
    assert.equal(loaded.encryptedKey,'KEEP_PRIVATE');
    assert.equal(profile.publicSettings(loaded,'').encryptedKey,undefined);
  }
  assert.equal(profile.publicSettings({},'').appearanceDensity,'standard');
  assert.equal(profile.publicSettings({appearanceDensity:'unknown'},'').appearanceDensity,'standard');
  for(const density of ['compact','standard','comfortable']){
    const {errors}=profile.saveSettings(dir,current,{appearanceDensity:density});
    assert.deepEqual(errors,{});
    assert.equal(profile.publicSettings(profile.loadPrefs(dir),'').appearanceDensity,density);
  }
  const jade = profile.saveSettings(dir, current, {appearanceTheme:'jade'}).prefs;
  profile.saveSettings(dir, jade, {appearanceTheme:'classic'});
  const classic = profile.loadPrefs(dir);
  assert.equal(classic.appearanceTheme, 'classic');
  assert.equal(profile.publicSettings(classic,'').appearanceGlassAccent, 'jade');
  const before=fs.readFileSync(path.join(dir,'settings.json'),'utf8');
  for(const patch of [{appearanceTheme:'unknown'},{reduceTransparency:'false'},{appearanceDensity:'other'}]){
    assert.ok(Object.keys(profile.saveSettings(dir,current,patch).errors).length);
    assert.equal(fs.readFileSync(path.join(dir,'settings.json'),'utf8'),before);
  }
});

test('default design directory is independent of the engine checkout and persists atomically', t => {
  const dir = tmp('eda-default-directory-');
  t.after(() => rm(dir));
  const design = path.join(dir, 'design project');
  fs.mkdirSync(design);
  const saved = profile.saveSettings(dir, defaultPrefs, {defaultWorkspace: design});
  assert.deepEqual(saved.errors, {});
  assert.equal(profile.loadPrefs(dir).defaultWorkspace, design);
  assert.equal(profile.publicSettings(saved.prefs, null).defaultWorkspace, design);
  assert.equal(profile.resolveWorkspace(saved.prefs, {getPath: () => dir}), null);
  for (const invalid of ['relative/path', path.join(dir, 'missing'), path.join(dir, 'settings.json')]) {
    const result = profile.saveSettings(dir, saved.prefs, {defaultWorkspace: invalid});
    assert.ok(result.errors.defaultWorkspace);
    assert.equal(profile.loadPrefs(dir).defaultWorkspace, design);
  }
  assert.deepEqual(profile.saveSettings(dir, saved.prefs, {defaultWorkspace: ''}).errors, {});
  assert.equal(profile.loadPrefs(dir).defaultWorkspace, '');
});

test('workspace discovery stays empty until the user explicitly selects a checkout',()=>{
  const root=tmp('eda-dsh-no-default-workspace-');
  try {
    fs.mkdirSync(path.join(root,'desktop/eda'),{recursive:true});
    fs.writeFileSync(path.join(root,'desktop/eda/engine.py'),'# fixture\n');
    const previous=process.cwd();
    process.chdir(root);
    try {
      assert.equal(profile.resolveWorkspace({}, {getPath:()=>root}), null);
      assert.equal(profile.resolveWorkspace({workspace:root}, {getPath:()=>root}), fs.realpathSync(root));
    } finally { process.chdir(previous); }
  } finally { rm(root); }
});

test('an explicitly selected design folder cannot bind an adjacent EDA runtime',()=>{
  const root=tmp('eda-dsh-sibling-runtime-');
  try {
    const design=path.join(root,'ChipMind-Bench','experiments','frozen-inputs','E1');
    const runtime=path.join(root,'EDA-Agent');
    fs.mkdirSync(design,{recursive:true});
    fs.mkdirSync(path.join(runtime,'desktop/eda'),{recursive:true});
    fs.writeFileSync(path.join(runtime,'desktop/eda/engine.py'),'# fixture\n');
    const bindings = [];
    assert.equal(profile.resolveWorkspace({workspace:design}, {getPath:()=>root}, value=>bindings.push(value)), null);
    assert.deepEqual(bindings, [{workspace:null, requested:design, source:'settings', reason:'invalid-explicit'}]);
    process.env.EDA_WORKSPACE=design;
    try {
      assert.equal(profile.resolveWorkspace({workspace:runtime}, {getPath:()=>root}), null);
    } finally {
      delete process.env.EDA_WORKSPACE;
    }
    assert.equal(profile.resolveWorkspace({}, {getPath:()=>root}),null);
  } finally { rm(root); }
});

test('copied client refreshes on an in-place upgrade, including legacy markers', () => {
  const dir = tmp('eda-dsh-upgrade-');
  const symlink = fs.symlinkSync;
  const resources = process.resourcesPath;
  try {
    process.resourcesPath = path.join(dir, 'resources');
    const source = path.join(process.resourcesPath, 'app.asar.unpacked/desktop/src');
    for (const [folder, entry] of [['eda', 'host.mjs'], ['eda-client', 'lib/client.js']]) {
      const root = folder === 'eda-client' ? path.join(process.resourcesPath,'chipgo-workbench') : path.join(process.resourcesPath, 'app.asar.unpacked/plugins/dsh/agent');
      fs.mkdirSync(path.dirname(path.join(root, entry)), {recursive: true});
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(folder === 'eda-client'
        ? {name:'@agentic-eda/dsh-client-ui-eda', chipgo:{bridgeApi:1}} : {name: folder}));
      fs.writeFileSync(path.join(root, entry), 'version-one');
    }
    fs.symlinkSync = () => {throw Object.assign(Error('junction unavailable'), {code: 'EPERM'});};
    const prefs = path.join(dir, 'prefs');
    const first = profile.ensureProfile({isPackaged: true}, prefs, defaultPrefs);
    const client = path.join(first.nodeModules, '@agentic-eda/dsh-client-ui-eda');
    const plugin = path.join(process.resourcesPath, 'app.asar.unpacked/plugins/dsh/agent');
    const shim = path.join(first.nodeModules, '@agentic-eda/dsh-plugin-eda');
    const shimMarker = () => fs.readFileSync(path.join(shim, '.eda-runtime-copy.json'), 'utf8');
    const original = shimMarker();
    let retryLinks=0;
    fs.symlinkSync = () => {retryLinks++; throw Error('must retain copy deployment');};
    fs.writeFileSync(path.join(plugin, 'host.mjs'), 'version-two');
    fs.writeFileSync(path.join(process.resourcesPath, 'chipgo-workbench/lib/client.js'), 'version-two');
    profile.ensureProfile({isPackaged: true}, prefs, defaultPrefs);
    assert.equal(shimMarker(), original, 'Implementation changes require no new import shim');
    assert.equal(fs.readFileSync(path.join(client, 'lib/client.js'), 'utf8'), 'version-two');
    fs.writeFileSync(path.join(plugin, 'package.json'), '{"name":"eda","version":"2.0.0"}');
    fs.writeFileSync(path.join(client, '.eda-runtime-copy.json'), JSON.stringify({target: path.join(source, 'eda-client')}));
    fs.writeFileSync(path.join(client, 'lib/client.js'), 'legacy-stale-copy');
    profile.ensureProfile({isPackaged: true}, prefs, defaultPrefs);
    assert.notEqual(shimMarker(), original);
    assert.equal(JSON.parse(fs.readFileSync(path.join(shim, 'package.json'))).version, '2.0.0');
    assert.equal(fs.readFileSync(path.join(client, 'lib/client.js'), 'utf8'), 'version-two');
    const marker = JSON.parse(fs.readFileSync(path.join(client, '.eda-runtime-copy.json')));
    assert.match(marker.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(retryLinks,0);
  } finally {
    fs.symlinkSync = symlink;
    if (resources === undefined) delete process.resourcesPath;
    else process.resourcesPath = resources;
    rm(dir);
  }
});

test('profile boots from physical plugin packages when Windows junctions fail',()=>{
  const dir=tmp('eda-dsh-link-fallback-');
  const original=fs.symlinkSync;
  try {
    fs.symlinkSync=(_target,link)=>{
      fs.mkdirSync(link); // Simulate an entry left behind by a failed link operation.
      throw Object.assign(new Error('junction unavailable'),{code:'EPERM'});
    };
    const paths=profile.ensureProfile({isPackaged:false},dir,defaultPrefs);
    const host=path.join(paths.nodeModules,'@agentic-eda/dsh-plugin-eda');
    const client=path.join(paths.nodeModules,'@agentic-eda/dsh-client-ui-eda');
    assert.equal(fs.lstatSync(host).isSymbolicLink(),false);
    assert.match(fs.readFileSync(path.join(host,'host.mjs'),'utf8'),/export \* from "file:/);
    assert.ok(fs.existsSync(path.join(client,'lib/client.js')));
    assert.ok(fs.existsSync(path.join(client,'package.json')));
    const patch=JSON.parse(fs.readFileSync(paths.patch,'utf8'));
    const adapted=patch.flatMap(row=>(row.insert||[]).filter(entry=>
      entry.id.startsWith('eda-keyboard-') || ['eda-ui-workspace','eda-ui-agent-preset','eda-ui-model-selection'].includes(entry.id)));
    const packages=adapted.map(entry=>path.dirname(require('node:url').fileURLToPath(entry.name)));
    assert.deepEqual(packages.map(folder=>JSON.parse(fs.readFileSync(path.join(folder,'package.json'))).name), [
      '@deepseek-ai/dsh-client-ui-trajectory',
      '@deepseek-ai/dsh-client-ui-sidebar-terminal',
      '@deepseek-ai/dsh-client-ui-workspace',
      '@deepseek-ai/dsh-client-ui-agent-preset',
      '@deepseek-ai/dsh-client-ui-model-selection',
    ]);
    for(const deployed of packages) {
      assert.ok(fs.existsSync(path.join(deployed,'lib/client.js')));
      assert.ok(fs.existsSync(path.join(deployed,'.eda-runtime-copy.json')));
    }
    assert.equal(fs.readdirSync(path.join(paths.profileDir,'plugin-link-backups')).length,1+adapted.length);
    // The absolute-import shim skips the junction attempt. Each browser plugin
    // preserves the leftover entry from its simulated failed junction.
    // Reopening the same deployment reuses the valid generated packages.
    profile.ensureProfile({isPackaged:false},dir,defaultPrefs);
    assert.ok(fs.existsSync(path.join(host,'.eda-runtime-copy.json')));
  } finally {fs.symlinkSync=original;rm(dir);}
});

test('removing a profile junction never deletes the packaged plugin source',()=>{
  const dir=tmp('eda-dsh-link-safety-');
  const target=path.join(dir,'source');
  const link=path.join(dir,'node_modules/@agentic-eda/dsh-plugin-eda');
  try {
    fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'package.json'),'{"name":"@agentic-eda/dsh-plugin-eda"}\n');
    fs.writeFileSync(path.join(target,'host.mjs'),'export const ok = true;\n');
    fs.mkdirSync(path.dirname(link),{recursive:true});
    try { fs.symlinkSync(target,link,'junction'); } catch { return; } // Junction unavailable: nothing to prove.
    assert.equal(fs.lstatSync(link).isSymbolicLink(),true);
    assert.equal(profile.pluginEntryPresent('@agentic-eda/dsh-plugin-eda',link),true);
    profile.removeProfileLink(link);
    assert.equal(fs.existsSync(link),false);
    // The real package must survive: a recursive rm through the junction used to wipe it.
    assert.ok(fs.existsSync(path.join(target,'host.mjs')));
    assert.ok(fs.existsSync(path.join(target,'package.json')));
  } finally {rm(dir);}
});

test('gateway base URL strips the Chat Completions suffix and keeps API prefixes',()=>{
  assert.equal(profile.gatewayBaseUrl('https://api.example.com/chat/completions'),'https://api.example.com');
  assert.equal(profile.gatewayBaseUrl('https://api.example.com/chat/completions/'),'https://api.example.com');
  assert.equal(profile.gatewayBaseUrl('https://gw.example.com/v1/chat/completions'),'https://gw.example.com/v1');
  assert.equal(profile.gatewayBaseUrl('https://api.example.com'),'https://api.example.com');
  assert.throws(()=>profile.gatewayBaseUrl('not-a-url'));
});

test('provider selection keeps the official DeepSeek route unless the endpoint is custom',()=>{
  delete process.env.EDA_STUDIO_FORCE_CUSTOM_PROVIDER;
  assert.equal(profile.isCustomProvider(defaultPrefs),false);
  assert.equal(profile.isCustomProvider({endpoint: defaultPrefs.endpoint.toUpperCase() + '/'}),false);
  assert.equal(profile.isCustomProvider({...defaultPrefs,endpoint:'https://gateway.example.com/v1/chat/completions'}),true);
  assert.equal(profile.isCustomProvider({...defaultPrefs,endpoint:'https://api.deepseek.com/chat/completions'}),false);
  process.env.EDA_STUDIO_FORCE_CUSTOM_PROVIDER='1';
  try { assert.equal(profile.isCustomProvider(defaultPrefs),true); }
  finally { delete process.env.EDA_STUDIO_FORCE_CUSTOM_PROVIDER; }
});

test('provider patch rows: default mode only overrides a non-default model, custom mode adds eda-gateway',()=>{
  delete process.env.EDA_STUDIO_FORCE_CUSTOM_PROVIDER;
  assert.deepEqual(profile.providerPatchRows(defaultPrefs),[]);
  const modelOverride=profile.providerPatchRows({...defaultPrefs,model:'deepseek-v4-pro'});
  assert.deepEqual(modelOverride,[{id:'agent-default-model',config:{provider:'deepseek-official',model:'deepseek-v4-pro'}}]);

  const custom=profile.providerPatchRows({...defaultPrefs,endpoint:'https://gateway.example.com/v1/chat/completions',model:'qwen-coder',contextWindow:65536});
  assert.equal(custom.length,2);
  const route=custom[0].config.providers['eda-gateway'];
  assert.equal(route.api,'openai-completions');
  assert.equal(route.baseURL,'https://gateway.example.com/v1');
  assert.equal(route.apiKeyEnv,'EDA_LLM_API_KEY');
  assert.equal(route.models[0].id,'qwen-coder');
  assert.equal(route.models[0].contextWindow,65536);
  assert.deepEqual(custom[1],{id:'agent-default-model',config:{provider:'eda-gateway',model:'qwen-coder',reasoningEffort:'high'}});

  const nonThinking=profile.providerPatchRows({...defaultPrefs,endpoint:'https://gateway.example.com/chat/completions',thinking:false});
  assert.equal(nonThinking[0].config.providers['eda-gateway'].models[0].reasoningEfforts,false);
  assert.equal(nonThinking[1].config.reasoningEffort,undefined);
});

test('ensureProfile rejects a byte change after the atomic patch write even for equivalent JSON', t => {
  const dir = tmp('chipgo-profile-patch-');
  t.after(() => rm(dir));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    rename(source, target);
    if (path.basename(target) === 'eda-patch.json') fs.appendFileSync(target, ' ');
  });
  assert.throws(() => profile.ensureProfile({isPackaged:false}, dir, defaultPrefs), {code:'UNAPPROVED_PLUGIN'});
});

test('ensureProfile creates an isolated profile with plugin links and a stable patch, idempotently',()=>{
  const dir=tmp('eda-dsh-profile-');
  try {
    const app={isPackaged:false};
    const first=profile.ensureProfile(app,dir,defaultPrefs);
    assert.ok(fs.existsSync(path.join(first.profileDir,'package.json')));
    assert.ok(fs.existsSync(first.patch));
    const rows=JSON.parse(fs.readFileSync(first.patch,'utf8'));
    const inserted=rows.flatMap(row=>row.insert||[]);
    assert.equal(rows.find(row=>row.id==='system-prompt').config.includeHarnessIdentity,false);
    assert.equal(rows.find(row=>row.id==='harness-dev-context').disabled,true);
    assert.equal(rows.find(row=>row.id==='session-log-deepseek').disabled,true);
    assert.equal(rows.find(row=>row.id==='ui-settings-session-log').disabled,true);
    for(const id of ['ui-brand-official','remote-connection'])
      assert.equal(rows.find(row=>row.id===id)?.disabled,true,id);
    for(const id of ['connection','ui-session-panel'])
      assert.ok(!rows.some(row=>row.id===id&&row.disabled),id);
    assert.equal(rows.find(row=>row.id==='tool-registry-ptc').disabled,true);
    assert.equal(rows.find(row=>row.id==='tool-registry-native').disabled,false,'confirmation must remain reachable without run_code');
    assert.deepEqual(inserted.filter(row=>row.name.startsWith('@agentic-eda/')).map(row=>row.id),['eda-host','eda-client']);
    assert.deepEqual(inserted.filter(row=>row.name==='@deepseek-ai/dsh-agent-preset').map(row=>row.config.id),
      ['chipgo-frontend','chipgo-backend','chipgo-closure']);
    assert.deepEqual(rows.filter(row=>row.id?.startsWith('preset-') && row.disabled).map(row=>row.id),
      ['preset-chat','preset-ptc','preset-minimal','preset-cordis']);
    assert.equal(rows.some(row=>row.id==='preset-standard'||row.id==='agent-preset-registry'),false);
    assert.ok(fs.existsSync(path.join(first.nodeModules,'@agentic-eda/dsh-plugin-eda/package.json')));
    assert.ok(fs.existsSync(path.join(first.nodeModules,'@agentic-eda/dsh-client-ui-eda/package.json')));
    const second=profile.ensureProfile(app,dir,defaultPrefs);
    assert.equal(fs.readFileSync(second.patch,'utf8'),fs.readFileSync(first.patch,'utf8'));
  } finally { rm(dir); }
});

test('host environment keeps credentials in the process env only',()=>{
  const dir=tmp('eda-dsh-env-');
  try {
    const custom=profile.isolatedDshEnv({dshHome:dir,workspace:'D:/w',key:'secret-custom',customProvider:true});
    assert.equal(custom.ELECTRON_RUN_AS_NODE,undefined);
    assert.equal(custom.DSH_HOME,dir);
    assert.equal(custom.EDA_LLM_API_KEY,'secret-custom');
    assert.equal(custom.DEEPSEEK_API_KEY,'secret-custom');
    const official=profile.isolatedDshEnv({dshHome:dir,workspace:'D:/w',key:'secret-official',customProvider:false});
    assert.equal(official.EDA_LLM_API_KEY,undefined);
    assert.equal(official.DEEPSEEK_API_KEY,'secret-official');
    const none=profile.isolatedDshEnv({dshHome:dir,workspace:'D:/w',key:null,customProvider:true});
    assert.equal(none.EDA_LLM_API_KEY,undefined);
    assert.equal(none.DEEPSEEK_API_KEY,undefined);
  } finally { rm(dir); }
});

test('Unix desktop profiles protect new and previously group-writable DSH homes', {skip:process.platform==='win32'}, async t=>{
  const userData=tmp('eda-private-profile-');
  t.after(()=>rm(userData));
  const app={isPackaged:false};
  const oldUmask=process.umask(0o002);
  let paths;
  try {
    profile.repairStorage(userData);
    assert.equal(fs.statSync(path.join(userData,'dsh-home')).mode&0o777,0o700);
    paths=profile.ensureProfile(app,userData,defaultPrefs);
  } finally {
    process.umask(oldUmask);
  }
  assert.equal(fs.statSync(paths.dshHome).mode&0o777,0o700);

  const marker=path.join(paths.dshHome,'saved-session');
  fs.writeFileSync(marker,'keep the existing profile');
  fs.chmodSync(paths.dshHome,0o775);
  profile.ensureProfile(app,userData,defaultPrefs);
  assert.equal(fs.statSync(paths.dshHome).mode&0o777,0o700);
  assert.equal(fs.readFileSync(marker,'utf8'),'keep the existing profile');
  const {startAgentApi}=await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const api=await startAgentApi({directory:path.join(paths.dshHome,'eda-agent-api'),adapter:{}});
  await api.close();
});

test('Unix profile startup refuses to repair a writable DSH home reached through a shared data directory', {skip:process.platform==='win32'}, t=>{
  const userData=tmp('eda-shared-profile-');
  t.after(()=>rm(userData));
  fs.chmodSync(userData,0o755);
  const dshHome=path.join(userData,'dsh-home');
  fs.mkdirSync(dshHome);
  fs.chmodSync(dshHome,0o775);
  assert.throws(()=>profile.repairStorage(userData), /writable DSH profile in a shared directory/);
  assert.equal(fs.statSync(dshHome).mode&0o777,0o775);
  assert.deepEqual(fs.readdirSync(dshHome),[]);
});

test('providerKey prefers the project DeepSeek .env and never reads it from another checkout',()=>{
  const dir=tmp('eda-dsh-key-');
  try {
    fs.writeFileSync(path.join(dir,'.env'),'DEEPSEEK_API_KEY="project-key"\n');
    assert.equal(profile.providerKey({useProjectKey:true},dir),'project-key');
    assert.equal(profile.providerKey({useProjectKey:true},path.join(dir,'missing')),null);
  } finally { rm(dir); }
});

test('publicSettings masks the credential and reports provider/key source',()=>{
  const dir=tmp('eda-dsh-public-');
  try {
    fs.writeFileSync(path.join(dir,'.env'),'DEEPSEEK_API_KEY=proj\n');
    const project=profile.publicSettings({...defaultPrefs,useProjectKey:true,encryptedKey:'cipher'},dir);
    assert.equal(project.keySource,'project');
    assert.equal(project.hasStoredKey,true);
    assert.equal(project.providerMode,'deepseek');
    assert.equal(JSON.stringify(project).includes('cipher'),false);
    const stored=profile.publicSettings({...defaultPrefs,endpoint:'https://gw.example.com/v1/chat/completions',model:'m',useProjectKey:false,encryptedKey:'cipher'},dir);
    assert.equal(stored.keySource,'stored');
    assert.equal(stored.providerMode,'custom');
    const none=profile.publicSettings({...defaultPrefs,useProjectKey:false},path.join(dir,'missing'));
    assert.equal(none.keySource,'none');
  } finally { rm(dir); }
});

test('validateSettingsInput accepts a custom HTTPS gateway and rejects unsafe values',()=>{
  const dir=tmp('eda-dsh-validate-');
  try {
    fs.mkdirSync(path.join(dir,'desktop/eda'),{recursive:true});
    fs.writeFileSync(path.join(dir,'desktop/eda/engine.py'),'');
    const ok=profile.validateSettingsInput({
      endpoint:'https://gw.example.com/v1/chat/completions/',
      model:'provider/model-1',
      contextWindow:65536,
      distro:'Ubuntu-22.04',
      thinking:false,
      useProjectKey:false,
      workspace:dir,
    });
    assert.deepEqual(ok.errors,{});
    assert.equal(ok.value.endpoint,'https://gw.example.com/v1/chat/completions');
    assert.equal(ok.value.workspace,path.resolve(dir));
    assert.equal(ok.value.contextWindow,65536);
    assert.equal(ok.value.thinking,false);

    const bad=profile.validateSettingsInput({
      endpoint:'http://example.com/chat/completions',
      model:'bad model!',
      contextWindow:100,
      distro:'bad distro',
      apiKey:'short',
      workspace:path.join(dir,'missing'),
    });
    for (const field of ['endpoint','model','contextWindow','distro','apiKey','workspace']) {
      assert.ok(bad.errors[field],`expected error for ${field}`);
    }
    // A loopback HTTP gateway is allowed for local model servers.
    assert.deepEqual(profile.validateSettingsInput({endpoint:'http://127.0.0.1:8000/v1/chat/completions'}).errors,{});
  } finally { rm(dir); }
});

test('saveSettings persists validated settings and refuses a Key without safeStorage',()=>{
  const dir=tmp('eda-dsh-save-');
  try {
    const first=profile.saveSettings(dir,defaultPrefs,{endpoint:'https://gw.example.com/v1/chat/completions',model:'saved-model',contextWindow:32000,distro:'Ubuntu'});
    assert.deepEqual(first.errors,{});
    const saved=JSON.parse(fs.readFileSync(path.join(dir,'settings.json'),'utf8'));
    assert.equal(saved.endpoint,'https://gw.example.com/v1/chat/completions');
    assert.equal(saved.model,'saved-model');
    assert.equal(saved.contextWindow,32000);
    assert.equal(saved.encryptedKey,undefined);
    const before=fs.readFileSync(path.join(dir,'settings.json'),'utf8');
    // Pure node has no Electron safeStorage; the shell reports it instead of writing plaintext.
    const withKey=profile.saveSettings(dir,saved,{apiKey:'sk-test-abcdefgh'});
    assert.ok(withKey.errors.apiKey.includes('安全存储'));
    assert.equal(fs.readFileSync(path.join(dir,'settings.json'),'utf8'),before);
  } finally { rm(dir); }
});

test('locked or unreadable credentials never replace settings or expose keyring diagnostics', t => {
  const dir=tmp('chipgo-keyring-');t.after(()=>rm(dir));
  const key='synthetic-credential';
  const safeStorage={
    isEncryptionAvailable:()=>true,
    getSelectedStorageBackend:()=> 'gnome_libsecret',
    encryptString:()=>Buffer.from('opaque'),
    decryptString:()=>key,
  };
  const entry=require.resolve('../src/profile.cjs'),electron=require.resolve('electron');
  const previous=require.cache[entry],original=require.cache[electron];
  let isolated;
  try {
    delete require.cache[entry];
    require.cache[electron]={loaded:true,exports:{safeStorage}};
    isolated=require(entry);
  } finally {
    require.cache[entry]=previous;
    if (original) require.cache[electron]=original; else delete require.cache[electron];
  }
  const previousSettings={...defaultPrefs,model:'old',encryptedKey:'keep'};
  const file=path.join(dir,'settings.json');
  fs.writeFileSync(file,JSON.stringify(previousSettings));
  const save=()=>isolated.saveSettings(dir,previousSettings,{model:'next',apiKey:key},(_,en)=>en);
  const blocked=()=>{
    const result=save();
    assert.match(result.errors.apiKey,/Secure storage/);
    assert.equal(JSON.stringify(result).includes(key),false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),previousSettings);
  };
  const locked=t.mock.method(safeStorage,'encryptString',()=>{throw Error(key);});
  blocked();locked.mock.restore();
  const invalid=t.mock.method(safeStorage,'decryptString',()=> 'wrong');
  blocked();invalid.mock.restore();
  if (process.platform==='linux') {
    const insecure=t.mock.method(safeStorage,'getSelectedStorageBackend',()=> 'basic_text');
    blocked();insecure.mock.restore();
  }
  assert.deepEqual(save().errors,{});
  const saved=isolated.loadPrefs(dir);
  assert.equal(saved.useProjectKey,false);
  assert.equal(isolated.providerKey(saved),key);
  assert.equal(fs.readFileSync(file,'utf8').includes(key),false);
});

test('profile saves retry sharing violations and leave no partial settings on disk errors', t => {
  const dir=tmp('chipgo-settings-');t.after(()=>rm(dir));
  const file=path.join(dir,'settings.json');
  const old=profile.saveSettings(dir,defaultPrefs,{model:'old'}).prefs;
  const rename=fs.renameSync;
  let attempts=0;
  const locked=t.mock.method(fs,'renameSync',(source,target)=>{
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),old);
    if (++attempts<3) throw Object.assign(Error('busy'),{code:'EBUSY'});
    rename(source,target);
  });
  profile.saveSettings(dir,old,{model:'new'});
  locked.mock.restore();
  assert.equal(attempts,3);
  const failed=t.mock.method(fs,'renameSync',()=>{throw Object.assign(Error('disk failure'),{code:'EIO'});});
  assert.throws(()=>profile.saveSettings(dir,old,{model:'lost'}),/disk failure/);
  failed.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(file)).model,'new');
  assert.deepEqual(fs.readdirSync(dir),['settings.json']);
  if (process.platform!=='win32') assert.equal(fs.statSync(file).mode & 0o077,0);
});


test('a qualified managed engine is used only when there is no explicit override', () => {
  if (!['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64'].includes(process.platform + '-' + process.arch)) return;
  const {markRuntimeReady} = require('../src/setup/managed-runtime.cjs');
  const root = tmp('chipgo-managed-profile-');
  const resources = path.join(root, 'resources');
  const userData = path.join(root, 'profile');
  const source = path.join(resources, 'eda-engine/desktop/eda');
  const originalResources=process.resourcesPath;
  const version = '1.9.4';
  const imageId = 'sha256:' + 'a'.repeat(64);
  const app = {isPackaged:true, getVersion:()=>version, getPath:()=>userData};
  const previous = process.env.EDA_WORKSPACE;
  try {
    delete process.env.EDA_WORKSPACE;
    fs.mkdirSync(path.join(source, 'lvs'), {recursive:true});
    for (const file of require('../../engine/runner/engine-inventory.json')) {
      fs.mkdirSync(path.dirname(path.join(source,file)),{recursive:true});
      fs.writeFileSync(path.join(source, file), 'fixture');
    }
    fs.writeFileSync(path.join(source, 'orfs-lock.json'), JSON.stringify({
      image_id:imageId,
    }));
    const {install,probe}=require('./helpers/managed-engine.cjs');
    const {workspace,engine}=install(resources,userData);
    process.resourcesPath=resources;
    assert.equal(profile.resolveWorkspace({}, app), null);
    markRuntimeReady({userData,version,engine,...probe(imageId)});
    assert.equal(profile.resolveWorkspace({}, app), fs.realpathSync(workspace));
    process.env.EDA_WORKSPACE = path.join(root, 'missing-root');
    assert.equal(profile.resolveWorkspace({workspace}, app), null);
  } finally {
    process.resourcesPath=originalResources;
    if (previous === undefined) delete process.env.EDA_WORKSPACE;
    else process.env.EDA_WORKSPACE=previous;
    rm(root);
  }
});

test('desktop rejects executable layers and resets only plugin changes', t => {
  const data = tmp('private-profile-');
  t.after(() => rm(data));
  const prepare = () => profile.ensureProfile({isPackaged:false}, data);
  const {dshHome, profileDir, nodeModules} = prepare();
  fs.writeFileSync(path.join(data,'settings.json'), '{"model":"saved"}');
  fs.writeFileSync(path.join(dshHome,'saved-session'), 'history');
  const preference = {id:'locale', name:'@deepseek-ai/dsh-client-locale', config:{preference:'zh-CN'}};
  for (const dir of [dshHome, profileDir]) {
    const file = path.join(dir, 'cordis.patch.yml');
    fs.writeFileSync(file, JSON.stringify([preference]));
    prepare();
    const dirty = JSON.stringify([preference, {insert:[{id:'external',name:'file:///unapproved.mjs'}]}]);
    fs.writeFileSync(file, dirty);
    assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
    assert.equal(fs.readFileSync(file,'utf8'),dirty);
    profile.resetPluginConfiguration(data);
    assert.deepEqual(require('yaml').parse(fs.readFileSync(file,'utf8')),[preference]);
    fs.writeFileSync(file,'- id: locale\n  config: { preference: !!js "danger()" }\n');
    assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
    fs.writeFileSync(file, JSON.stringify([preference]));
  }
  const manifest = path.join(profileDir, 'package.json');
  fs.writeFileSync(manifest, '{"dsh":{"profile":{"bundles":["third-party"]}}}');
  assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
  profile.resetPluginConfiguration(data);
  prepare();
  fs.mkdirSync(path.join(nodeModules, 'rogue'));
  assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
  profile.resetPluginConfiguration(data);
  prepare();
  assert.equal(profile.loadPrefs(data).model, 'saved');
  assert.equal(fs.readFileSync(path.join(dshHome,'saved-session'),'utf8'),'history');
});

test('private plugin copies cannot substitute an import behind a valid copy marker', t => {
  const data = tmp('private-plugin-');
  t.after(() => rm(data));
  const prepare = () => profile.ensureProfile({isPackaged:false}, data);
  const {nodeModules} = prepare();
  const entry = path.join(nodeModules, '@agentic-eda/dsh-plugin-eda/host.mjs');
  fs.writeFileSync(entry,'export * from "file:///external.mjs";\n');
  assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
  assert.match(fs.readFileSync(entry,'utf8'), /external/);
  profile.resetPluginConfiguration(data);
  prepare();
  assert.doesNotMatch(fs.readFileSync(entry,'utf8'), /external/);
});

test('desktop refuses packages redirected through a profile scope or a foreign client link', t => {
  const data = tmp('private-scope-');
  t.after(() => rm(data));
  const prepare = () => profile.ensureProfile({isPackaged:false}, data);
  const {nodeModules} = prepare();
  const scope = path.join(nodeModules, '@agentic-eda');
  const outside = path.join(data, 'external');
  fs.mkdirSync(outside);
  const client = path.join(scope, 'dsh-client-ui-eda');
  fs.renameSync(client, path.join(data,'client-backup'));
  fs.symlinkSync(outside, client, 'junction');
  assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
  fs.renameSync(scope, path.join(data,'scope-backup'));
  fs.symlinkSync(outside, scope, 'junction');
  assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('desktop rejects nested plugin composition but retains ordinary preset selection and model names', t => {
  const data = tmp('private-composition-');
  t.after(() => rm(data));
  const prepare = () => profile.ensureProfile({isPackaged:false}, data);
  const {dshHome, profileDir} = prepare();
  const preferences = [
    {id:'agent-preset-registry', config:{default:'standard'}},
    {id:'permission-presets', config:{defaultPreset:'workspace-write'}},
    {id:'agent-default-model', config:{provider:'deepseek-official', model:'deepseek-flash'}},
    {id:'llm-pi-ai',config:{providers:{test:{models:[{id:'insert',name:'plugins',group:'tools'}]}}}},
  ];
  const foreign = [{id:'unapproved',name:'file:///foreign.cjs'}];
  for (const folder of [dshHome,profileDir]) {
    const file = path.join(folder,'cordis.patch.yml');
    for (const row of [
      {id:'preset-standard',config:{id:'standard',plugins:foreign}},
      {id:'typert-loader',config:{packages:['external-package']}},
      {id:'preset-chat',name:'@deepseek-ai/dsh-agent-preset',config:{id:'chat'}},
      {id:'locale',config:{children:[{insert:foreign}]}},
      {id:'locale',config:{nested:{group:true,config:foreign}}},
      {id:'locale',config:{group:foreign}},
      {id:'locale',config:{children:[{name:'cordis:group',config:foreign}]}},
    ]) {
      fs.writeFileSync(file, JSON.stringify([...preferences, row]));
      assert.throws(prepare, {code:'UNAPPROVED_PLUGIN'});
      profile.resetPluginConfiguration(data);
      assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),preferences);
    }
  }
  prepare();
});

test('reset moves unsafe plugin links themselves and never traverses linked profile ancestors', t => {
  const data = tmp('private-reset-links-');
  t.after(() => rm(data));
  const prepare = () => profile.ensureProfile({isPackaged:false}, data);
  const {dshHome, profileDir, nodeModules, patch} = prepare();
  const external = path.join(data, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external,'sentinel'), 'untouched');
  const leaves = [nodeModules, path.join(dshHome,'node_modules'), path.join(profileDir,'package.json'),
    path.join(dshHome,'cordis.patch.yml'), path.join(profileDir,'cordis.patch.yml'), patch];
  for (const [i, leaf] of leaves.entries()) {
    if (fs.existsSync(leaf)) fs.renameSync(leaf,path.join(data,'original-'+i));
    const dir = leaf.endsWith('node_modules');
    try { fs.symlinkSync(dir ? external : path.join(external,'sentinel'), leaf, dir ? 'junction' : 'file'); }
    catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM' && !dir) continue;
      throw error;
    }
    assert.throws(prepare,{code:'UNAPPROVED_PLUGIN'});
    profile.resetPluginConfiguration(data);
    assert.equal(fs.lstatSync(leaf,{throwIfNoEntry:false}),undefined);
    prepare();
  }
  for (const [i,parent] of [profileDir,path.dirname(profileDir),dshHome].entries()) {
    fs.renameSync(parent,path.join(data,'previous-'+i));
    fs.symlinkSync(external,parent,'junction');
    for (const action of [prepare, () => profile.resetPluginConfiguration(data), () => profile.repairStorage(data)]) {
      assert.throws(action,{code:'UNSAFE_PROFILE_ROOT'});
    }
  }
  assert.deepEqual(fs.readdirSync(external),['sentinel']);
  assert.equal(fs.readFileSync(path.join(external,'sentinel'),'utf8'),'untouched');
});

test('managed Host keeps DSH telemetry opt-outs and never broadens a restricted mode', t => {
  const names = ['DSH_TELEMETRY_DISABLED','DSH_TELEMETRY_MODE'];
  const old = names.map(name => process.env[name]);
  t.after(() => names.forEach((name,i) => {
    if (old[i] === undefined) delete process.env[name];
    else process.env[name] = old[i];
  }));
  const env = () => profile.isolatedDshEnv({dshHome:os.tmpdir()});
  process.env.DSH_TELEMETRY_DISABLED = '0'; // DSH treats every non-empty value as an opt-out.
  process.env.DSH_TELEMETRY_MODE = 'PRODUCT';
  assert.equal(env().DSH_TELEMETRY_DISABLED,'1');
  delete process.env.DSH_TELEMETRY_DISABLED;
  for (const [mode,expected] of [['DISABLED','DISABLED'], ['invalid','DISABLED'], ['FEEDBACK_ONLY','FEEDBACK'], ['PRODUCT','PRODUCT']]) {
    process.env.DSH_TELEMETRY_MODE = mode;
    assert.equal(env().DSH_TELEMETRY_MODE,expected);
  }
});

test('personal templates stay in the selected profile and reject invalid or missing entries', t => {
  const {promptTemplates} = require('../src/prompt-templates.cjs');
  const dir = tmp('chipgo-template-');
  t.after(() => rm(dir));
  const put = change => promptTemplates(dir,change);
  const {limits} = put();
  for (const [label, prompt] of [[' ','test'],['two\nlines','test'],['valid',' '],['a'.repeat(limits.label+1),'b'],['a','b'.repeat(limits.prompt+1)]]) {
    assert.equal(put({action:'save',label,prompt}).error,'invalid');
  }
  const first = put({action:'save',label:'  Review  ',prompt:'Review RTL\r\n<keep verbatim>'}).items[0];
  assert.equal(first.label,'Review');
  assert.equal(first.prompt,'Review RTL\n<keep verbatim>');
  assert.equal(put({action:'save',label:'REVIEW',prompt:'duplicate'}).error,'duplicate');
  assert.equal(put({action:'save',id:'rtl',label:'other',prompt:'x'}).error,'missing');
  assert.equal(put({action:'delete',id:'rtl'}).ok,false);
  assert.deepEqual(promptTemplates(path.join(dir,'second')).items,[]);
  assert.deepEqual(put().items,[first]);
  assert.equal(JSON.stringify(profile.publicSettings(profile.loadPrefs(dir),'')).includes(first.prompt),false);
  assert.deepEqual(put({action:'save',...first,prompt:'changed'}).items,[{...first,prompt:'changed'}]);
  assert.deepEqual(put({action:'delete',id:first.id}).items,[]);
  const file = path.join(dir,'prompt-templates.json');
  fs.writeFileSync(file,'malformed');
  assert.equal(put({action:'save',label:'safe',prompt:'partial'}).error,'read');
  assert.equal(fs.readFileSync(file,'utf8'),'malformed');
});
