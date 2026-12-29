require('../src/agent-host.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');

test('an individually valid UI digest cannot be mixed into another set', () => {
  const {matchSet} = require('../src/runtime/compatibility.cjs');
  const components = Object.fromEntries(['shell','runtime','host','client','core','engine']
    .map(id => [id,{version:'1.0.0',size:100,sha256:'a'.repeat(64)}]));
  const a = {id:'A',target:'darwin-arm64',channel:'stable',components,
    protocols:{bridgeApi:1,coreApi:1,runSchema:1,sessionRead:1,sessionWrite:1}};
  const b = structuredClone(a);
  assert.equal(matchSet(a,b),'A');
  b.components.client.sha256 = 'b'.repeat(64);
  assert.throws(() => matchSet(a,b),/INCOMPATIBLE/);
  assert.throws(() => matchSet(a,{...a,target:'linux-x64'}),/INCOMPATIBLE/);
  assert.throws(() => matchSet(a,{...a,channel:'preview'}),/INCOMPATIBLE/);
  assert.throws(() => matchSet(a,{...a,protocols:{...a.protocols,sessionWrite:2}}),/INCOMPATIBLE/);
});

function windowsBundle(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-bundle-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const resources = path.join(root, 'resources');
  const options = {target:'win32-x64', channel:'stable'};
  const file = name => path.join(resources, name);
  function write(name, body) {
    fs.mkdirSync(path.dirname(file(name)), {recursive:true});
    fs.writeFileSync(file(name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  const image = 'sha256:'+'a'.repeat(64);
  const target = {platform:'win32',arch:'x64'};
  write('app.asar','shell');
  write('app.asar.unpacked/plugins/dsh/agent/host.mjs', 'agent');
  write('app.asar.unpacked/node_modules/@chipgo/core/src/index.mjs', 'core');
  write('eda-engine/desktop/eda/engine.py', 'engine');
  write('app.asar.unpacked/desktop/src/host.cjs','host');
  write('app.asar.unpacked/engine/runner/supervisor.mjs','supervisor');
  write('app.asar.unpacked/node_modules/@chipgo/core/package.json',{version:'1.2.3'});
  write('chipgo-workbench/package.json',{version:'0.3.0',chipgo:{bridgeApi:1}});
  write('chipgo-workbench/lib/client.js','client');
  write('host-runtime/runtime.json',{...target,version:'24.24.0',nativeAbi:137});
  write('host-runtime/node.exe','node');
  write('dsh-runtime/receipt.json',{...target,version:'0.4.0-alpha.1',flavor:'adapted'});
  write('dsh-runtime/package.json',{version:'0.4.0-alpha.1'});
  write('dsh-runtime/package-lock.json','{}');
  write('dsh-runtime/node_modules/@deepseek-ai/dsh/package.json',{version:'0.4.0-alpha.1'});
  write('dsh-runtime/node_modules/@deepseek-ai/cordis/package.json',{version:'4.2.2-alpha.4'});
  const helper = 'dsh-runtime/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64/dsh-cua-windows.exe';
  write(helper,'helper');
  write('eda-engine/desktop/eda/platforms/test/lock.json','{}');
  write('eda-engine/desktop/eda/orfs-lock.json',{image_id:image});
  write('eda-setup/engine-release.json',{version:'1.0.0',imageId:image});
  write('eda-setup/toolchain-linux-x64.json','{}');
  write('eda-setup/chipgo-manuals.json',{toolchain:{image_id:image}});
  return {root, resources, options, target, file, write, helper, image};
}

function testKeyring() {
  const keys = new Map();
  return {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value) {
      const token = crypto.randomBytes(32);
      keys.set(token.toString('hex'), value);
      return token;
    },
    async decryptStringAsync(token) {
      return {result: keys.get(token.toString('hex'))};
    },
  };
}

test('startup checkpoint requires secure storage, an intact record and an active, unchanged set', async t => {
  const {buildComponentSet} = await import('../scripts/build-component-set.mjs');
  const {openComponents} = require('../src/runtime/component-startup.cjs');
  const {root, resources, options, file, helper, write} = windowsBundle(t);
  const userData = path.join(root, 'profile');
  const record = path.join(userData, 'component-checkpoint.json');
  const storage = testKeyring();
  const modes = [];
  const start = (keyring = storage) => openComponents({...options, resources, userData}, {
    storage: keyring, onVerified: (_ms, mode) => modes.push(mode),
  });
  async function check(mode, keyring) {
    const instance = await start(keyring);
    await instance.close();
    assert.equal(modes.at(-1), mode);
  }
  write('dsh-runtime/preload.zst', 'preload');
  const approved = buildComponentSet(resources, options);
  await check('full');
  write(helper.replace(/\.exe$/, '.log'), 'diagnostic output');
  await check('metadata');
  const original = JSON.parse(fs.readFileSync(record, 'utf8'));
  fs.writeFileSync(record, JSON.stringify({...original, fingerprint: '1'.repeat(64)}));
  await check('full');
  fs.writeFileSync(record, '{');
  await check('full');
  await check('full', null);
  await check('full', {...storage, isAsyncEncryptionAvailable: async () => false});
  await check('metadata');
  fs.copyFileSync(path.join(userData, 'activation.json'), path.join(userData, 'activation.journal'));
  await check('full');
  const before = fs.statSync(file(helper));
  write(helper, 'broken');
  fs.utimesSync(file(helper), before.atime, before.mtime);
  await assert.rejects(start(), /INCOMPATIBLE id/);
  write(helper, 'helper');
  await check('full');
  const alias = path.join(root, 'linked-helper');
  fs.linkSync(file(helper), alias);
  await assert.rejects(start(), /INCOMPATIBLE/);
  fs.unlinkSync(alias);
  write('dsh-runtime/extra.js', 'unknown');
  await assert.rejects(start(), /INCOMPATIBLE id/);
  fs.unlinkSync(file('dsh-runtime/extra.js'));
  fs.unlinkSync(file('dsh-runtime/preload.zst'));
  await assert.rejects(start(), /INCOMPATIBLE id/);
  write('dsh-runtime/preload.zst', 'changed');
  await assert.rejects(start(), /INCOMPATIBLE id/);
  fs.unlinkSync(file(helper.replace(/\.exe$/, '.log')));
  const next = buildComponentSet(resources, {...options, sequence: approved.sequence + 1});
  const trial = await start();
  try {
    assert.equal(trial.trial, true);
    assert.equal(modes.at(-1), 'full');
    assert.equal(JSON.parse(fs.readFileSync(record)).id, approved.id);
    await assert.rejects(trial.prepareEngine(), /Incomplete ChipGO Python runtime/);
    await trial.commit();
    assert.equal(JSON.parse(fs.readFileSync(record)).id, next.id);
  } finally {
    await trial.close();
  }
  await check('metadata');
});

test('startup metadata path avoids opening arbitrary dependencies and still hashes the launcher and preload', async t => {
  const {buildComponentSet} = await import('../scripts/build-component-set.mjs');
  const {verifyStartupSet} = require('../src/runtime/compatibility.cjs');
  const {resources, options, helper, write} = windowsBundle(t);
  const entry = 'app.asar.unpacked/desktop/src/runtime/bindings.cjs';
  write(entry, 'entry');
  write('dsh-runtime/preload.zst', 'preload');
  const approved = buildComponentSet(resources, options);
  let checkpoint;
  await verifyStartupSet(resources, options, () => {}, {
    onMeasured: (mode, fingerprint) => { checkpoint = {...approved, fingerprint}; },
  });
  const opens = t.mock.method(fs, 'openSync');
  let mode;
  await verifyStartupSet(resources, options, () => {}, {
    checkpoint, onMeasured: value => { mode = value; },
  });
  assert.equal(mode, 'metadata');
  const paths = opens.mock.calls.map(call => path.relative(resources, call.arguments[0]).split(path.sep).join('/'));
  assert.ok(paths.includes(entry));
  assert.ok(paths.includes('dsh-runtime/preload.zst'));
  assert.ok(!paths.includes(helper));
});

test('background startup verifies every file, retains the activation lock and rejects changed bytes', async t => {
  const {buildComponentSet} = await import('../scripts/build-component-set.mjs');
  const {openComponents} = require('../src/runtime/component-startup.cjs');
  const {root, resources, options, file, write, helper} = windowsBundle(t);
  const userData = path.join(root, 'profile');
  const start = callbacks => openComponents({...options, resources, userData}, callbacks);
  for (let i = 0; i < 32; i++) write('dsh-runtime/file-' + i, String(i));
  write('dsh-runtime/large', 'x'.repeat(600000));
  const approved = buildComponentSet(resources, options);
  write(helper.replace(/\.exe$/, '.log'), 'runtime output');
  let ticking = false;
  const progress = [];
  setImmediate(() => { ticking = true; });
  const instance = await start({onProgress: item => progress.push({...item, ticking})});
  try {
    assert.equal(instance.id, approved.id);
    assert.equal(instance.trial, false);
    assert.equal(progress[0].done, 0);
    assert.ok(progress[0].ticking);
    assert.ok(progress[0].total > 32);
    assert.equal(progress.at(-1).done, progress[0].total);
    await assert.rejects(start(), /ACTIVATION_LOCKED/);
  } finally {
    await instance.close();
  }
  write(helper, 'broken');
  await assert.rejects(start(), /INCOMPATIBLE id/);
  write(helper, 'helper');
  fs.unlinkSync(file(helper.replace(/\.exe$/, '.log')));
  write('app.asar', 'new shell');
  const next = buildComponentSet(resources, {...options, sequence:approved.sequence + 1});
  const trial = await start();
  try {
    assert.equal(trial.id, next.id);
    assert.ok(trial.trial);
    assert.equal(trial.status().restart, true);
    await trial.commit();
    assert.equal(trial.trial, false);
    assert.equal(trial.status().restart, false);
  } finally {
    await trial.close();
  }
  write('app.asar', 'bad release');
  buildComponentSet(resources, {...options, sequence:next.sequence + 1});
  const failed = await start();
  try {
    await failed.fail();
    assert.equal(failed.trial, false);
  } finally {
    await failed.close();
  }
  await assert.rejects(start(), /COMPONENT_REJECTED/);
});

test('installer manifest measures all six components and rejects changes after first launch', async t => {
  const {buildComponentSet} = await import('../scripts/build-component-set.mjs');
  const {verifyBundledSet, digestComponent} = require('../src/runtime/compatibility.cjs');
  const {root, resources, options, target, file, write, helper, image} = windowsBundle(t);
  const manifest = buildComponentSet(resources,options);
  const verify = () => verifyBundledSet(resources,options);
  assert.deepEqual(verify(),manifest);
  assert.equal(manifest.components.core.version,'1.2.3');
  assert.equal(manifest.components.runtime.cordis,'4.2.2-alpha.4');
  assert.equal(manifest.components.runtime.nativeAbi,137);
  assert.equal(manifest.components.engine.imageId,image);
  assert.equal(manifest.components.shell.size,5);
  const {drill, requiredChecks} = await import('../scripts/qualify-components.mjs');
  const {changedDigests, trials} = drill(resources, manifest);
  const names = ['client','core','engine','host','runtime'];
  assert.deepEqual(Object.keys(trials).sort(), names);
  assert.equal(new Set(Object.values(trials).map(row=>row.id)).size, names.length);
  for (const name of names) {
    assert.ok(requiredChecks.includes(name + 'Only'));
    assert.notEqual(changedDigests[name], manifest.components[name].sha256);
    assert.equal(trials[name].failedTrial, 'restored');
    assert.equal(trials[name].committedTrial, 'rolled-back');
  }
  assert.deepEqual(verify(),manifest);
  const staged = path.join(root,'client');
  fs.cpSync(file('chipgo-workbench'),path.join(staged,'chipgo-workbench'),{recursive:true});
  const client = digestComponent(staged,options);
  assert.deepEqual(client.files,['chipgo-workbench/lib/client.js','chipgo-workbench/package.json']);
  assert.equal(client.sha256,manifest.components.client.sha256);
  assert.equal(client.size,manifest.components.client.size);
  fs.writeFileSync(path.join(root,'first-launch.log'),'outside resources');
  assert.deepEqual(verify(),manifest);
  for (const patch of [{channel:'preview'},{target:'linux-x64'}])
    assert.throws(() => verifyBundledSet(resources,{...options,...patch}),/INCOMPATIBLE/);
  for (const patch of [{schema:2},{sequence:0},{id:'../a'},{id:'a'.repeat(64)},
    {url:'https://example.test'},
    {expiresAt:'2000-01-01T00:00:00.000Z'},{protocols:{...manifest.protocols,bridgeApi:2}}]) {
    write('component-set.json',{...manifest,...patch});
    assert.throws(verify,/INCOMPATIBLE/);
  }
  write('component-set.json',manifest);
  for (const name of ['extra.js','dsh-runtime/new.js','app.asar.unpacked/extra.js','dsh-runtime/activity.LOG']) {
    write(name,'unexpected');
    assert.throws(verify,/INCOMPATIBLE/);
    fs.unlinkSync(file(name));
  }
  // The native helper writes this diagnostic beside its executable after the
  // first window opens. It must never be a packaged or downloadable component.
  const log = helper.replace(/\.exe$/, '.log');
  write(log, 'Startup PID=1234');
  assert.deepEqual(verify(), manifest);
  fs.appendFileSync(file(log), '\nStartup PID=1235');
  assert.deepEqual(verify(), manifest);
  assert.throws(() => buildComponentSet(resources, options), /INCOMPATIBLE/);
  for (const name of [log + '.js', log.replace('windows.log', 'other.log'), log.replace('win-x64', 'x64')]) {
    write(name, 'unexpected');
    assert.throws(verify, /INCOMPATIBLE/, name);
    fs.unlinkSync(file(name));
  }
  for (const name of ['chipgo-workbench/lib/client.js', helper, 'app.asar', 'eda-setup/toolchain-linux-x64.json']) {
    const before = fs.readFileSync(file(name));
    write(name,'x'.repeat(before.length));
    assert.throws(verify,/INCOMPATIBLE/,name);
    fs.unlinkSync(file(name));
    assert.throws(verify,/INCOMPATIBLE/,name);
    fs.writeFileSync(file(name),before);
  }
  assert.deepEqual(verify(),manifest);
  fs.unlinkSync(file(log));
  fs.linkSync(file(helper), file(log));
  assert.throws(verify, /INCOMPATIBLE/);
  fs.unlinkSync(file(log));
  if (process.platform !== 'win32') {
    fs.symlinkSync(file(helper), file(log));
    assert.throws(verify, /INCOMPATIBLE/);
    fs.unlinkSync(file(log));
  }
  assert.deepEqual(verify(), manifest);
  // Rebuilding just one component never changes the measured identities of its peers.
  for (const [component,name] of [['client','chipgo-workbench/lib/client.js'],
    ['runtime',helper],['engine','eda-engine/desktop/eda/platforms/test/lock.json']]) {
    const before = fs.readFileSync(file(name));
    write(name,'changed');
    if (component !== 'runtime') {
      assert.throws(() => buildComponentSet(resources,{...options,finalizing:'runtime'}),/INCOMPATIBLE/);
    }
    const updated = buildComponentSet(resources,{...options,finalizing:component === 'client' ? undefined : component});
    assert.notEqual(updated.id,manifest.id);
    assert.deepEqual(verify(),updated);
    const changed = Object.keys(updated.components).filter(id =>
      manifest.components[id].sha256 !== updated.components[id].sha256);
    assert.deepEqual(changed,[component]);
    fs.writeFileSync(file(name),before);
    assert.equal(buildComponentSet(resources,options).id,manifest.id);
  }
  write('host-runtime/runtime.json',{...target,version:'24.24.0',nativeAbi:120});
  assert.throws(() => buildComponentSet(resources,options),/INCOMPATIBLE/);
  write('host-runtime/runtime.json',{...target,version:'24.24.0',nativeAbi:137});
  fs.symlinkSync(staged,file('chipgo-workbench/escape'),'junction');
  assert.throws(verify,/INCOMPATIBLE/);
});

test('component digest binds names, lengths and permissions independently of the staging directory', () => {
  const {digestComponent} = require('../src/runtime/compatibility.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-digest-'));
  try {
    const first = path.join(root,'a'), second = path.join(root,'b');
    const digest = () => digestComponent(root,{target:'linux-x64'}).sha256;
    fs.writeFileSync(first,'ab');
    fs.writeFileSync(second,'c');
    const original = digest();
    fs.writeFileSync(first,'a');
    fs.writeFileSync(second,'bc');
    assert.notEqual(digest(),original);
    fs.writeFileSync(first,'ab');
    fs.writeFileSync(second,'c');
    assert.equal(digest(),original);
    fs.renameSync(first,path.join(root,'z'));
    assert.notEqual(digest(),original);
    if (process.platform !== 'win32') {
      fs.renameSync(path.join(root,'z'),first);
      fs.chmodSync(first,0o755);
      assert.notEqual(digest(),original);
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('staging filters runtime logs while preserving native Windows executables', async t => {
  const {filterRuntimeFiles, verifyWindowsHelper} = await import('../scripts/stage-dsh-runtime.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-dsh-files-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const bin = path.join(root,'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64');
  fs.mkdirSync(bin,{recursive:true});
  for (const suffix of ['.log','.LOG','.exe']) fs.writeFileSync(path.join(bin,'dsh-cua-windows'+suffix),'fixture');
  for (const target of ['darwin-arm64','win32-x64']) {
    const dir = path.join(root,'node_modules/node-pty/prebuilds',target);
    fs.mkdirSync(dir,{recursive:true});
    for (const file of ['pty.node','index.d.ts','index.js.map','index.pdb'])
      fs.writeFileSync(path.join(dir,file),'test');
  }
  filterRuntimeFiles(root,'darwin','arm64');
  const prebuilds = path.join(root,'node_modules/node-pty/prebuilds');
  assert.deepEqual(fs.readdirSync(path.join(prebuilds,'darwin-arm64')),['pty.node']);
  assert.deepEqual(fs.readdirSync(path.join(prebuilds,'win32-x64')),[]);
  assert.deepEqual(fs.readdirSync(bin),['dsh-cua-windows.exe']);
  verifyWindowsHelper(root, 'x64');
  assert.throws(() => verifyWindowsHelper(root, 'arm64'), /Missing Windows DSH helper/);
  fs.truncateSync(path.join(bin, 'dsh-cua-windows.exe'));
  assert.throws(() => verifyWindowsHelper(root, 'x64'), /Missing Windows DSH helper/);
});

test('NSIS includes its original elevation helper before the immutable resource inventory', async t => {
  const {stageInstallerHelper} = require('../scripts/stage-desktop.cjs');
  const {componentOwner} = require('../src/runtime/compatibility.cjs');
  const {build} = require('../package.json');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-installer-helper-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const source = path.join(dir,'original.exe');
  fs.writeFileSync(source,'official helper fixture');
  t.mock.method(require('app-builder-lib/out/toolsets/windows'),'getNsisElevatePath', async () => source);
  assert.equal(build.nsis.packElevateHelper,false);
  const context = {electronPlatformName:'win32',targets:[{name:'nsis',options:build.nsis}],
    packager:{config:build,platformSpecificBuildOptions:build.win}};
  await stageInstallerHelper(dir,context);
  assert.equal(fs.readFileSync(path.join(dir,'elevate.exe'),'utf8'),'official helper fixture');
  assert.equal(componentOwner('elevate.exe','win32-x64'),'shell');
  assert.throws(() => componentOwner('elevate.exe','darwin-arm64'), /INCOMPATIBLE/);
  const installer = fs.readFileSync(path.join(__dirname,'../build/installer.nsh'),'utf8');
  assert.doesNotMatch(installer,/FileOpen [^\n]*resources\\eda-setup/);
});

test('the managed CLI has its own production lock and ships outside the shell', () => {
  const pkg = require('../runtime/dsh/package.json');
  const lock = require('../runtime/dsh/package-lock.json');
  const shell = require('../package.json');
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/cordis-plugin-timer', 'node-pty']) {
    assert.ok(pkg.dependencies[name]);
    assert.equal(lock.packages['node_modules/' + name].version, pkg.dependencies[name]);
    assert.equal(shell.dependencies[name], undefined);
    assert.equal(shell.devDependencies[name], pkg.dependencies[name]);
  }
  for (const name of ['electron', 'electron-builder', '@chipgo/core', '@playwright/test'])
    assert.equal(lock.packages['node_modules/' + name], undefined);
  assert.ok(shell.build.extraResources.some(r => r.from === '.runtime/pack/dsh-runtime' && r.to === 'dsh-runtime'));
  assert.ok(shell.build.extraResources.some(r => r.from === '.runtime/chipgo-workbench' && r.to === 'chipgo-workbench'));
  assert.equal(shell.build.afterPack, './scripts/stage-desktop.cjs');
  assert.equal(shell.devDependencies.diff, undefined);
});

test('staged Host shares the CLI service objects and leaves development DSH clean', async () => {
  const {verifyRuntime, verifyBindings} = await import('../scripts/stage-dsh-runtime.mjs');
  const {report} = await import('../scripts/harness-report.mjs');
  const desktop = path.resolve(__dirname, '..');
  const root = path.join(desktop, '.runtime/dsh-runtime');
  const {files, adapters} = report(desktop);
  assert.deepEqual(adapters.source, files);
  verifyRuntime(root);
  verifyBindings(root, desktop, process.execPath);
});

test('the workbench ships a standalone, versioned plugin without development files', async () => {
  const {verifyWorkbench} = await import('../scripts/stage-workbench.mjs');
  const root = path.resolve(__dirname, '../.runtime/chipgo-workbench');
  verifyWorkbench(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './client']);
  for (const entry of Object.values(manifest.exports)) assert.ok(fs.statSync(path.join(root, entry)).isFile());
});

test('Harness verification rejects stale and incompatible runtime dependencies', async t => {
  const {verifyHarnessTree} = await import('../scripts/harness-lock.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-harness-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const harness = '@deepseek-ai/dsh', cordis = '@deepseek-ai/cordis-plugin-group';
  const pins = require('../runtime/dsh/package.json').dependencies;
  const manifest = {dependencies:{[harness]:pins[harness], [cordis]:pins[cordis]}};
  const tree = {'':manifest};
  const put = (name,version) => {
    const dir = path.join(root,'node_modules',name);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name,version}));
  };
  for (const [name,version] of Object.entries(manifest.dependencies)) {
    tree['node_modules/'+name] = {version,integrity:'test'};
    put(name,version);
  }
  const check = () => verifyHarnessTree(root,manifest,{packages:tree},{production:true});
  const pkg = tree['node_modules/'+harness];
  pkg.peerDependencies = {[cordis]:pins[cordis]};
  assert.equal(check(),1);
  tree['node_modules/transitive'] = {version:'1.0.0',resolved:'transitive/-/transitive-0.9.0.tgz'};
  assert.throws(check,/Tarball version differs/);
  delete tree['node_modules/transitive'];
  pkg.peerDependencies[cordis] = '<0.0.0';
  assert.throws(check,/requires @deepseek-ai\/cordis/);
  pkg.peerDependencies[cordis] = pins[cordis];
  put(harness,'0.0.0');
  assert.throws(check,/Unexpected installed/);
  fs.unlinkSync(path.join(root,'node_modules',harness,'package.json'));
  assert.throws(check,/Missing required/);
  put(harness,pins[harness]);
  tree['node_modules/nested/node_modules/'+cordis] = tree['node_modules/'+cordis];
  assert.throws(check,/Unexpected lock entry/);
});

test('NSIS header and sidebar match the current ChipGO vector masters', async () => {
  const {installerArtwork} = await import('../scripts/installer-artwork.mjs');
  const artwork = await installerArtwork();
  for (const [name, width, height] of [['installerHeader.bmp', 150, 57], ['installerSidebar.bmp', 164, 314]]) {
    const file = fs.readFileSync(path.join(__dirname, '..', 'build', name));
    assert.equal(file.toString('ascii', 0, 2), 'BM');
    assert.equal(file.readUInt32LE(18), width);
    assert.equal(file.readUInt32LE(22), height);
    assert.equal(file.readUInt16LE(28), 24);
    // The checked-in bitmaps are generated on Windows. Other SVG renderers
    // may differ slightly at antialiased edges.
    if (process.platform === 'win32') {
      assert.ok(file.equals(artwork[name]), name + ' is stale. Run npm run build:icons on Windows.');
    }
  }
});

test('engine staging includes the SRAM LVS runtime files', async (t) => {
  const stageEngine = require('../scripts/stage-eda-engine.cjs');
  const projectDir = path.resolve(__dirname, '..');
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-sram-engine-'));
  t.after(() => fs.rmSync(appOutDir, {recursive:true, force:true}));
  fs.mkdirSync(path.join(appOutDir,'eda-setup'));
  fs.copyFileSync(path.resolve(projectDir,'../toolchain/manifests/toolchain-linux-x64.json'),
    path.join(appOutDir,'eda-setup/toolchain-linux-x64.json'));
  await stageEngine({appOutDir, packager:{projectDir, getResourcesDir: (output) => output}});

  const engine = path.join(appOutDir, 'eda-engine', 'desktop', 'eda');
  const required = [
    'lvs_sram.py',
    'lvs/normalize_chip_sram.py',
    'lvs/sram_comparison.rb',
    'lvs/sram_topology.py',
  ];
  assert.deepEqual(required.filter((name) => !fs.existsSync(path.join(engine, name))), []);
});

test('publisher signatures bind package name, size, hash and version before update launch',()=>{
  const integrity=require('../src/update-integrity.cjs');
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519');
  const asset={name:'ChipGO-1.1.0.exe',size:100,sha256:'a'.repeat(64)};
  const payload=integrity.payload({schemaVersion:1,version:'1.1.0',assets:[asset]});
  const manifest={...payload,signature:crypto.sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  const candidate={...asset,version:'1.1.0',integrity:manifest};
  assert.deepEqual(integrity.verifyAsset(candidate,publicKey),asset);
  for(const patch of [{size:99},{sha256:'b'.repeat(64)},{version:'2.0.0'},{name:'ChipGO-2.0.0.exe'},{integrity:{...manifest,signature:'AAAA'}}])assert.throws(()=>integrity.verifyAsset({...candidate,...patch},publicKey));
  const release={version:'1.1.0',assets:{windows:[{...asset}],macos:[{...asset,name:'missing.zip'}]}};
  assert.throws(()=>integrity.bindRelease(release,manifest,publicKey));
  assert.equal(release.assets.windows[0].integrity,undefined);
  assert.throws(()=>integrity.verifyManifest(manifest,crypto.generateKeyPairSync('ed25519').publicKey));
});

test('public one-line downloads require a signed stable installer for exactly the requested platform', async () => {
  const {stableInstaller} = await import('../scripts/download-stable.mjs');
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const asset = {name:'ChipGO-2.0.1-linux-x64-online.deb', size:100, sha256:'a'.repeat(64)};
  const payload = {schemaVersion:2, channel:'public', version:'2.0.1', assets:[asset]};
  const manifest = {...payload,signature:crypto.sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  assert.deepEqual(stableInstaller(manifest,'2.0.1','linux-x64',publicKey),asset);
  const {bindSetupRelease} = require('../src/update-integrity.cjs');
  const release = {version:'2.0.1',assets:{windows:[],macos:[],linux:[asset]}};
  assert.equal(bindSetupRelease(release,manifest,publicKey),release);
  assert.throws(() => bindSetupRelease({...release,assets:{...release.assets,linux:[{...asset,size:101}]}},manifest,publicKey), /does not match/);
  assert.throws(() => stableInstaller(manifest,'2.0.1','windows-x64',publicKey), /requested installer/);
  assert.throws(() => stableInstaller({...manifest,assets:[{...asset,size:101}]},'2.0.1','linux-x64',publicKey), /signed setup release/);
});

test('Linux setup builds and qualification accept only the supported Ubuntu release', async t => {
  const {requireUbuntuSetupHost} = await import('../scripts/verify-setup-release.mjs');
  let osRelease = 'ID=ubuntu\nVERSION_ID="26.04"\n';
  t.mock.method(require('node:fs/promises'),'readFile', async file => {
    assert.equal(file,'/etc/os-release');
    return osRelease;
  });
  await requireUbuntuSetupHost();
  osRelease = 'ID=ubuntu\nVERSION_ID="22.04"\n';
  await assert.rejects(requireUbuntuSetupHost(), /require Ubuntu 26\.04/);
  osRelease = 'ID=debian\nID_LIKE=ubuntu\nVERSION_ID="26.04"\n';
  await assert.rejects(requireUbuntuSetupHost(), /require Ubuntu 26\.04/);
});

test('Mach-O validation distinguishes Windows/Linux, thin targets and universal binaries', () => {
  const {machoArchitectures} = require('../scripts/macho.cjs');
  const thin = Buffer.alloc(32);thin.writeUInt32BE(0xcffaedfe);thin.writeUInt32LE(0x0100000c,4);
  assert.deepEqual(machoArchitectures(thin),['arm64']);
  thin.writeUInt32LE(0x01000007,4);assert.deepEqual(machoArchitectures(thin),['x64']);
  assert.deepEqual(machoArchitectures(Buffer.from('MZwindowsbinary')),[]);
  assert.deepEqual(machoArchitectures(Buffer.from('\x7fELFlinuxbinary')),[]);
  const fat = Buffer.alloc(48);fat.writeUInt32BE(0xcafebabe);fat.writeUInt32BE(2,4);fat.writeUInt32BE(0x01000007,8);fat.writeUInt32BE(0x0100000c,28);
  assert.deepEqual(machoArchitectures(fat),['x64','arm64']);
  assert.deepEqual(machoArchitectures(fat.subarray(0,20)),[]);
});

test('packaging excludes runtime logs without removing native helpers', () => {
  const config = require('../package.json').build;
  const {getNodeModuleFileMatcher} = require('app-builder-lib/out/fileMatcher');
  const {included} = require('../src/runtime/runtime-files.cjs');
  const root = path.resolve(__dirname, '..');
  const accept = getNodeModuleFileMatcher(root, root, value => value, config.win,
    {config, debugLogger: {isEnabled: false}}).createFilter();
  const helper = 'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64/dsh-cua-windows';
  for (const [suffix, expected] of [['.log', false], ['.exe', true]]) {
    const name = helper + suffix;
    assert.equal(accept(path.join(root, name), {isDirectory: () => false}), expected);
    assert.equal(included(name), expected);
  }
});

test('packaged supervisor entries stay in app.asar.unpacked', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const files = packageJson.build?.extraResources || [];
  const unpack = packageJson.build?.asarUnpack || [];
  assert.ok(files.some(set => set.from === '..' && set.to === 'app.asar.unpacked' &&
    ['desktop/src/**/*', 'engine/runner/**/*', 'plugins/dsh/agent/src/**/*'].every(f => set.filter.includes(f))));
  assert.ok(unpack.includes('node_modules/**/*'));
  const verifier = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'verify-package.mjs'), 'utf8');
  assert.match(verifier, /desktop\/src\/main\.cjs/);
  assert.match(verifier, /desktop\/src\/host-bootstrap\.cjs/);
});

test('native host runtime staging can reuse a validated cached Node license offline', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'stage-host-runtime.cjs'), 'utf8');
  assert.match(source, /cachedLicense/);
  assert.match(source, /fs\.existsSync\(cachedLicense\)/);
});


test('Host fingerprint covers admission modules and is independent of directory location', async t => {
  const {hostFingerprint} = await import('../../plugins/dsh/agent/src/host-fingerprint.mjs');
  const os = require('node:os');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-host-fingerprint-'));
  t.after(() => fs.rmSync(parent, {recursive:true, force:true}));
  const source = path.resolve(__dirname, '../..');
  for (const file of ['plugins/dsh/agent', 'engine/runner', 'core/src', 'core/package.json', 'plugins/dsh/shared',
    'desktop/src/setup', 'desktop/src/runtime/trial-gate.cjs', 'desktop/src/runtime/runtime-gate.cjs',
    'engine/chipgo_engine/docker-identities.json',
    'desktop/src/manual-library.cjs', 'desktop/src/agent-host.cjs', 'desktop/src/host-bootstrap.cjs',
    'desktop/src/session-store.cjs', 'engine/chipgo_engine/simulation-protocol.json', 'engine/chipgo_engine/flow-stages.json', 'engine/chipgo_engine/flow-providers.json',
    'engine/chipgo_engine/implementation-parameters.json', 'engine/chipgo_engine/orfs-lock.json', 'engine/chipgo_engine/platforms']) {
    fs.mkdirSync(path.dirname(path.join(parent, file)), {recursive:true});
    fs.cpSync(path.join(source, file), path.join(parent, file), {recursive:true});
  }
  const original = hostFingerprint();
  assert.equal(hostFingerprint(parent), original);
  fs.appendFileSync(path.join(parent, 'plugins/dsh/shared/appearance.cjs'), '\n');
  assert.equal(hostFingerprint(parent), original);
  const scope = path.join(parent, 'node_modules/@chipgo');
  fs.mkdirSync(scope, {recursive: true});
  fs.renameSync(path.join(parent, 'core'), path.join(scope, 'core'));
  assert.equal(hostFingerprint(parent), original);
  for (const name of ['plugins/dsh/agent/src/tool-registration.mjs', 'engine/runner/docker-command.cjs', 'desktop/src/runtime/trial-gate.cjs',
      'engine/runner/image-identity.cjs', 'plugins/dsh/shared/project-files.cjs', 'engine/chipgo_engine/docker-identities.json']) {
    const target = path.join(parent, name);
    fs.appendFileSync(target, '\n');
    assert.notEqual(hostFingerprint(parent), original, name);
    fs.copyFileSync(path.join(source, name), target);
  }
});

test('the public series authenticates all three installers independently of the application version', async () => {
  const {generateKeyPairSync,sign} = require('node:crypto');
  const {verifySetupAsset,bindSetupRelease} = require('../src/update-integrity.cjs');
  const {stableInstaller} = await import('../scripts/download-stable.mjs');
  const {isNewerVersion,parseRelease} = await import('../../plugins/dsh/workbench/src/update-core.mjs');
  const {setupBuildSelection,validSetupQualificationRun} = await import('../scripts/verify-setup-release.mjs');
  const {setupInstallerName,NATIVE_SETUP_TARGETS,NATIVE_SETUP_SCHEMA} = await import('../../plugins/dsh/shared/setup-release-contract.mjs');
  const version = '0.0.2';
  assert.equal(isNewerVersion(version,'0.0.1'),true);
  assert.equal(isNewerVersion('0.0.1','1.10.15'),false);
  assert.deepEqual(setupBuildSelection('0.0.1',false,NATIVE_SETUP_SCHEMA),{targets:NATIVE_SETUP_TARGETS,modes:['online']});
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const assets = NATIVE_SETUP_TARGETS.map(target => ({
    name:setupInstallerName(version,target,'online',NATIVE_SETUP_SCHEMA),size:100,sha256:'a'.repeat(64),
  }));
  const payload = {schemaVersion:NATIVE_SETUP_SCHEMA,channel:'public',version,targets:NATIVE_SETUP_TARGETS,modes:['online'],assets};
  const manifest = {...payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  const root = 'https://github.com/TileChips/ChipGO/releases/';
  const release = parseRelease({tag_name:'v'+version,html_url:root+'tag/v'+version,
    body:'Update notes\n<!-- chipgo-release-schema:3 -->',
    assets:assets.map(asset => ({...asset,browser_download_url:root+'download/v'+version+'/'+asset.name})),
  });
  assert.equal(release.notes,'Update notes');
  bindSetupRelease(release,manifest,publicKey);
  const renamed = {...assets[0], name:'Other-' + version + '-windows-x64-online.exe'};
  const foreign = {...payload, assets:[renamed]};
  const integrity = {...foreign, signature:sign(null,Buffer.from(JSON.stringify(foreign)),privateKey).toString('base64')};
  assert.throws(() => verifySetupAsset({...renamed,version,integrity},publicKey,'windows-x64'), /signed release/);
  assert.throws(() => stableInstaller(integrity,version,'windows-x64',publicKey), /requested installer/);
  const other = {...payload,channel:'private'};
  const privateManifest = {...other,signature:sign(null,Buffer.from(JSON.stringify(other)),privateKey).toString('base64')};
  assert.throws(()=>bindSetupRelease(release,privateManifest,publicKey),/signature/);
  assert.throws(()=>stableInstaller(privateManifest,version,NATIVE_SETUP_TARGETS[0],publicKey),/signed setup/);
  assert.throws(()=>bindSetupRelease(release,{...privateManifest,channel:'public'},publicKey),/signature/);
  assert.throws(()=>bindSetupRelease(release,manifest,publicKey,'private'),/signature/);
  for (const [index,target] of NATIVE_SETUP_TARGETS.entries()) {
    const [candidate] = release.assets[target.split('-')[0]];
    assert.deepEqual(stableInstaller(manifest,version,target,publicKey),assets[index]);
    assert.deepEqual(verifySetupAsset({...candidate,version},publicKey,target),assets[index]);
    assert.throws(() => verifySetupAsset({...candidate,version,sha256:'b'.repeat(64)},publicKey,target),/signed release/);
  }
  assert.throws(() => bindSetupRelease(release,{...manifest,version:'0.0.1'},publicKey),/signature/);
  const artifact = {sha256:'a'.repeat(64)};
  const run = {channel:"public",cleanDevice:true,defaultSystemPolicy:true,verifiedPayloadCache:false,network:'connected',
    hostReady:true,workbenchReady:true,installerSha256:artifact.sha256,toolchainManifestSha256:artifact.sha256,
    verdict:{passed:true,verifierExit:0,drcPassed:true,lvsPassed:true,gdsSha256:artifact.sha256,reportSha256:artifact.sha256}};
  const options = {installer:artifact,manifestFile:artifact,mode:'online',schemaVersion:NATIVE_SETUP_SCHEMA};
  assert.equal(validSetupQualificationRun(run,{...options,version:'0.0.1'}),true);
  assert.equal(validSetupQualificationRun(run,{...options,version:'0.0.2'}),false);
  assert.equal(validSetupQualificationRun({...run,verifiedPayloadCache:true},{...options,version:'0.0.1'}),false);
});

test('the one-line downloader executes through a symlinked temporary directory', t => {
  const {execFileSync} = require('node:child_process');
  const {pathToFileURL} = require('node:url');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-download-entry-'));
  t.after(() => fs.rmSync(root,{force:true,recursive:true}));
  const destination = path.join(root,'real');
  const alias = path.join(root,'alias');
  fs.mkdirSync(destination);
  fs.symlinkSync(destination,alias,'junction');
  fs.copyFileSync(path.join(__dirname,'../scripts/download-stable.mjs'),path.join(destination,'download.mjs'));
  const preload = path.join(destination,'preload.mjs');
  fs.writeFileSync(preload,"globalThis.fetch = async () => { throw Error('Executed downloader CLI'); };\n");
  assert.throws(() => execFileSync(process.execPath,
    ['--import',pathToFileURL(preload).href,path.join(alias,'download.mjs'),'macos-arm64',root],
    {stdio:'pipe'}),
  error => error.status === 1 && String(error.stderr).includes('Executed downloader CLI'));
});

test('release policy rejects a private marker or incorrect default repository in a public package', async t => {
  const {verifyDistribution}=await import('../scripts/verify-distribution.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-dist-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'app.asar.unpacked/desktop/harness/repositories.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const repos=require('../harness/repositories.json');
  fs.writeFileSync(file,JSON.stringify(repos));
  assert.equal(verifyDistribution(root,false).updates,repos.publicRelease);
  assert.throws(()=>verifyDistribution(root,true),/channel/);
  fs.mkdirSync(path.join(root,'eda-setup'));
  fs.writeFileSync(path.join(root,'eda-setup/private-collaborators.txt'),'1\n');
  assert.throws(()=>verifyDistribution(root,false),/channel/);
  if (repos.privateDevelopment) assert.equal(verifyDistribution(root,true).toolchain,repos.toolchainTesting);
  else assert.throws(()=>verifyDistribution(root,true),/separate repository/);
  fs.writeFileSync(file,JSON.stringify({...repos,privateDevelopment:repos.publicRelease}));
  assert.throws(()=>verifyDistribution(root,true),/repository/);
});

test('both READMEs use main for the one-line installers and link to the latest stable release', async () => {
  const {setupInstallerName,NATIVE_SETUP_TARGETS,NATIVE_SETUP_SCHEMA} = await import('../../plugins/dsh/shared/setup-release-contract.mjs');
  // The source version can be newer than the public installers during qualification.
  const {publishedVersion:version} = require('../src/runtime/release-series.json');
  const {build} = require('../package.json');
  assert.ok(require('semver').lte(version, require('../package.json').version));
  const {publicRelease} = require('../harness/repositories.json');
  assert.equal(build.productName,'ChipGO');
  assert.equal(publicRelease,'TileChips/ChipGO');
  const raw = `https://raw.githubusercontent.com/${publicRelease}/main`;
  for (const file of ['README.md','README.zh.md']) {
    const text = fs.readFileSync(path.join(__dirname,'../..',file),'utf8');
    assert.ok(text.includes(`https://github.com/${publicRelease}/releases/latest`),file);
    assert.ok(text.includes(`https://github.com/${publicRelease}/releases/tag/v${version}`),file);
    assert.equal(text.split(`curl -fsSL ${raw}/install.sh | bash`).length - 1,2,file);
    assert.equal(text.split(`irm ${raw}/install.ps1 | iex`).length - 1,1,file);
    for (const target of NATIVE_SETUP_TARGETS) {
      const name = setupInstallerName(version,target,'online',NATIVE_SETUP_SCHEMA);
      assert.ok(text.includes(`https://github.com/${publicRelease}/releases/download/v${version}/${name}`),file);
    }
  }
});

test('installers authenticate the pinned bootstrap and cloud deployment matches the runtime lock',()=>{
  const read=file=>fs.readFileSync(path.resolve(__dirname,'../..',file),'utf8').replaceAll('\r\n','\n');
  const hashes=Object.fromEntries(read('toolchain/bootstrap.sha256').trim().split('\n').map(row=>{
    const [expected,file]=row.split('  ');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,'../..',file))).digest('hex'),expected,file);
    return [file,expected];
  }));
  const series=require('../src/runtime/release-series.json');
  const helperCommit = '2db7ff16a63c9a8e9d1ef2009588e8e7a7fc72e4';
  for(const name of ['install.sh','install.ps1']) {
    assert.ok(read(name).includes(hashes['desktop/scripts/download-stable.mjs']));
    assert.ok(read(name).includes('https://raw.githubusercontent.com/TileChips/ChipGO/'+helperCommit+'/desktop/scripts/download-stable.mjs'));
  }
  const manifest=JSON.parse(read('toolchain/manifests/toolchain-linux-x64.json'));
  const deploy=read('toolchain/cloud/deploy.sh');
  const pins=require('../../engine/chipgo_engine/orfs-lock.json');
  assert.equal(series.toolchainManifestVersion,manifest.appVersion);
  assert.equal(series.toolchainManifestVersion,JSON.parse(read('toolchain/manifests/toolchain-windows-x64.json')).appVersion);
  assert.match(series.toolchainVersion,/^\d+\.\d+\.\d+$/);
  assert.ok(deploy.includes('version='+series.toolchainVersion+'\n'));
  for(const guide of ['toolchain/cloud/README.md','toolchain/cloud/README.en.md']) {
    assert.ok(read(guide).includes('bash deploy.sh --version '+series.toolchainVersion+' --ssh-user'));
  }
  assert.ok(deploy.includes('image_id='+pins.image_id));
  assert.ok(deploy.includes('image_ref='+pins.image));
  assert.equal(deploy.match(/docker_local pull/g).length,1);
});

test('the public v0.1.0 inventory key is scoped to this version and matches the bootstrap', async () => {
  const {installerPublicKey} = require('../src/update-integrity.cjs');
  const {readStableSetupPublicKey} = require('../src/setup/toolchain-manifest.cjs');
  const stable = readStableSetupPublicKey();
  const first = installerPublicKey('0.1.0', 'public');
  assert.equal(crypto.createPublicKey(first).asymmetricKeyType, 'ed25519');
  assert.notEqual(first.trim(), stable.toString().trim());
  const privateKey = installerPublicKey('0.1.0','private');
  assert.notEqual(privateKey,first);
  assert.equal(crypto.createPublicKey(privateKey).asymmetricKeyType,'ed25519');
  assert.deepEqual(installerPublicKey('0.1.1','private'),stable);
  assert.deepEqual(installerPublicKey('0.1.1', 'public'), stable);
  const bootstrap = fs.readFileSync(path.join(__dirname, '../scripts/download-stable.mjs'), 'utf8');
  assert.ok(bootstrap.includes(first));
  assert.ok(bootstrap.includes(privateKey));
  const {pickReleaseAssets} = await import('../../plugins/dsh/workbench/src/update-core.mjs');
  const name = 'ChipGO-0.1.0-macOS-arm64.dmg';
  const url = 'https://github.com/TileChips/ChipGo/releases/download/v0.1.0/' + name;
  const assets = pickReleaseAssets([{name, browser_download_url:url}], '0.1.0', 3);
  assert.equal(assets.macos[0].url, url.replace('/ChipGo/', '/ChipGO/'));
});

test('download progress uses stderr, stays bounded in logs and completes only after verification', async t => {
  const {saveInstaller} = await import('../scripts/download-stable.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-progress-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const data = Buffer.from('abcd');
  const asset = {name:'test.dmg',size:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')};
  const body = () => new ReadableStream({start(controller) {
    for (const byte of data) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  }});
  let compact = '';
  await saveInstaller(body(),root,asset,{isTTY:true,columns:28,hasColors:()=>true,write:line=>{compact+=line;}});
  if (!process.env.NO_COLOR) {
    assert.match(compact,/\x1b\[36m/);
    assert.match(compact,/\x1b\[32m█{15}\x1b/);
  }
  assert.doesNotMatch(compact,/MiB|#/);
  fs.unlinkSync(path.join(root,asset.name));
  for (const isTTY of [true,false]) {
    let text = '';
    const output = {isTTY,columns:60,write:line=>{text+=line;}};
    await saveInstaller(body(),root,asset,output);
    assert.doesNotMatch(text,/[#\x1b]/);
    assert.match(text,/ChipGO ░{26} +0%/);
    assert.match(text,/ChipGO █{26} 100% .* MiB\n/);
    if (!isTTY) assert.match(text,/ChipGO █{6}▌░{19} +25%/);
    assert.doesNotMatch(text,/installed|________/);
    assert.match(text,/100% .* MiB\n$/);
    assert.equal(text.includes('\r'),isTTY);
    if (!isTTY) assert.deepEqual(text.match(/\d+%/g),['0%','25%','50%','75%','100%']);
    assert.deepEqual(fs.readFileSync(path.join(root,asset.name)),data);
    fs.unlinkSync(path.join(root,asset.name));
    for (const patch of [{sha256:'0'.repeat(64)},{size:3},{size:5}]) {
      text = '';
      await assert.rejects(saveInstaller(body(),root,{...asset,...patch},output),/signed/);
      assert.doesNotMatch(text,/100%|installed|________/);
      assert.ok(text.endsWith('\n'));
      assert.ok(!fs.existsSync(path.join(root,asset.name)));
    }
  }
});

test('installation banner matches terminal colors and width, with plain output in logs', async () => {
  const {installationBanner} = await import('../scripts/download-stable.mjs');
  const {stripVTControlCharacters:strip} = require('node:util');
  const render = (columns,depth,env={}) => installationBanner({isTTY:true,columns,getColorDepth:()=>depth},env);
  const full = render(80,24);
  assert.match(full,/\x1b\[38;2;53;212;239m██\x1b\[39m/);
  assert.ok(new Set(full.match(/\x1b\[38;2;[\d;]+m/g)).size > 50);
  assert.match(render(80,8),/\x1b\[38;5;/);
  assert.match(render(80,4),/\x1b\[96m/);
  assert.equal(strip(full),render(80,24,{NO_COLOR:'1'}));
  assert.equal(strip(full),render(80,1));
  for (const width of [24,40,59,60,75,76,80]) {
    const text = strip(render(width,24));
    assert.ok(text.split('\n').every(line => line.length < width));
    assert.equal(text.includes('▄██████████▄'),width >= 76);
    assert.equal(text.includes('██'),width >= 60);
    assert.equal(text.match(/ChipGO installed/g).length,1);
  }
  assert.equal(installationBanner({isTTY:false}), 'ChipGO installed successfully.\n');
  assert.equal(render(80,24,{TERM:'dumb'}), 'ChipGO installed successfully.\n');
});

test('only successful installation steps invoke the standalone banner', () => {
  const read = name => fs.readFileSync(path.resolve(__dirname,'../..',name),'utf8').replaceAll('\r\n','\n');
  const sh = read('install.sh');
  assert.equal(sh.match(/--installed/g).length,2);
  assert.ok(sh.includes('open "$app"\n  "$node_bin" "$runtime/download.mjs" --installed'));
  assert.ok(sh.includes('sudo apt install -y --reinstall "$directory/$package"\n"$node_bin" "$runtime/download.mjs" --installed'));
  const ps = read('install.ps1');
  assert.match(ps, /\[Console\]::OutputEncoding = \[System.Text.UTF8Encoding\]::new\(\$false\)/);
  assert.match(ps, /finally \{\s+\[Console\]::OutputEncoding = \$previousEncoding/);
  assert.match(ps, /\$name -isnot \[string\] -or \$name -cnotmatch/);
  assert.match(ps, /\$name = & \$nodePath \$helper windows-x64 \$directory.FullName --powershell \| ForEach-Object/);
  assert.ok(ps.includes("$prefix = '[progress] '") && ps.includes('Write-Host ($_.Substring($prefix.Length))'));
  assert.doesNotMatch(ps, /\$ErrorActionPreference = 'Continue'/);
  assert.equal(ps.match(/--installed/g).length,1);
  assert.match(ps,/if \(\$setup.ExitCode -ne 0\) \{ throw [^\n]+\n    & \$nodePath \$helper --installed --powershell/);
  const {spawnSync} = require('node:child_process');
  const result = spawnSync(process.execPath,[path.resolve(__dirname,'../scripts/download-stable.mjs'),'--installed'],{encoding:'utf8'});
  assert.equal(result.status,0);
  assert.equal(result.stdout,'');
  assert.equal(result.stderr,'ChipGO installed successfully.\n');
  const logged = spawnSync(process.execPath,[path.resolve(__dirname,'../scripts/download-stable.mjs'),'--installed','--powershell'],{encoding:'utf8'});
  assert.equal(logged.status,0);
  assert.equal(logged.stdout,'ChipGO installed successfully.\n');
  assert.equal(logged.stderr,'');
});

test('an API rate limit falls back to the release page without accepting an unsigned manifest', t => {
  const {spawnSync} = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-release-fallback-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const helper = path.resolve(__dirname,'../scripts/download-stable.mjs');
  for (const status of [403,429]) {
    const preload = `globalThis.fetch = async url => {
      if (String(url) === 'https://api.github.com/repos/TileChips/ChipGO/releases/latest') return new Response('',{status:${status}});
      if (String(url) === 'https://github.com/TileChips/ChipGO/releases/latest') {
        const receipt=Buffer.from(JSON.stringify({version:'0.1.0',schemaVersion:3,channel:'public',assets:[]})).toString('base64url');
        const page=new Response('<a href="?chipgo-receipt='+receipt+'#verify-downloads">Verify</a>');
        Object.defineProperty(page,'url',{value:'https://github.com/TileChips/ChipGo/releases/tag/v0.1.0'});
        return page;
      }
      throw Error('Unexpected download');
    };`;
    const result = spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
      helper,'macos-arm64',root],{encoding:'utf8'});
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,new RegExp('HTTP '+status));
    assert.match(result.stderr,/Invalid signed setup release manifest/);
    const ps = spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
      helper,'windows-x64',root,'--powershell'],{encoding:'utf8'});
    assert.equal(ps.status,1);
    const lines=ps.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length,2);
    assert.ok(lines.every(line=>line.startsWith('[progress] ')));
    assert.ok(lines[1].includes('HTTP '+status));
    assert.doesNotMatch(ps.stderr,/Checking|Downloading/);
    assert.match(ps.stderr,/Invalid signed setup release manifest/);
    assert.deepEqual(fs.readdirSync(root),[]);
  }
});

test('only the three installers are published as release assets', async () => {
  const {installerUploads, verifySetupUpload, INTEGRITY} = await import(
    '../scripts/verify-setup-release.mjs'
  );
  const files = [
    'ChipGO-0.1.0-windows-x64-online.exe',
    'ChipGO-0.1.0-macOS-arm64.dmg',
    'ChipGO-0.1.0-linux-x64-online.deb',
  ].map((name) => ({
    name,
    size: 42,
    digest: 'sha256:' + crypto.createHash('sha256').update(name).digest('hex'),
  }));
  const rows = [
    {name: INTEGRITY},
    ...files,
    {name: 'SHA256SUMS.txt'},
    {name: 'setup-qualification.json'},
  ];
  const expected = installerUploads(rows, '0.1.0', 3);
  assert.deepEqual(expected, files);
  const uploaded = expected.map((row) => ({...row, state: 'uploaded'}));
  verifySetupUpload(expected, uploaded);
  assert.throws(() => verifySetupUpload(expected, uploaded.slice(1)), /Incomplete/);
  for (const patch of [
    {name: files[1].name},
    {state: 'starter'},
    {size: 0},
    {digest: 'sha256:wrong'},
  ])
    assert.throws(
      () => verifySetupUpload(expected, [{...uploaded[0], ...patch}, ...uploaded.slice(1)]),
      /differs/,
    );
  assert.throws(
    () => installerUploads(rows.slice(2), '0.1.0', 3),
    /Missing or duplicate installer/,
  );
  assert.throws(
    () => installerUploads([...rows, files[0]], '0.1.0', 3),
    /Missing or duplicate installer/,
  );
});
