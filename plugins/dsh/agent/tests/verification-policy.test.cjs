const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

test('strict early verification is frozen into admitted input without changing the functional contract',async()=>{
  const {createVersion,enforceRequirements}=await import('../../../../engine/runner/task.mjs');
  const {prepareDesign}=await import('../../../../engine/runner/design.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-policy-'));
  try{
    const source=path.join(root,'source');fs.mkdirSync(source);
    fs.writeFileSync(path.join(source,'core.v'),'module core(input clk,input a,output q);assign q=a;endmodule');
    fs.writeFileSync(path.join(source,'tb.v'),'module tb;initial begin $display("FUNCTIONAL_PASS checks=1");$finish;end endmodule');
    const vault=path.join(root,'task');
    const t=createVersion(vault,source,{functionalSpec:'identity bit',interfaceSpec:'clk/a/q',period:20,limits:{}});
    const design={sources:['core.v'],top:'core',clock:'clk',period:20,testbench:'tb.v'};
    const admit=n=>prepareDesign({projectFolder:t.workFolder,traceDir:path.join(root,n)},design);
    const strict=admit('strict');
    const first=enforceRequirements(vault,strict,{verificationPolicy:'pre-pnr'});
    assert.equal(JSON.parse(fs.readFileSync(path.join(strict.dir,'task-requirements.json'))).verificationPolicy,'pre-pnr');
    const retry=enforceRequirements(vault,admit('retry'));
    assert.equal(retry.verificationPolicy,'pre-pnr');
    assert.equal(first.requirementHash,retry.requirementHash);
    assert.throws(()=>enforceRequirements(vault,admit('switch'),{verificationPolicy:'adaptive-pre-pnr'}),/VERIFICATION_POLICY_FROZEN/);
    const invalid=admit('invalid');
    assert.throws(()=>enforceRequirements(vault,invalid,{verificationPolicy:'pretend-pass'}),/VERIFICATION_POLICY_FROZEN/);
    assert.equal(fs.existsSync(path.join(invalid.dir,'task-requirements.json')),false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('new task defaults to renewable verification while historical policies stay frozen', async()=>{
  const {verificationPolicy}=await import('../../../../core/src/policy/verification-policy.mjs');
  assert.equal(verificationPolicy(),'progress-adaptive-post-route');
  for(const previous of ['pre-pnr','rtl-simulation-before-synthesis','post-route','adaptive-pre-pnr','progress-adaptive-pre-pnr']) {
    assert.equal(verificationPolicy(undefined,previous),previous);
    assert.throws(()=>verificationPolicy('progress-adaptive-post-route',previous),/VERIFICATION_POLICY_FROZEN/);
  }
});

test('unchanged budget stop is recognized before start and ignores changed verifier or receipt',async()=>{
  const {unchangedVerificationStop}=await import('../src/verification-recovery.mjs');
  const {digest}=await import('../../../../engine/runner/project.mjs');
  const {continuation}=await import('../../../../engine/runner/recovery.mjs');
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-verification-recovery-'));
  try{
    const put=(rel,content)=>{const file=path.join(workspace,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof content==='string'?content:JSON.stringify(content));return file;};
    const config={DESIGN_NAME:'top',CLOCK_PERIOD:20};
    const identity={id:'task',version:1,requirementHash:'contract',verificationPolicy:'adaptive-pre-pnr'};
    const source=put('desktop/eda/engine.py','# verifier');
    const pins={image:'example',image_id:'sha256:test',platform:'nangate45'};
    put('desktop/eda/orfs-lock.json',pins);
    const input=put('new/config.json',config);
    const job=path.join(workspace,'dsh-prior');
    const receipt='attempt-01/synthesis-functional/verdict.json';
    const proof=put('dsh-prior/'+receipt,{passed:false,status:'budget_exhausted'});
    put('dsh-prior/attempt-01/synthesis-functional/seal.json',{result:receipt,files:{[receipt]:digest(proof)}});
    put('dsh-prior/attempt-01/input/config.json',config);
    put('dsh-prior/manifest.json',{task:identity,inputs:{'config.json':digest(input)},controller:{'engine.py':digest(source)},
      pins,tool_identity:{image_id:'sha256:test'}});
    const check=(candidate=config,task=identity)=>unchangedVerificationStop([job],{dir:path.dirname(input),config:candidate},task,workspace);
    assert.deepEqual(check(),{tag:'dsh-prior',attempt:'attempt-01',receipt});
    assert.equal(check({...config,CLOCK_PERIOD:21}),null);
    assert.equal(check(config,{...identity,version:2}),null);
    const manifestFile=path.join(job,'manifest.json');
    const previous=fs.readFileSync(manifestFile);
    const manifest=JSON.parse(previous);
    for(const file of ['implementation-parameters.json','flow-stages.json','flow-providers.json',
      'cts_repair_budget.tcl','port_antenna_repair.tcl','synth_netlist_compat.tcl'])
      manifest.controller[file]=digest(put('desktop/eda/'+file,'fixture'));
    const flow=manifest.flowProfile={technology:{pdk:'nangate45'},toolchain:{id:'lab',lock:{
      image:'other',image_id:'sha256:other',simulation_image_id:'sha256:sim',distribution:{repository:'lab'}}}};
    manifest.tool_identity={image_id:'sha256:other',simulation_image_id:'sha256:sim'};
    manifest.pins={image:'other',platform:'nangate45',...manifest.tool_identity};
    const frozen=()=>unchangedVerificationStop([job],{dir:path.dirname(input),config},identity,workspace,flow);
    fs.writeFileSync(manifestFile,JSON.stringify(manifest));
    assert.deepEqual(frozen(),{tag:'dsh-prior',attempt:'attempt-01',receipt});
    manifest.pins.simulation_image_id='changed';
    fs.writeFileSync(manifestFile,JSON.stringify(manifest));
    assert.equal(frozen(),null);
    fs.writeFileSync(manifestFile,previous);
    fs.writeFileSync(source,'# updated verifier');assert.equal(check(),null);
    fs.writeFileSync(source,'# verifier');fs.writeFileSync(proof,'{}');assert.equal(check(),null);
    assert.equal(continuation({stage_failure:{category:'netlist_budget_exhausted'}}),null);
  }finally{fs.rmSync(workspace,{recursive:true,force:true});}
});
