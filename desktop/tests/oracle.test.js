const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const workspace=path.resolve(__dirname,'../..');
test('independent maintainer oracle rejects incorrect RTL even when agent self-test prints PASS',require('./integration-environment').verifier,async()=>{
 const {createVersion,enforceRequirements}=await import('../../engine/runner/task.mjs'),{prepareDesign}=await import('../../engine/runner/design.mjs'),root=fs.mkdtempSync(path.join(workspace,'desktop/.runtime/oracle-test-')),vault=path.join(root,'vault');
 const t=createVersion(vault,require('../../engine/tests/fixtures/design.cjs')(),{period:30},require('../../engine/tests/fixtures/design.cjs').reference());
 const rtl=path.join(t.workFolder,'src/dut.v');let text=fs.readFileSync(rtl,'utf8');assert.ok(text.includes('q <= a & b'));fs.writeFileSync(rtl,text.replace('q <= a & b','q <= a | b'));
 fs.writeFileSync(path.join(t.workFolder,'verification/tb.v'),'module tb;initial begin $display("FUNCTIONAL_PASS");$finish;end endmodule');
 const a=prepareDesign({workspace,projectFolder:t.workFolder,traceDir:path.join(root,'trace')},{config:'config.json',testbench:'verification/tb.v'});enforceRequirements(vault,a);
 const {linuxPath:lp,run:runLinux}=require('./integration-environment');
 const script="import sys,json;from pathlib import Path;sys.path.insert(0,sys.argv[1]);from functional import verify;a=verify(sys.argv[2],Path(sys.argv[3])/'self');b=verify(sys.argv[2],Path(sys.argv[3])/'fixed',acceptance=True);print(json.dumps({'self':a['passed'],'fixed':b['passed'],'fixed_error':b.get('error')}))";
 const r=JSON.parse(runLinux(['python3','-c',script,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(root)],{encoding:'utf8',timeout:120000}));assert.equal(r.self,true);assert.equal(r.fixed,false);
 fs.writeFileSync(path.join(workspace,'desktop/.runtime/independent-oracle-0.10.1.json'),JSON.stringify({test:r,actualDocker:true,acceptanceHash:t.acceptance.packageHash,input:'deliberately incorrect logic',root},null,2));
});

