const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash, generateKeyPairSync, sign} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {manifestPayload, verifyToolchainManifest} = require('../dsh-shell/setup/toolchain-manifest.cjs');
const {stageToolchain} = require('../dsh-shell/setup/stage-toolchain.cjs');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const file = (name, bytes) => ({name, size:Buffer.byteLength(bytes), sha256:sha256(bytes)});

test('installer manifests must sign the catalog for the staged simulator', async t => {
  const {verifyInstallerToolchain} = await import('../scripts/pack-toolchain.mjs');
  const {readStableSetupPublicKey} = require('../dsh-shell/setup/toolchain-manifest.cjs');
  const {toolchainManifestVersion:appVersion} = require('../harness/release-series.json');
  const publicKey = readStableSetupPublicKey();
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'chipgo-catalog-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const lock = path.join(root,'orfs-lock.json');
  await fs.writeFile(lock, JSON.stringify({...require('../eda/orfs-lock.json'),simulation_image_id:'sha256:'+'0'.repeat(64)}));
  for (const target of ['linux-x64','windows-x64']) {
    const manifest = require('../../toolchain/manifests/toolchain-'+target+'.json');
    await verifyInstallerToolchain(manifest,{appVersion,target,publicKey});
    await assert.rejects(verifyInstallerToolchain(manifest,{appVersion,target,publicKey},lock), /locked toolchain images/);
    const stale = manifestPayload(manifest);
    const catalog = stale.components.find(require('../dsh-shell/manual-library.cjs').isManual);
    catalog.sha256 = catalog.parts[0].sha256 = sha256('previous catalog');
    const keys = generateKeyPairSync('ed25519');
    const signature = sign(null,Buffer.from(JSON.stringify(stale)),keys.privateKey).toString('base64');
    await assert.rejects(verifyInstallerToolchain({...stale,signature},
      {appVersion,target,publicKey:keys.publicKey}), /does not match the toolchain catalog/);
  }
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chipgo-toolchain-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const bytes = ['example-volume-A', 'example-volume-B'];
  const parts = bytes.map((value, i) => file(`toolchain.part${i + 1}`, value));
  const component = {...file('toolchain.tar', bytes.join('')), parts};
  const payload = manifestPayload({schemaVersion:1, appVersion:'1.8.0', target:'linux-x64', components:[component]});
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
  const manifest = {...payload, signature};
  const options = {publicKey, appVersion:payload.appVersion, target:payload.target,
    volumeDir:root, cacheDir:path.join(root, 'cache')};
  return {bytes, component, manifest, options};
}

test('toolchain signatures bind the target, app version, order and contents of all volumes', async t => {
  const {manifest, options} = await fixture(t);
  assert.deepEqual(verifyToolchainManifest(manifest, options), manifestPayload(manifest));
  assert.throws(() => verifyToolchainManifest(manifest, {...options, target:'macos-arm64'}), /match this installer/);
  assert.throws(() => verifyToolchainManifest(manifest, {...options, appVersion:'1.8.1'}), /match this installer/);
  const reordered = structuredClone(manifest);
  reordered.components[0].parts.reverse();
  assert.throws(() => verifyToolchainManifest(reordered, options), /signature verification/);
  for (const name of ['../outside', 'C:outside', 'foo\\bar', 'con.txt', 'file.']) {
    const invalid = structuredClone(manifest);
    invalid.components[0].parts[0].name = name;
    assert.throws(() => manifestPayload(invalid), /asset name/);
  }
  const duplicate = structuredClone(manifest);
  duplicate.components[0].parts[1].name = duplicate.components[0].parts[0].name.toUpperCase();
  assert.throws(() => manifestPayload(duplicate), /Duplicate/);
});

test('offline setup stays offline, verifies each volume, and resumes from its verified cache', async t => {
  const {manifest, options, component, bytes} = await fixture(t);
  const paths = component.parts.map(part => path.join(options.volumeDir, part.name));
  const run = () => stageToolchain(manifest, {...options, mode:'offline', fetchImpl:() => assert.fail('Offline download')});
  await fs.writeFile(paths[0], bytes[0]);
  await assert.rejects(run(), /Missing offline volume: toolchain.part2/);
  await fs.unlink(paths[0]);
  await fs.writeFile(paths[1], bytes[1].toLowerCase());
  await assert.rejects(run(), /failed SHA-256 verification/);
  await fs.writeFile(paths[1], bytes[1]);
  const [staged] = await run();
  assert.equal(staged.name, component.name);
  assert.equal(await fs.readFile(staged.path, 'utf8'), bytes.join(''));
});

test('online staging verifies the signed size before committing and rejects unexpected redirect origins', async t => {
  const {manifest, options, component, bytes} = await fixture(t);
  const progress = [];
  const run = fetchImpl => stageToolchain(manifest, {...options, mode:'online', fetchImpl,
    onProgress:event => {if(event.state === 'transferring')progress.push(event.fraction);}});
  await assert.rejects(run(async () => new Response(null, {
    status:302, headers:{location:'https://example.org/file'},
  })), /Unexpected toolchain download origin/);
  await assert.rejects(run(async () => new Response(bytes[0] + 'extra')), /exceeds signed size/);
  const [staged] = await run(async url => {
    const index = component.parts.findIndex(part => url.pathname.endsWith('/' + part.name));
    assert.ok(index >= 0);
    assert.equal(url.hostname, 'github.com');
    return new Response(bytes[index]);
  });
  assert.equal(await fs.readFile(staged.path, 'utf8'), bytes.join(''));
  assert.deepEqual(progress, [0.5, 1]);
});

test('packer volumes round-trip through the offline installer across multiple components', async t => {
  const {packToolchain} = await import('../scripts/pack-toolchain.mjs');
  const {options} = await fixture(t);
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const archives = ['runtime.tar', 'orfs.tar'].map(name => path.join(options.volumeDir, name));
  const data = [Buffer.from('runtime archive example'), Buffer.from('orfs archive example')];
  await Promise.all(archives.map((file, i) => fs.writeFile(file, data[i])));
  const volumeDir = path.join(options.volumeDir, 'volumes');
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(packToolchain({...options, files:archives, output:volumeDir, publicKey, privateKey:wrongKey, volumeSize:8}),
    /pinned Ed25519 public key/);
  await assert.rejects(fs.stat(volumeDir), /ENOENT/);
  const file = await packToolchain({...options, files:archives, output:volumeDir, publicKey, privateKey, volumeSize:8});
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(manifest.components[0].parts.length, 3);
  const staged = await stageToolchain(manifest, {...options, publicKey, volumeDir, mode:'offline'});
  assert.deepEqual(await Promise.all(staged.map(value => fs.readFile(value.path))), data);
});

test('setup chooses the trust root for the release channel and version', async () => {
  const {readSetupPublicKey} = require('../dsh-shell/setup/toolchain-manifest.cjs');
  const [legacy, preview, stable] = await Promise.all([
    '../dsh-shell/release-public-key.pem', '../dsh-shell/setup/preview-public-key.pem',
    '../dsh-shell/setup/stable-public-key.pem',
  ].map(file => fs.readFile(path.join(__dirname,file))));
  assert.notDeepEqual(stable, legacy);
  assert.notDeepEqual(stable, preview);
  assert.deepEqual(readSetupPublicKey('1.8.0'),legacy);
  assert.deepEqual(readSetupPublicKey('1.9.0-beta.1'),preview);
  assert.deepEqual(readSetupPublicKey('1.9.0'),stable);
  assert.deepEqual(readSetupPublicKey('2.0.0'),stable);
});

test('signed desktop toolchains install offline manuals separately from persistent user imports', async t=>{
  const manuals=require('../dsh-shell/manual-library.cjs');
  const {packToolchain}=await import('../scripts/pack-toolchain.mjs');
  const {SETUP_COMPONENTS,verifySetupToolchain}=require('../dsh-shell/setup/toolchain-manifest.cjs');
  const {options:{volumeDir:root,publicKey}}=await fixture(t);
  const keys=generateKeyPairSync('ed25519');
  const userDir=path.join(root,'manual-library','imports');
  for (const [i,target] of ['windows-x64','linux-x64'].entries()){
    const appVersion='2.0.'+i;
    const files=SETUP_COMPONENTS[target].map(name=>path.join(root,name));
    for (const file of files) await fs.writeFile(file,'fixture');
    const output=path.join(root,target);
    const manifest=JSON.parse(await fs.readFile(await packToolchain({appVersion,target,files,output,...keys}),'utf8'));
    assert.throws(()=>verifySetupToolchain(manifest,{appVersion,target,publicKey,requireManuals:true}),/signature/);
    verifySetupToolchain(manifest,{appVersion,target,publicKey:keys.publicKey,requireManuals:true});
    const [component]=await stageToolchain(manifest,{appVersion,target,publicKey:keys.publicKey,mode:'offline',
      cacheDir:path.join(root,'cache'),volumeDir:output,componentNames:[manuals.asset]});
    const [download]=await stageToolchain(manifest,{appVersion,target,publicKey:keys.publicKey,mode:'online',
      cacheDir:path.join(root,'download',target),componentNames:[manuals.asset],
      fetchImpl:async url=>new Response(await fs.readFile(path.join(output,path.basename(url.pathname))))});
    assert.deepEqual(await fs.readFile(download.path),await fs.readFile(component.path));
    await manuals.installBundle(component.path,root,appVersion);
    const library=manuals.createLibrary({bundle:manuals.installedBundle(root,appVersion),userDir});
    const catalog=await library.search({});
    assert.equal(catalog.results.filter(x=>x.origin==='toolchain').length,7);
    if(i===0){
      const content={name:'lab.md',text:'# Bring-up\nRetain the custom scope LAB_SCOPE.'};
      const copies=await Promise.all([library.add(content),library.add(content)]);
      assert.equal(copies[0].id,copies[1].id);
      const pdf = Buffer.from('synthetic PDF fixture');
      const document = {name:'reference.pdf', pages:[{page:1,text:'Reference'}]};
      const concurrent = manuals.createLibrary({bundle:manuals.installedBundle(root,appVersion),userDir});
      const [first,second] = await Promise.all([library.add(document,pdf),concurrent.add(document,pdf)]);
      assert.equal(first.id,second.id);
      assert.equal((await library.original(first)).encoded,pdf.toString('base64'));
      assert.equal((await fs.readdir(userDir)).filter(name=>name.endsWith('.tmp')).length,0);
    }
    assert.equal((await library.search({query:'LAB_SCOPE'})).results.length,1);
    await assert.rejects(library.read({id:'../../package.json'}),/Unknown manual/);
    const results=await library.search({tool:'OpenSTA',query:'read_vcd',locale:'en'});
    assert.ok(results.results.some(x=>x.section==='power'));
    const page=await library.read({id:'opensta',section:'power',locale:'en',limit:50});
    assert.equal(page.next,50);
  }
});

for (const version of ['1.8.0', '1.8.0-beta.12', '1.9.0', '1.9.1', '1.9.2', '1.10.1']) test(`setup publication binds the ${version} installer and volume inventory`, async t => {
  const release = await import('../scripts/verify-setup-release.mjs');
  const {TARGETS,SETUP_COMPONENTS,verifySetupToolchain} = require('../dsh-shell/setup/toolchain-manifest.cjs');
  const {options} = await fixture(t);
  const directory = options.volumeDir;
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const sourceCommit = 'a'.repeat(40);
  const withManuals = version === '1.10.1';
  const distribution = withManuals ? {privateCollaborators:true} : {};
  const policy = {version, sourceCommit, publicKey, ...distribution};
  const scoped = version !== '1.8.0';
  const targets = scoped ? ['windows-x64','linux-x64'] : TARGETS;
  const modes = scoped ? ['online'] : ['online','offline'];
  const selection = scoped ? {targets,modes} : {};
  const qualification = {schemaVersion:scoped ? 2 : 1, version, sourceCommit, ...selection, ...distribution, runs:[]};
  for (const target of targets) {
    const components = [];
    for (const name of SETUP_COMPONENTS[target]) {
      const shared = scoped && name === 'orfs-images.tar';
      const bytes = 'archive for ' + (shared ? name : target + '/' + name);
      const part = file((shared ? name : target + '-' + name) + '.part001', bytes);
      await fs.writeFile(path.join(directory, part.name), bytes);
      components.push({...file(name, bytes), parts:[part]});
    }
    if (withManuals) {
      const bytes = 'signed offline reference';
      const part = file('chipgo-manuals.json.part001', bytes);
      await fs.writeFile(path.join(directory, part.name), bytes);
      components.push({...file('chipgo-manuals.json', bytes), parts:[part]});
    }
    const payload = manifestPayload({schemaVersion:1, appVersion:version, target, components});
    const incomplete = {...payload,components:payload.components.slice(1)};
    const signature = sign(null,Buffer.from(JSON.stringify(incomplete)),privateKey).toString('base64');
    assert.throws(() => verifySetupToolchain({...incomplete,signature},{appVersion:version,target,publicKey}),
      /Missing .* setup component/);
    const manifest = JSON.stringify({...payload,
      signature:sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64')});
    await fs.writeFile(path.join(directory, `toolchain-${target}.json`), manifest);
    for (const mode of modes) {
      const name = release.installerName(version, target, mode);
      await fs.writeFile(path.join(directory, name), name);
      qualification.runs.push({
        target, mode, installerSha256:sha256(name), toolchainManifestSha256:sha256(manifest),
        ...(scoped ? {cleanProfile:true,freshToolchain:true} : {cleanDevice:true}),
        ...(withManuals ? {upgrade:{fromVersion:'1.10.0',hostReady:true,workbenchReady:true,dataPreserved:true}} : {}),
        network:mode === 'offline' ? 'disconnected' : 'connected', hostReady:true, workbenchReady:true,
        verdict:{passed:true, verifierExit:0, drcPassed:true, lvsPassed:true,
          gdsSha256:'b'.repeat(64), reportSha256:'c'.repeat(64)},
      });
    }
  }
  const writeQualification = () => fs.writeFile(path.join(directory, release.QUALIFICATION), JSON.stringify(qualification));
  const writeInventory = async () => {
    const payload = await release.setupReleaseInventory(directory, {...policy, signed:false});
    const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
    await fs.writeFile(path.join(directory, release.INTEGRITY), JSON.stringify({...payload, signature}));
  };
  await writeQualification();
  await writeInventory();
  const assets = await release.verifySetupRelease(directory, policy);
  assert.equal(assets.length, withManuals ? 12 : scoped ? 11 : 26);
  if (withManuals) {
    const manualPart = path.join(directory, 'chipgo-manuals.json.part001');
    const original = await fs.readFile(manualPart);
    await fs.appendFile(manualPart, 'changed');
    await assert.rejects(release.verifySetupRelease(directory, policy),
      /Offline volume differs from signed manifest: chipgo-manuals.json.part001/);
    await fs.writeFile(manualPart, original);
  }
  const uploaded = assets.map(row => ({...row, state:'uploaded'}));
  release.verifySetupUpload(assets, uploaded);
  assert.throws(() => release.verifySetupUpload(assets, uploaded.slice(1)), /Incomplete/);
  uploaded[0].digest = 'sha256:' + 'a'.repeat(64);
  assert.throws(() => release.verifySetupUpload(assets, uploaded), /Remote setup asset differs/);
  if (scoped) {
    assert.equal(assets.filter(asset => release.setupToolchainAsset(asset.name)).length, withManuals ? 8 : 7);
    if (!version.includes('-')) {
      qualification.targets = ['windows-x64'];
      await writeQualification();
      await assert.rejects(release.verifySetupRelease(directory, policy), /Windows and Ubuntu online installers/);
      qualification.targets = targets;
    }
    qualification.runs.pop();
    await writeQualification();
    await assert.rejects(release.verifySetupRelease(directory, policy), /each installer/);
    return;
  }
  qualification.runs[1].network = 'connected';
  await writeQualification();
  await assert.rejects(release.verifySetupRelease(directory, policy), /windows-x64\/offline/);
  qualification.runs[1].network = 'disconnected';
  await writeQualification();
  await fs.writeFile(path.join(directory, 'macos-arm64-lima-runtime.tar.part001'), 'invalid');
  await assert.rejects(release.verifySetupRelease(directory, policy), /Offline volume differs/);
});

test('Windows runtime import resumes configured distributions without replacing other distros', async t => {
  const {provisionWindowsRuntime} = require('../dsh-shell/setup/windows-wsl.cjs');
  const {options} = await fixture(t);
  const rootfs = path.join(options.volumeDir, 'rootfs.tar');
  const imageArchive = path.join(options.volumeDir, 'orfs-images.tar');
  await fs.writeFile(rootfs, 'test archive');
  await fs.writeFile(imageArchive, 'test images');
  const installDir = path.join(options.volumeDir, 'guest');
  await fs.mkdir(installDir);
  const lock = {image_id:'sha256:'+'a'.repeat(64),simulation_image_id:'sha256:'+'b'.repeat(64),simulation_image:'chipgo/sim:fixture'};
  const settings = {version:'1.8.0', rootfs, imageArchive, installDir, engineDir:'C:/Example ChipGO/engine',lock};
  const commands = [];
  let installed = false;
  let imagesLoaded = false;
  const run = async (program, args) => {
    assert.equal(program,'wsl.exe');
    commands.push(args);
    let stdout = '';
    if (args[0] === '--list') stdout = installed ? 'Ubuntu\r\nChipGO-EDA-1-8-0' : 'Ubuntu';
    if (args[0] === '--import') installed = true;
    if (args[3] === 'wslpath') stdout = args.at(-1).endsWith('orfs-images.tar')
      ? '/mnt/c/Example ChipGO/volumes/orfs-images.tar'
      : '/mnt/c/Example ChipGO/engine/desktop/eda/doctor.py';
    if (args[3] === 'docker') {
      assert.deepEqual(args.slice(0,6),['-d','ChipGO-EDA-1-8-0','--exec','docker','--host','unix:///var/run/docker.sock']);
      if (args.includes('load')) imagesLoaded = true;
      if (args.includes('inspect')) {
        if (!imagesLoaded) return {code:1,stdout:'',stderr:'No such image'};
        stdout = (args.includes(lock.simulation_image) ? lock.simulation_image_id : lock.image_id)+' linux/amd64';
      }
    }
    if (args.includes('python3')) stdout = JSON.stringify({passed:true,image_id:lock.image_id,simulation_image_id:lock.simulation_image_id});
    return {code:0, stdout, stderr:''};
  };
  const first = await provisionWindowsRuntime(settings, run);
  assert.equal(first.distro,'ChipGO-EDA-1-8-0');
  assert.deepEqual(commands.find(args => args[0] === '--import'),
    ['--import','ChipGO-EDA-1-8-0',installDir,rootfs,'--version','2']);
  const retry = await provisionWindowsRuntime(settings, run);
  assert.deepEqual(retry,first);
  assert.equal(commands.filter(args => args[0] === '--import').length,1);
  assert.deepEqual(commands.filter(args => args.includes('load')).map(args => args.at(-1)),
    ['/mnt/c/Example ChipGO/volumes/orfs-images.tar']);
  assert.equal(commands.some(args => args[0] === '--unregister'),false);
  assert.ok(commands.some(args => args[3]==='sh' && args.at(-1).includes('mv -T chipmind/klayout chipgo/klayout')));
  assert.ok(commands.some(args => args.includes('tag') && args.at(-1)===lock.simulation_image));
  assert.ok(commands.some(args => args.includes('CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipgo/klayout')));
  installed = false;
  await fs.writeFile(path.join(installDir,'ext4.vhdx'),'previous disk');
  await assert.rejects(provisionWindowsRuntime(settings, run),/import location is already in use/);
  assert.equal(commands.filter(args => args[0] === '--import').length,1);
  assert.equal(await fs.readFile(path.join(installDir,'ext4.vhdx'),'utf8'),'previous disk');
});

test('Windows elevation receives only the MSI bytes authenticated for this target and version', async t => {
  const {installWindows} = require('../dsh-shell/setup/install-windows.cjs');
  const {options} = await fixture(t);
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const msi = 'synthetic Windows package';
  const part = file('windows-msi.part001',msi);
  const payload = manifestPayload({schemaVersion:1, appVersion:'1.8.0', target:'windows-x64',
    components:[{...file('wsl-runtime.msi',msi),parts:[part]}]});
  const manifest = {...payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  const args = {...options, manifest, publicKey, version:'1.8.0', phase:'system', mode:'offline'};
  const volume = path.join(options.volumeDir,part.name);
  await fs.writeFile(volume,'x'.repeat(msi.length));
  await assert.rejects(installWindows(args, () => assert.fail('Ran a system command for a tampered volume')), /SHA-256/);
  await fs.writeFile(volume,msi);
  const receipt = await installWindows(args, () => assert.fail('The staging phase must stay unprivileged'));
  assert.equal(receipt.sha256, manifest.components[0].sha256);
  assert.equal(await fs.readFile(receipt.path,'utf8'),msi);
});

test('Lima setup pins a local guest image and mounts the release archive read-only', () => {
  const {limaSetupConfig} = require('../dsh-shell/setup/macos-lima.cjs');
  const options = {engineDir:'/example/ChipGO workspace',guestImage:'/example/guest image.qcow2',guestSha256:'a'.repeat(64),
    imageArchive:'/example/verified downloads/archive'};
  for (const [arch, expected] of [['x64','x86_64'],['arm64','aarch64']]) {
    const config = limaSetupConfig({...options,arch});
    assert.equal(config.vmType,'vz');
    assert.equal(config.arch,expected);
    assert.deepEqual(config.images,[{location:'file:///example/guest%20image.qcow2',arch:expected,digest:'sha256:'+options.guestSha256}]);
    assert.deepEqual(config.mounts,[{location:options.engineDir,writable:true},
      {location:'/example/verified downloads',mountPoint:'/mnt/chipgo-toolchain',writable:false}]);
    assert.match(config.provision[0].expression,/SocketUser/);
  }
  assert.throws(() => limaSetupConfig({...options,arch:'arm64',guestImage:'https://example.org/image'}),/Invalid/);
});

test('managed workspace becomes visible only after the matching installed toolchain passes its probe', async t => {
  const {stageEngine,markRuntimeReady,managedRuntime} = require('../dsh-shell/setup/managed-runtime.cjs');
  const {options} = await fixture(t);
  const userData = path.join(options.volumeDir,'profile');
  const resources = path.join(options.volumeDir,'resources');
  const engine = path.join(resources,'eda-engine','desktop','eda');
  const imageId = 'sha256:'+'f'.repeat(64);
  const simulationImageId = 'sha256:'+'e'.repeat(64);
  await fs.mkdir(path.join(engine,'lvs'),{recursive:true});
  for (const name of require('../harness/engine-inventory.json')) {
    await fs.mkdir(path.dirname(path.join(engine,name)),{recursive:true});
    await fs.writeFile(path.join(engine,name),name);
  }
  await fs.writeFile(path.join(engine,'orfs-lock.json'),JSON.stringify({image_id:imageId,simulation_image_id:simulationImageId}));
  const app = {isPackaged:true,getVersion:()=>options.appVersion};
  const workspace = stageEngine(resources,userData,options.appVersion);
  const check = () => managedRuntime(app,userData,'win32','x64');
  assert.equal(check(),null);
  const runtime = {userData,version:options.appVersion,platform:'win32',arch:'x64'};
  assert.throws(() => markRuntimeReady({...runtime,report:{passed:true,image_id:imageId}}),/packaged toolchain probe/);
  assert.throws(() => markRuntimeReady({...runtime,report:{passed:true,image_id:imageId,native_lvs:'KLayout 0.30.12'}}),/packaged toolchain probe/);
  markRuntimeReady({...runtime,report:{passed:true,image_id:imageId,simulation_image_id:simulationImageId,native_lvs:'KLayout 0.30.12'}});
  const managed = check();
  assert.equal(managed.distro,'ChipGO-EDA-1-8-0');
  assert.equal(await fs.realpath(managed.workspace),await fs.realpath(workspace));
  assert.equal(managedRuntime({...app,getVersion:()=> '1.8.1'},userData,'win32','x64'),null);
  const output = path.join(workspace,'desktop','eda','.runtime');
  await fs.mkdir(output);
  await fs.writeFile(path.join(output,'evidence'), 'existing run data');
  assert.equal(stageEngine(resources,userData,options.appVersion),workspace);
  assert.equal(await fs.readFile(path.join(output,'evidence'),'utf8'),'existing run data');
  await fs.writeFile(path.join(workspace,'desktop','eda','engine.py'),'modified');
  assert.equal(check(),null);
  await fs.unlink(path.join(workspace,'desktop','eda','export_layout_view.py'));
  assert.equal(stageEngine(resources,userData,options.appVersion),workspace);
  assert.ok(check());
  assert.equal(await fs.readFile(path.join(output,'evidence'),'utf8'),'existing run data');
});

test('Windows first launch resumes after a reboot and never repeats the elevated phase after the MSI', async t => {
  const {runFirstLaunch,windowsSetupRequest,elevationCommand} = require('../dsh-shell/setup/windows-first-launch.cjs');
  const {options} = await fixture(t);
  const userData = path.join(options.volumeDir,'profile');
  const resources = path.join(options.volumeDir,'resources');
  const volumes = path.join(options.volumeDir,"环境 d'installation");
  const setup = path.join(resources,'eda-setup');
  await fs.mkdir(setup,{recursive:true});
  await fs.writeFile(path.join(setup,'mode.txt'),'offline\n');
  await fs.writeFile(path.join(setup,'volumes.txt'),'\ufeff'+volumes,'utf16le');
  assert.deepEqual(await windowsSetupRequest(resources),{mode:'offline',volumes});
  const progress = [];
  const args = {...await windowsSetupRequest(resources),version:options.appVersion,userData,resources,
    onProgress:(step,fraction) => progress.push(fraction === undefined ? step : [step,fraction]),
    managedDir:path.join(options.volumeDir,'runtime'),executable:path.join(options.volumeDir,'ChipGO.exe')};
  let boot = '639000000000000000';
  const calls = [];
  const receipt = {path:path.join(options.cacheDir,"d'installation"),sha256:'a'.repeat(64)};
  const run = async (program,argv,commandOptions) => {
    if (argv.includes('-EncodedCommand')) {calls.push('system'); return {code:27};}
    if (program === 'powershell.exe') return {code:0,stdout:boot};
    if (program === 'reg.exe') {calls.push('schedule'); return {code:0};}
    assert.equal(argv[argv.indexOf('--volumes')+1],volumes);
    const phase = argv[argv.indexOf('--phase')+1];
    calls.push(phase);
    if (phase === 'system') return {code:0,stdout:JSON.stringify(receipt)};
    if (phase === 'prepare') commandOptions.onStderrLine('{"state":"transferring","fraction":0.5}');
    if (phase === 'user') {
      commandOptions.onStderrLine('command diagnostic');
      commandOptions.onStderrLine('{"step":"import"}');
      commandOptions.onStderrLine('{"step":"load-images"}');
      commandOptions.onStderrLine('{"step":"doctor"}');
    }
    return {code:0};
  };
  assert.deepEqual(await runFirstLaunch(args,run),{rebootRequired:true});
  assert.deepEqual(await runFirstLaunch(args,run),{rebootRequired:true});
  boot = '639000000000000001';
  assert.deepEqual(await runFirstLaunch(args,run),{rebootRequired:false});
  assert.deepEqual(calls,['prepare','system','system','schedule','schedule','user']);
  assert.deepEqual(progress,['prepare',['prepare',0.5],'checking-system','system','user','import','load-images','doctor']);
  const command = Buffer.from(elevationCommand(receipt).at(-1),'base64').toString('utf16le');
  assert.match(command,/-Verb RunAs -Wait -PassThru/);
  const inner = Buffer.from(command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)[1],'base64').toString('utf16le');
  assert.match(inner,/d''installation/);
  assert.match(inner,/CreateDirectory\(\$directory, \$acl\)/);
  assert.ok(inner.indexOf('Get-AuthenticodeSignature') < inner.indexOf('msiexec.exe'));
  assert.match(inner,/exit 26/);
  assert.match(inner,/exit 27/);
  assert.doesNotMatch(inner,/node\.exe|install-windows\.cjs/);
});

test('Ubuntu setup loads verified images through only the managed rootless socket', {skip:process.platform !== 'linux'}, async t => {
  const {createServer} = require('node:net');
  const {loadUbuntuToolchain} = require('../dsh-shell/setup/linux-rootless.cjs');
  const {options} = await fixture(t);
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const socket = path.join(options.volumeDir,'docker.sock');
  const server = createServer();
  await new Promise((resolve,reject) => server.once('error',reject).listen(socket,resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const name = 'orfs-images.tar';
  const bytes = 'fixture for ' + name;
  const part = file('linux-'+name+'.part001',bytes);
  await fs.writeFile(path.join(options.volumeDir,part.name),bytes);
  const components = [{...file(name,bytes),parts:[part]}];
  const payload = manifestPayload({schemaVersion:1,appVersion:'1.8.0',target:'linux-x64',components});
  const manifest = {...payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  const lock = {image_id:'sha256:'+'a'.repeat(64),simulation_image:'chipgo/sim:fixture',simulation_image_id:'sha256:'+'b'.repeat(64)};
  const args = {...options, manifest, publicKey, version:'1.8.0', mode:'offline', lock, socket, docker:'/example/bin/docker'};
  const calls = [];
  const run = async (program,argv,settings) => {
    assert.equal(program,args.docker);
    assert.deepEqual(argv.slice(0,2),['--host','unix://'+socket]);
    assert.equal(settings.env.DOCKER_CONTEXT,undefined);
    calls.push(argv.slice(2));
    if (argv[2] === 'info') return {stdout:'["name=rootless"]'};
    if (argv[3] === 'inspect') {
      return {stdout:(argv[4] === lock.simulation_image ? lock.simulation_image_id : lock.image_id)+' linux/amd64'};
    }
    return {stdout:''};
  };
  const report = await loadUbuntuToolchain(args,run);
  assert.deepEqual(calls.map(argv => argv.slice(0,2)),[
    ['info','--format'],['image','load'],['tag',lock.simulation_image_id],['image','inspect'],['image','inspect'],
  ]);
  assert.equal(report.imageId,lock.image_id);
  assert.equal(report.simulationImageId,lock.simulation_image_id);
  await assert.rejects(loadUbuntuToolchain({
    ...args, lock:{...lock,simulation_image_id:lock.image_id},
  },run),/Simulator image differs from the bundled lock/);
  await assert.rejects(loadUbuntuToolchain(args, async (_program,argv) => {
    assert.equal(argv[2],'info');
    return {stdout:'["name=seccomp"]'};
  }),/managed rootless Docker/);
});

test('Unix offline first launch binds an engine after the platform probe', {skip:process.platform !== 'linux'}, async t => {
  const {execFileSync} = require('node:child_process');
  const {createServer} = require('node:net');
  const {runUnixSetup,unixSetupRequest} = require('../dsh-shell/setup/unix-first-launch.cjs');
  const {managedRuntime,linuxSocket} = require('../dsh-shell/setup/managed-runtime.cjs');
  for (const [platform,arch,target,pendingDeps] of [
    ['darwin','x64','macos-x64'],['darwin','arm64','macos-arm64'],
    ['linux','x64','linux-x64',true],['linux','x64','linux-x64',false],
  ]) await t.test(platform === 'linux' ? `${target} pending dependencies: ${pendingDeps}` : target, async t => {
    const {options} = await fixture(t);
    const root = options.volumeDir;
    const userData = path.join(root,'data');
    const resources = path.join(root,'resources');
    const engine = path.join(resources,'eda-engine','desktop','eda');
    const archiveDir = path.join(root,'archive');
    const archDirs = platform === 'darwin' ? ['bin/limactl']
      : ['bin/docker','bin/dockerd-rootless.sh','bin/python3','klayout/klayout'];
    for (const file of archDirs) {
      await fs.mkdir(path.join(archiveDir,path.dirname(file)),{recursive:true});
      await fs.writeFile(path.join(archiveDir,file),'#!/bin/sh\nexit 1\n',{mode:0o755});
    }
    const archive = execFileSync('/usr/bin/tar',['-cf','-','-C',archiveDir,'.']);
    await fs.mkdir(path.join(engine,'lvs'),{recursive:true});
    for (const name of require('../harness/engine-inventory.json')) {
      await fs.mkdir(path.dirname(path.join(engine,name)),{recursive:true});
      await fs.writeFile(path.join(engine,name),name);
    }
    const id = 'sha256:'+'d'.repeat(64);
    const simId = 'sha256:'+'e'.repeat(64);
    await fs.writeFile(path.join(engine,'orfs-lock.json'),JSON.stringify({
      image_id:id,simulation_image:'chipgo/orfs:simulation',simulation_image_id:simId,
    }));
    const contents = platform === 'darwin' ? {'lima-runtime.tar':archive,'lima-guest.qcow2':'guest','orfs-images.tar':'images'}
      : {'ubuntu-runtime.tar':archive,'ubuntu-system-debs.tar':'packages','orfs-images.tar':'images'};
    const setup = path.join(resources,'eda-setup');
    const volumeDir = platform === 'linux' ? path.join(setup,'offline-volumes') : root;
    await fs.mkdir(volumeDir,{recursive:true});
    const {publicKey,privateKey} = generateKeyPairSync('ed25519');
    const components = [];
    for (const [name,bytes] of Object.entries(contents)) {
      const part = {name:name+'.001',size:Buffer.byteLength(bytes),sha256:sha256(bytes)};
      await fs.writeFile(path.join(volumeDir,part.name),bytes);
      components.push({...part,name,parts:[part]});
    }
    const payload = manifestPayload({schemaVersion:1,appVersion:'1.8.0',target,components});
    const signature = sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64');
    await fs.mkdir(setup,{recursive:true});
    await fs.writeFile(path.join(setup,'mode.txt'),'offline\n');
    await fs.writeFile(path.join(setup,`toolchain-${target}.json`),JSON.stringify({...payload,signature}));
    const request = await unixSetupRequest(resources,userData,platform,arch,['--chipgo-setup-volumes='+root]);
    assert.equal(request.volumeDir,volumeDir);
    assert.deepEqual(await unixSetupRequest(resources,userData,platform,arch,[]),request);
    const app = {isPackaged:true,getVersion:()=>payload.appVersion};
    assert.equal(managedRuntime(app,userData,platform,arch),null);
    const prev = {...process.env};
    process.env.XDG_RUNTIME_DIR = root;
    process.env.XDG_CONFIG_HOME = path.join(root,'cfg');
    let server;
    let loaded = false;
    const calls = [];
    try {
      const report = await runUnixSetup({...request,resources,userData,publicKey,appVersion:payload.appVersion,platform,arch,userHome:root},async (exe,args) => {
        calls.push([exe,args]);
        if (exe === '/usr/bin/tar') {execFileSync(exe,args); return {};}
        if (exe === '/usr/bin/systemctl' && args.includes('enable')) {
          const socket = linuxSocket(userData,payload.appVersion);
          const unit = await fs.readFile(path.join(process.env.XDG_CONFIG_HOME,'systemd','user',args.at(-1)),'utf8');
          assert.ok(unit.includes(`"--exec-root" "${socket.slice(0,-5)}"`));
          server = createServer();
          await new Promise((resolve,reject) => server.once('error',reject).listen(socket,resolve));
        }
        if (exe === '/usr/bin/python3' && args.at(-1) === '--check') {
          assert.equal(sha256(await fs.readFile(args[3])),sha256('packages'));
          if (pendingDeps) throw Object.assign(new Error('Packages needed'), {code:10});
        }
        if (exe === '/usr/bin/pkexec') assert.equal(sha256(await fs.readFile(args[4])),sha256('packages'));
        if (args.includes('info') && args.includes('{{json .SecurityOptions}}')) return {stdout:'["name=rootless"]'};
        if (args.includes('load')) {
          if (platform === 'darwin') assert.equal(args.at(-1),'/mnt/chipgo-toolchain/'+sha256('images'));
          loaded = true;
        }
        if (args.includes('inspect')) {
          if (!loaded) throw new Error('No such image');
          return {stdout:(args.includes('chipgo/orfs:simulation') ? simId : id)+' linux/amd64'};
        }
        if (args.includes('--managed-setup')) {
          return {stdout:JSON.stringify({passed:true,image_id:id,simulation_image_id:simId,native_lvs:'KLayout 0.30.12'})};
        }
        return {stdout:''};
      });
      assert.equal(report.passed,true);
      assert.equal(calls.filter(([,args]) => args.includes('load')).length,1);
      assert.ok(managedRuntime(app,userData,platform,arch)?.env);
      assert.equal(calls.some(([prog,args]) => prog === '/usr/bin/python3' && args.at(-1) === '--check'),platform === 'linux');
      assert.equal(calls.some(([prog]) => prog === '/usr/bin/pkexec'),Boolean(pendingDeps));
    } finally {
      if (server) await new Promise(resolve=>server.close(resolve));
      for (const key of ['XDG_RUNTIME_DIR','XDG_CONFIG_HOME']) {
        if (prev[key] === undefined) delete process.env[key]; else process.env[key] = prev[key];
      }
    }
  });
});

test('Ubuntu installers use the same root-owned sandbox profile and the offline package embeds verified volumes', {skip:process.platform !== 'linux'}, async t => {
  const {execFileSync} = require('node:child_process');
  const {packageUbuntuDeb} = await import('../scripts/package-ubuntu-deb.mjs');
  const {unixSetupRequest} = require('../dsh-shell/setup/unix-first-launch.cjs');
  const {options} = await fixture(t);
  const root = options.volumeDir;
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const components = [];
  for (const name of ['ubuntu-runtime.tar','ubuntu-system-debs.tar','orfs-images.tar','chipgo-manuals.json']) {
    const part = file('linux-x64-'+name+'.part001',name);
    await fs.writeFile(path.join(root,part.name),name);
    components.push({...file(name,name),parts:[part]});
  }
  const appVersion = '1.8.0-beta.5';
  const {toolchainManifestVersion:toolchainVersion} = require('../harness/release-series.json');
  // The package verifier reads the signed manifest version independently of the DEB version.
  t.mock.method(require('../dsh-shell/setup/toolchain-manifest.cjs'),'readStableSetupPublicKey',()=>publicKey);
  const payload = manifestPayload({schemaVersion:1,appVersion:toolchainVersion,target:'linux-x64',components});
  const manifest = {...payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  for (const mode of ['online','offline']) await t.test(mode,async () => {
    const work = path.join(root,mode);
    const appDir = path.join(work,'linux-unpacked');
    const output = path.join(work,'ChipGO.deb');
    const extracted = path.join(work,'extracted');
    const harness = path.join(appDir,'resources','app.asar.unpacked','harness');
    await fs.mkdir(harness,{recursive:true});
    await fs.copyFile(require.resolve('../harness/repositories.json'),path.join(harness,'repositories.json'));
    await fs.writeFile(path.join(appDir,'chipgo'),'#!/bin/sh\nexit 0\n',{mode:0o755});
    await packageUbuntuDeb({work,appDir,output,mode,appVersion,toolchainVersion,manifest,publicKey,volumeDir:root});
    const version = execFileSync('/usr/bin/dpkg-deb',['--field',output,'Version'],{encoding:'utf8'});
    assert.equal(version.trim(),'1.8.0~beta.5');
    const dependencies = execFileSync('/usr/bin/dpkg-deb',['--field',output,'Depends'],{encoding:'utf8'});
    assert.ok(dependencies.trim().split(', ').includes('fonts-noto-cjk'));
    const contents = execFileSync('/usr/bin/dpkg-deb',['--contents',output],{encoding:'utf8'});
    assert.match(contents,/root\/root .*\.\/opt\/chipgo\/chipgo/);
    execFileSync('/usr/bin/dpkg-deb',['--extract',output,extracted]);
    const profile = await fs.readFile(path.join(extracted,'etc/apparmor.d/org.agenticeda.studio'),'utf8');
    const menu = await fs.readFile(path.join(extracted,'usr/share/applications/org.agenticeda.studio.desktop'),'utf8');
    assert.ok(profile.includes('/opt/chipgo/chipgo flags='));
    assert.match(profile,/\buserns,/);
    assert.doesNotMatch(menu,/--no-sandbox/);
    const resources = path.join(extracted,'opt/chipgo/resources');
    const request = await unixSetupRequest(resources,path.join(work,'user-data'),'linux','x64',[]);
    assert.deepEqual(request.manifest,manifest);
    if (mode === 'online') assert.equal(request.volumeDir,null);
    else for (const component of components) {
      const asset = await fs.readFile(path.join(request.volumeDir,component.parts[0].name),'utf8');
      assert.equal(asset,component.name);
    }
  });
});

test('signed legacy manuals stage, report and install under ChipGO without changing the cache or user files',async t=>{
  const manuals = require('../dsh-shell/manual-library.cjs');
  const {legacyManualAsset,isManual,readStableSetupPublicKey} = require('../dsh-shell/setup/toolchain-manifest.cjs');
  const manifest = require('../../toolchain/manifests/toolchain-linux-x64.json');
  const catalog = manifest.components.find(isManual);
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'chipgo-upgrade-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const current = await fs.readFile(path.join(__dirname,'../../toolchain',manuals.asset),'utf8');
  const original = current.replaceAll('ChipGO','ChipMind').replaceAll('0.30.12-chipgo.1','0.30.12-chipmind.1');
  assert.equal(sha256(original),catalog.sha256);
  const version = '0.1.0';
  const bundle = manuals.installedBundle(root,version);
  const previous = path.join(path.dirname(bundle),legacyManualAsset);
  await fs.mkdir(path.dirname(bundle),{recursive:true});
  await fs.writeFile(previous,original);
  for (const name of [catalog.parts[0].name,manuals.asset+'.part001']) {
    await fs.writeFile(path.join(root,name),original);
    const events=[];
    const [staged] = await stageToolchain(manifest,{appVersion:manifest.appVersion,target:manifest.target,
      publicKey:readStableSetupPublicKey(),mode:'offline',volumeDir:root,cacheDir:path.join(root,'cache-'+name),
      componentNames:[manuals.asset],onProgress:e=>events.push(e)});
    assert.equal(staged.name,manuals.asset);
    assert.doesNotMatch(JSON.stringify(events),/chipmind/i);
    await manuals.installBundle(staged.path,root,version);
    assert.equal(await fs.readFile(bundle,'utf8'),current);
    assert.equal(await fs.readFile(staged.path,'utf8'),original);
    await fs.unlink(path.join(root,name));
    if (name===catalog.parts[0].name) {
      await assert.rejects(fs.stat(previous),{code:'ENOENT'});
      await fs.writeFile(previous,'unrelated content');
    } else assert.equal(await fs.readFile(previous,'utf8'),'unrelated content');
  }
});
