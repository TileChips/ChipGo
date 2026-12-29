const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('built-in capability discovery exposes native LVS and antenna repair strategy', async () => {
  const {flowCapabilities} = await import('../../engine/runner/flow-profiles.mjs');
  for (const [profile, nativeLvs, strategy] of [
    ['orfs', false, 'buffer_isolation'], ['orfs-sky130hd', true, 'diode'], ['orfs-gf180', true, 'diode'],
  ]) {
    const [row] = flowCapabilities(profile);
    assert.equal(row.capabilities.nativeLvs, nativeLvs);
    assert.equal(row.capabilities.antennaRepairMode, strategy);
  }
});

test('registry rejects incompatible private formats and freezes script content', async (t) => {
  const {confirmedFlow, resolveFlow, flowCapabilities} = await import(
    '../../engine/runner/flow-profiles.mjs'
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-registry-'));
  const file = path.join(root, 'registry.json');
  const fixture = path.join(__dirname, '../examples/flow');
  fs.cpSync(fixture, root, {recursive: true});
  const previous = process.env.CHIPGO_FLOW_REGISTRY;
  process.env.CHIPGO_FLOW_REGISTRY = file;
  t.after(() => {
    if (previous === undefined) delete process.env.CHIPGO_FLOW_REGISTRY;
    else process.env.CHIPGO_FLOW_REGISTRY = previous;
    fs.rmSync(root, {recursive: true, force: true});
  });
  assert.equal(flowCapabilities('orfs')[0].interfaces.cts.outputs.design, 'odb');
  const profile = resolveFlow('script-demo');
  assert.equal(flowCapabilities('script-demo')[0].routeProbe, false);
  assert.deepEqual(profile.stages.extracted_sta, ['extract', 'sta']);
  fs.appendFileSync(path.join(root, 'adapter.py'), '\n# updated fixture\n');
  assert.notEqual(resolveFlow('script-demo').digest, profile.digest);
  const version = path.join(root, 'versions', 'v1');
  fs.mkdirSync(version, {recursive: true});
  fs.writeFileSync(path.join(version, 'flow-profile.json'), JSON.stringify(profile));
  const task = {version: 1, definition: {flowProfile: profile.id, flowDigest: profile.digest}};
  assert.deepEqual(confirmedFlow(root, task), profile);
  fs.writeFileSync(
    path.join(version, 'flow-profile.json'),
    JSON.stringify({...profile, testOnly: false}),
  );
  assert.throws(() => confirmedFlow(root, task), /Frozen flow/);
  const registry = JSON.parse(fs.readFileSync(file));
  assert.equal(flowCapabilities('script-ssh-demo')[0].sshTarget, 'lab');
  registry.adapters.route.probeCommand = ['{python}', '{script}', '--probe'];
  registry.adapters.route.repairParameters = {FILLERS: {type: 'integer', min: 0, max: 1}};
  fs.writeFileSync(file, JSON.stringify(registry));
  const caps = flowCapabilities('script-demo')[0];
  assert.equal(caps.routeProbe, true);
  assert.equal(caps.repairParameters.FILLERS.stage, 'route');
  registry.sshTargets.lab.root = '/tmp/../elsewhere';
  fs.writeFileSync(file, JSON.stringify(registry));
  assert.throws(() => resolveFlow('script-ssh-demo'), /Invalid SSH target/);
  registry.adapters.placement.inputs.design = 'another-db';
  fs.writeFileSync(file, JSON.stringify(registry));
  assert.throws(() => resolveFlow('script-demo'), /placement: incompatible handoff design/);
});

test('every built-in process has a matching Host, engine, asset lock and distribution entry', async () => {
  const {platformFiles} = await import('../../engine/runner/platform-files.mjs');
  const {PDK_PLATFORMS, DEFAULT_PDK} = await import('../../engine/runner/platforms.mjs');
  const {resolveFlow} = await import('../../engine/runner/flow-profiles.mjs');
  const inventory = require('../../engine/runner/engine-inventory.json');
  const {createHash} = require('node:crypto');
  const {execFileSync} = require('node:child_process');
  const root = path.resolve(__dirname, '../../engine/chipgo_engine');
  const index = require('../../engine/chipgo_engine/platforms/index.json');
  assert.deepEqual(Object.keys(PDK_PLATFORMS), index.ids);
  assert.equal(DEFAULT_PDK, index.default);
  assert.deepEqual(inventory.filter(file => file.startsWith('platforms/') && file.endsWith('.json')).sort(),
    [...platformFiles].sort());
  const keys = value => Object.keys(value).sort();
  const reference = PDK_PLATFORMS[DEFAULT_PDK];
  for (const [id, item] of Object.entries(PDK_PLATFORMS)) {
    const folder = 'platforms/' + id + '/';
    assert.deepEqual(keys(item), keys(reference));
    assert.deepEqual(keys(item.files), keys(reference.files));
    assert.deepEqual(keys(item.capabilities), keys(reference.capabilities));
    assert.equal(resolveFlow(item.profile).technology.pdk, id);
    const rules = {...item.localRules};
    if (item.signoffBundle) rules[item.signoffBundle.file] = item.signoffBundle.sha256;
    for (const [name, digest] of Object.entries(item.implementationAssets)) rules['platforms/'+name] = digest;
    for (const [name, digest] of Object.entries(rules)) {
      assert.ok(name.startsWith(folder) && inventory.includes(name), name);
      assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex'), digest);
    }
    const probe = [
      'import json,common,lvs_check',
      'print(json.dumps([common.PLATFORM,common.TECHNOLOGY,lvs_check.check_deck()]))',
    ].join(';');
    const out = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B','-c',probe],
      {cwd:root, encoding:'utf8', env:{...process.env, CHIPGO_ORFS_PROFILE:item.profile}});
    const [platform, config, lvsDigest] = JSON.parse(out);
    assert.equal(platform, id);
    assert.deepEqual(config, item);
    assert.equal(lvsDigest, (item.signoffBundle?.members ?? {...item.assetHashes,...item.localRules})[item.lvs.deck]);
  }
});

test('tool bindings pin scripts and converter, publish capabilities and reject unsafe or ambiguous mappings',async t=>{
  const {resolveFlow,flowCapabilities}=await import('../../engine/runner/flow-profiles.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-tool-binding-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.cpSync(path.join(__dirname,'../examples/flow'),root,{recursive:true});
  const file=path.join(root,'registry.json');
  const data={...JSON.parse(fs.readFileSync(file,'utf8')),file};
  const pin=()=>resolveFlow('script-demo',data);
  const spec=data.adapters.synthesis;
  spec.command=['vendor','-file','{script}'];
  spec.script='step.tcl';
  fs.writeFileSync(path.join(root,'step.tcl'),'puts $::chipgo::requestFile');
  const parser=path.join(root,'convert.py');
  fs.writeFileSync(parser,'# converter');
  const binding=spec.binding={
    driver:'tcl',
    artifacts:{netlist:'results/netlist.v',constraints:'results/constraints.sdc'},
    postprocess:{script:'convert.py',command:['{python}','{script}']},
    reports:[{file:'slack.rpt',format:'text',metrics:[{key:'hold_ns',field:'Hold',unit:'ns',scale:0.001,corner:'typical'}]},
      {file:'details.json',format:'timing-paths-v1'}],
    layout:{file:'view.json',format:'chipgo-v1'},
  };
  data.technologies.demo.defaultDriver=['invalid;pin','Y'];
  assert.throws(pin,/Incomplete technology/);
  data.technologies.demo.defaultDriver=['DRV_X2','Q'];
  const frozen=pin();
  assert.deepEqual(frozen.technology.defaultDriver,['DRV_X2','Q']);
  const caps=flowCapabilities('script-demo',frozen)[0].bindings.synthesis;
  assert.equal(caps.driver,'tcl');
  assert.deepEqual(caps.reportFormats,['text','timing-paths-v1']);
  assert.equal(caps.layout,'chipgo-v1');
  assert.ok(!JSON.stringify(caps).includes('converter'));
  fs.writeFileSync(parser,'# replacement');
  assert.notEqual(pin().digest,frozen.digest);
  assert.equal(frozen.adapters.synthesis.binding.postprocess.scriptContent,'# converter');
  const before=pin().digest;
  fs.appendFileSync(path.join(root,'step.tcl'),'\n# updated');
  assert.notEqual(pin().digest,before);
  assert.ok(!Object.hasOwn(binding.postprocess,'scriptContent'));
  for(const patch of [
    {reports:[{file:'result.json',format:'markers-v1'}]},
    {layout:{file:'Execution.json',format:'chipgo-v1'}},
    {driver:'unknown'}, {artifacts:{netlist:'a.v'}}, {reports:[{file:'../outside',format:'markers-v1'}]},
    {reports:[{file:'file',format:'json',metrics:[{key:'hold_ns',field:['WNS'],unit:'ps'}]}]},
    {layout:{file:'/tmp/external',format:'chipgo-v1'}}, {postprocess:{command:['missing']}},
  ]){
    spec.binding={...binding,...patch};
    assert.throws(pin,/Invalid tool binding/);
  }
  spec.binding=binding;
  data.adapters.checker.binding={artifacts:{}};
  assert.throws(pin,/Verifier requires/);
});

test('registered Host and snapshot load without any built-in engine or technology files', async t => {
  const {pathToFileURL} = require('node:url');
  const source = path.resolve(__dirname, '../..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-isolated-host-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const inventory = require('../../engine/runner/engine-inventory.cjs');
  const files = inventory.engineFiles(path.join(source,'engine/chipgo_engine'), {adapters:{}});
  for (const name of [...files.map(file=>'engine/chipgo_engine/'+file), 'plugins/dsh/agent','plugins/dsh/shared','core/src','core/package.json','engine/runner']) {
    fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});
    fs.cpSync(path.join(source,name),path.join(root,name),{recursive:true});
  }
  fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'junction');
  const load = file => import(pathToFileURL(path.join(root,file)).href);
  const {resolveFlow} = await load('engine/runner/flow-profiles.mjs');
  const {hostFingerprint} = await load('plugins/dsh/agent/src/host-fingerprint.mjs');
  await load('plugins/dsh/agent/src/host.mjs');
  const file = path.join(source,'desktop/examples/flow/registry.json');
  const profile = resolveFlow('script-demo',{...JSON.parse(fs.readFileSync(file)),file},{mode:'local'});
  assert.equal(profile.id,'script-demo');
  assert.match(hostFingerprint(root,profile),/^[a-f0-9]{64}$/);
  assert.deepEqual(inventory.engineFiles(path.join(root,'engine/chipgo_engine'),profile),files);
  assert.throws(()=>inventory.engineFiles(path.join(root,'engine/chipgo_engine')), /Missing engine release sources/);
  assert.throws(()=>resolveFlow('orfs'), /Cannot find module/);
});

test('registered repair history requires a sealed report and ignores conflicting OpenROAD results', async t => {
  const {repairCandidates} = await import('../../plugins/dsh/agent/src/repair-candidates.mjs');
  const {digest} = await import('../../engine/runner/project.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-measurements-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  function write(name,data) {
    const file=path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(data));
    return digest(file);
  }
  const attempt='attempt-01/';
  const report='steps/synthesis/0-synthesis/timing.rpt';
  write('manifest.json',{flowProfile:{id:'vendor',adapters:{},technology:{corners:['slow']}},
    tool_identity:{version:'v1'}});
  const inputLock=write(attempt+'input-lock.json',{});
  write(attempt+'input/runs/flow/final/metrics.json',{'timing__setup__ws__corner:typical':42});
  const sha256=write(attempt+report,{value:-0.3});
  const synthesis=write(attempt+'synthesis-execution.json',{stage:'synthesis',passed:true,
    metrics:[{key:'setup_ns',unit:'ns',value:-0.3,corner:'slow',report,sha256}]});
  write(attempt+'checkpoints/synthesis.json',{stage:'synthesis',inputLock,completedReceipts:{synthesis},
    toolIdentity:{version:'v1'},files:{[report]:sha256}});
  const candidate=()=>repairCandidates(root,'dsh-test').candidates[0];
  assert.equal(candidate().metrics.setupNs.value,-0.3);
  assert.equal(candidate().metrics.setupNs.corner,'slow');
  assert.equal(candidate().checkpoint[0].stage,'synthesis');
  assert.equal(candidate().accepted,false);
  write(attempt+report,{value:2});
  assert.equal(candidate().metrics.setupNs,null);
});
