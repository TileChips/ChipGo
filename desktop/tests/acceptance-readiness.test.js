const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

test('readiness exposes missing contract/reference before any physical run',async()=>{
  const {acceptanceReadiness}=await import('../../engine/runner/acceptance-readiness.mjs');
  const r=acceptanceReadiness({definition:{functionalSpec:'counter'}});
  assert.equal(r.ready,false);
  assert.deepEqual(r.blockers.map(x=>x.code),['CONTRACT_INTERFACESPEC','CONTRACT_CLOCK']);
  assert.ok(r.blockers.every(x=>x.message.startsWith('Specify ')));
});

test('preview validates immutable reference without prematurely freezing requirements',async()=>{
  const {createVersion,enforceRequirements,taskState}=await import('../../engine/runner/task.mjs');
  const {prepareDesign}=await import('../../engine/runner/design.mjs');
  const {acceptanceReadiness}=await import('../../engine/runner/acceptance-readiness.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acceptance-preview-'));
  try{
    const source=path.join(root,'source');fs.mkdirSync(source);
    fs.writeFileSync(path.join(source,'core.v'),'module dut(input clk,output q); assign q=clk; endmodule');
    const vault=path.join(root,'vault');
    const t=createVersion(vault,source,{functionalSpec:'test protocol',interfaceSpec:'clk/q',period:20},require('./fixture-design').reference());
    assert.equal(acceptanceReadiness(t).ready,true);
    const admitted=prepareDesign({workspace:path.resolve(__dirname,'../..'),projectFolder:t.workFolder,traceDir:path.join(root,'trace'),reference:t.acceptance},{sources:['core.v'],top:'dut',clock:'clk',period:20});
    const preview=enforceRequirements(vault,admitted,{freeze:false});
    assert.equal(taskState(vault).requirements,null);
    assert.equal(preview.acceptancePreflightRequired,false);
    assert.equal(preview.verificationPolicy,'progress-adaptive-post-route');
    const frozen=enforceRequirements(vault,admitted);
    assert.equal(preview.requirementHash,frozen.requirementHash);
    fs.appendFileSync(path.join(t.acceptance.dir,'tb.v'),' ');
    assert.equal(acceptanceReadiness(taskState(vault)).ready,false);
  } finally{fs.rmSync(root,{recursive:true,force:true});}
});
