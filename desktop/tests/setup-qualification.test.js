const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('the distributed engine excludes design sources and qualification requires external input', () => {
  const files = require('../../engine/runner/engine-inventory.json');
  for (const name of files) {
    assert.doesNotMatch(name, /\.(?:svh?|vh?|vhdl?|sdc|gds|def)(?:\.gz)?$/i);
    assert.notEqual(path.basename(name),'config.json');
  }
  const {spawnSync} = require('node:child_process');
  const command = path.resolve(__dirname,'../../engine/chipgo_engine/setup_sample.py');
  const run = (...args) => spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B',command,...args],{encoding:'utf8'});
  const missing = run('--output',os.tmpdir());
  assert.equal(missing.status,2,missing.stderr);
  assert.match(missing.stderr,/--input-dir/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-qualification-input-'));
  try {
    const out = path.join(root,'attempt');
    const args = ['--input-dir',root,'--output',out];
    assert.match(run(...args).stderr,/config\.json/);
    fs.writeFileSync(path.join(root,'config.json'),'{}');
    assert.match(run(...args).stderr,/outside the input project/);
    assert.equal(fs.existsSync(out),false);
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('qualification verifies GDS, DRC and LVS files inside the sample attempt', async t => {
  const {readSampleResults} = await import('../scripts/setup-qualification.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-qualification-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const attempt = path.join(root, 'attempt-01');
  fs.mkdirSync(attempt);
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({benchmark:'chipgo-setup-sample'}));
  const gds = 'sealed layout';
  const drc = 'DRC report';
  const lvs = 'LVS report';
  for (const [name, bytes] of Object.entries({'out.gds':gds, 'out.lyrdb':drc, 'out.lvsdb':lvs})) {
    fs.writeFileSync(path.join(attempt, name), bytes);
  }
  const verdict = {
    passed:true, verifier_exit:0, artifacts:{gds:{path:'out.gds', sha256:hash(gds)}},
    layout_verification:{report:'out.lyrdb', report_sha256:hash(drc), gds_sha256:hash(gds), violations:0},
    lvs_verification:{report:'out.lvsdb', report_sha256:hash(lvs), gds_sha256:hash(gds), passed:true, top_matched:true},
    lvs_pass:true,
  };
  const writeVerdict = value => fs.writeFileSync(path.join(attempt, 'verdict.json'), JSON.stringify(value));
  writeVerdict(verdict);
  assert.equal((await readSampleResults(root)).lvsPassed, true);
  for (const [name, bytes] of [['out.gds',gds], ['out.lyrdb',drc], ['out.lvsdb',lvs]]) {
    const file = path.join(attempt, name);
    fs.unlinkSync(file);
    await assert.rejects(readSampleResults(root), {code:'ENOENT'});
    fs.writeFileSync(file, 'tampered');
    await assert.rejects(readSampleResults(root), /differs from the independent verifier/);
    fs.writeFileSync(file, bytes);
  }
  for (const patch of [{report:'../out.lvsdb'}, {gds_sha256:hash('different layout')}]) {
    writeVerdict({...verdict, lvs_verification:{...verdict.lvs_verification, ...patch}});
    await assert.rejects(readSampleResults(root), /Invalid sample evidence path|differs from the independent verifier/);
  }
  const pdk='nangate45';
  const {files}=require('../../engine/runner/platform-registry.cjs')[pdk];
  const setPlatform=platform=>fs.writeFileSync(path.join(root,'manifest.json'),
    JSON.stringify({benchmark:'chipgo-setup-sample',pins:{platform}}));
  const mode='skipped_non_native';
  const skipped={...verdict,physical_pass:true,timing_pass:true,electrical_pass:true,
    layout_verification:{...verdict.layout_verification,deck:files.drc},
    lvs_pass:null,lvs_mode:mode,lvs_verification:null,
    verification_scope:{platform:pdk,lvs:'skipped',lvs_mode:mode},
    physical_checks:{lvs:{status:'skipped',reason:mode}}};
  fs.unlinkSync(path.join(attempt,'out.lvsdb'));
  setPlatform(pdk);
  writeVerdict(skipped);
  const row=await readSampleResults(root);
  assert.equal(row.lvsPassed,null);
  assert.equal(row.lvsMode,mode);
  assert.equal(row.platform,pdk);
  for(const patch of [{lvs_pass:true},{electrical_pass:false},{physical_checks:{}},{verification_scope:{}},
                      {lvs_verification:verdict.lvs_verification}]) {
    writeVerdict({...skipped,...patch});
    await assert.rejects(readSampleResults(root),/no valid non-native LVS/);
  }
  for(const platform of ['gf180','sky130hd','other']) {
    setPlatform(platform);
    writeVerdict({...skipped,verification_scope:{...skipped.verification_scope,platform}});
    await assert.rejects(readSampleResults(root),/no valid non-native LVS/);
  }
});

test('public candidates require Windows and Ubuntu plus default-policy install and upgrade', async () => {
  const {setupBuildSelection,validSetupQualificationRun} = await import('../scripts/verify-setup-release.mjs');
  const version = '1.9.5-beta.1';
  assert.deepEqual(setupBuildSelection(version), {targets:['windows-x64','linux-x64'],modes:['online']});
  const digest = 'a'.repeat(64);
  const identity = {installer:{sha256:digest},manifestFile:{sha256:digest},mode:'online',version};
  const run = {installerSha256:digest,toolchainManifestSha256:digest,cleanDevice:true,network:'connected',
    verifiedPayloadCache:false,defaultSystemPolicy:true,hostReady:true,workbenchReady:true,
    upgrade:{fromVersion:'1.9.4',hostReady:true,workbenchReady:true,dataPreserved:true},
    verdict:{passed:true,verifierExit:0,drcPassed:true,lvsPassed:true,gdsSha256:digest,reportSha256:digest}};
  assert.equal(validSetupQualificationRun(run,identity), true);
  const skipped={...run.verdict,lvsPassed:null,lvsMode:'skipped_non_native',platform:'nangate45'};
  assert.equal(validSetupQualificationRun({...run,verdict:skipped},identity),true);
  for (const patch of [{platform:'sky130hd'},{platform:'gf180'},{platform:undefined},{lvsPassed:true},
                       {lvsMode:'skipped_drc_failed'},{drcPassed:false},{lvsPassed:false}])
    assert.equal(validSetupQualificationRun({...run,verdict:{...skipped,...patch}},identity),false);
  assert.equal(validSetupQualificationRun({...run,verifiedPayloadCache:true},identity), false);
  assert.equal(validSetupQualificationRun({...run,defaultSystemPolicy:false},identity), false);
  assert.equal(validSetupQualificationRun({...run,upgrade:{...run.upgrade,dataPreserved:false}},identity), false);
  assert.equal(validSetupQualificationRun({...run,upgrade:{...run.upgrade,fromVersion:'9.0.0'}},identity), false);
  const collaboratorRun = {...run,cleanDevice:false,cleanProfile:true,freshToolchain:true,verifiedPayloadCache:true,defaultSystemPolicy:false};
  const privateIdentity = {...identity,privateCollaborators:true};
  assert.equal(validSetupQualificationRun(collaboratorRun,identity), false);
  assert.equal(validSetupQualificationRun(collaboratorRun,privateIdentity), true);
  assert.equal(validSetupQualificationRun({...collaboratorRun,freshToolchain:false},privateIdentity), false);
  assert.equal(validSetupQualificationRun({...collaboratorRun,upgrade:undefined},privateIdentity), false);
  assert.equal(validSetupQualificationRun({...collaboratorRun,verdict:{...run.verdict,lvsPassed:false}},privateIdentity), false);
});
