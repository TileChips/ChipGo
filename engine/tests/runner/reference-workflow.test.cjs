const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {build}=require('../fixtures/reference-adder.cjs');
test('arbitrary unlisted design can seal a reference, repair before admission, and cannot weaken frozen acceptance',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reference-workflow-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const f=await build(root);
  const {registerReference}=await import('../../runner/reference-workflow.mjs');
  const {enforceRequirements,taskState}=await import('../../runner/task.mjs');
  assert.equal(f.registered.registered,true);
  assert.equal(f.registered.ready,false,'registration is not qualification');
  assert.equal(f.task.acceptance.source,'specification-reference');
  assert.equal(taskState(f.vault).requirements,null);
  fs.appendFileSync(path.join(f.ref,'SPEC.md'),'\nMore protocol detail.\n');
  const next=registerReference(f.vault,'acceptance-reference');
  assert.notEqual(next.packageHash,f.registered.packageHash);
  assert.ok(fs.existsSync(f.task.acceptance.dir),'old candidate remains immutable');
  enforceRequirements(f.vault,f.admission);
  assert.throws(()=>registerReference(f.vault,'acceptance-reference'),/REFERENCE_FROZEN/);
});
test('reference registration rejects DUT-capture provenance, path escape and tampered vector hashes',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reference-invalid-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const f=await build(root);
  const {registerReference}=await import('../../runner/reference-workflow.mjs');
  const file=path.join(f.ref,'reference.json'),m=JSON.parse(fs.readFileSync(file));
  for(const changes of [{basis:'dut-capture'},{model:'../adder.py'},{specification:{functionalSpec:'weaker'}}]){
    fs.writeFileSync(file,JSON.stringify({...m,...changes}));
    assert.throws(()=>registerReference(f.vault,'acceptance-reference'));
  }
  fs.writeFileSync(file,JSON.stringify(m));
  const cfile=path.join(f.ref,'acceptance.json'),c=JSON.parse(fs.readFileSync(cfile));
  fs.writeFileSync(cfile,JSON.stringify({...c,test_vector_hash:'0'.repeat(64)}));
  assert.throws(()=>registerReference(f.vault,'acceptance-reference'),/ORACLE_IDENTITY_INVALID/);
});

test('reference simulator inherits design choice and freezes it; explicit reference choice wins',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reference-simulator-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const f=await build(root);
  const {enforceRequirements}=await import('../../runner/task.mjs');
  const file=path.join(f.admission.dir,'verification-contract.json');
  const c=JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file,JSON.stringify({...c,simulator:'verilator'}));
  enforceRequirements(f.vault,f.admission);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.admission.dir,'acceptance-contract.json'))).simulator,'verilator');
  fs.writeFileSync(file,JSON.stringify({...c,simulator:'iverilog'}));
  assert.throws(()=>enforceRequirements(f.vault,f.admission),/Task requirements changed/);
  const g=await build(path.join(root,'explicit'));
  const taskFile=path.join(g.vault,'task.json');
  const task=JSON.parse(fs.readFileSync(taskFile));task.acceptance.contract.simulator='iverilog';
  fs.writeFileSync(taskFile,JSON.stringify(task));
  const selfFile=path.join(g.admission.dir,'verification-contract.json');
  fs.writeFileSync(selfFile,JSON.stringify({...JSON.parse(fs.readFileSync(selfFile)),simulator:'verilator'}));
  enforceRequirements(g.vault,g.admission);
  assert.equal(JSON.parse(fs.readFileSync(path.join(g.admission.dir,'acceptance-contract.json'))).simulator,'iverilog');
});

test('failed reference admission never freezes task requirements', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-freeze-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const {vault, task, admission} = await build(root);
  const {enforceRequirements, taskState} = await import('../../runner/task.mjs');
  const file = Object.keys(task.acceptance.files)[0];
  fs.appendFileSync(path.join(task.acceptance.dir, file), ' ');
  assert.throws(() => enforceRequirements(vault, admission), /identity changed/);
  assert.equal(taskState(vault).requirements, null);
  assert.equal(fs.existsSync(path.join(vault, 'versions', 'v'+task.version, 'requirements.json')), false);
});
