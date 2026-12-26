const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('replacement requires failure review, removes legacy quotas and rejects passed runs',async()=>{
  const {replacementBudget,continuation}=await import('../../engine/runner/recovery.mjs');
  const s={tag:'run-1',attempt:1,stage_index:0,failed:true,reviewed:['failure']};
  for(const budget of [null,0,1,2]) assert.equal(replacementBudget({...s,attempt:100},'Freeze corrected memory inputs',budget),null);
  assert.throws(()=>replacementBudget({...s,reviewed:[]},'repair',2));
  assert.throws(()=>replacementBudget({...s,failed:false},'repair',2));
  assert.throws(()=>replacementBudget(s,'',2));
  assert.throws(()=>replacementBudget({...s,current_verdict:{passed:true}},'repair',2));
  assert.equal(continuation({...s,current_verdict:{passed:true}}),null);
  assert.match(continuation(s).text,/eda_recover[\s\S]+eda_restart\(design, reason\)/);
  assert.notEqual(continuation(s).key,continuation({...s,stage_index:1}).key);
});
test('memory data is frozen from original testbench directory; missing input admission can be retried',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-memory-'));
  try{
    const {prepareDesign}=await import('../../engine/runner/design.mjs');fs.mkdirSync(path.join(root,'verification'));fs.writeFileSync(path.join(root,'core.sv'),'module core;endmodule');
    fs.writeFileSync(path.join(root,'verification/tb.sv'),'module tb;reg [7:0] mem[0:0];initial $readmemh("program.hex",mem);endmodule');
    const spec={projectFolder:root,traceDir:path.join(root,'trace')},design={sources:['core.sv'],top:'core',clock:'clock',period:20,testbench:'verification/tb.sv'};
    assert.throws(()=>prepareDesign(spec,design),/Missing test data/);assert.equal(fs.existsSync(path.join(spec.traceDir,'design-input')),false);
    fs.writeFileSync(path.join(root,'verification/program.hex'),'2a\n');const a=prepareDesign(spec,design),c=JSON.parse(fs.readFileSync(path.join(a.dir,'verification-contract.json')));
    assert.equal(c.data_files[0].target,'program.hex');assert.equal(fs.readFileSync(path.join(a.dir,c.data_files[0].source),'utf8'),'2a\n');
    fs.writeFileSync(path.join(root,'verification/program.hex'),'ff\n');assert.equal(fs.readFileSync(path.join(a.dir,c.data_files[0].source),'utf8'),'2a\n');
    assert.throws(()=>prepareDesign({...spec,traceDir:path.join(root,'bad')},{...design,data_files:{'../escape':'core.sv'}}),/local and relative/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
