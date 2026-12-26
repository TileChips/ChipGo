const fs=require('node:fs');
const path=require('node:path');
exports.build=async function(root){
  const {createVersion}=await import('../../../engine/runner/task.mjs');
  const {prepareReference,registerReference}=await import('../../../engine/runner/reference-workflow.mjs');
  const {prepareDesign}=await import('../../../engine/runner/design.mjs');
  const source=path.join(root,'source');fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'adder.v'),'module arbitrary_adder(input clk,input [7:0] a,b,output [7:0] q); assign q=a+b; endmodule\n');
  const vault=path.join(root,'vault');
  const task=createVersion(vault,source,{functionalSpec:'Unsigned 8-bit addition modulo 256; combinational output',interfaceSpec:'clk, a[7:0], b[7:0], q[7:0]',period:20});
  prepareReference(vault);
  const ref=path.join(task.workFolder,'acceptance-reference');
  const contract={design_name:'arbitrary_adder',testbench:'tb.v',top:'tb',pass_marker:'FUNCTIONAL_PASS',expected_checks:4,
    data_files:{'vectors.hex':'vectors.hex'},coverage_bins:{overflow:1},scope:'8-bit modular addition, four deterministic public-interface vectors'};
  fs.writeFileSync(path.join(ref,'acceptance.json'),JSON.stringify(contract));
  fs.writeFileSync(path.join(ref,'model.py'),`import argparse\nfrom pathlib import Path\np=argparse.ArgumentParser();p.add_argument('--output',required=True);a=p.parse_args()\nv=[(0,0),(1,2),(255,1),(127,128)]\nPath(a.output).mkdir(parents=True,exist_ok=True)\n(Path(a.output)/'vectors.hex').write_bytes(''.join(f'{x:02x}{y:02x}{(x+y)&255:02x}\\n' for x,y in v).encode())\n`);
  fs.writeFileSync(path.join(ref,'vectors.hex'),'000000\n010203\nff0100\n7f80ff\n');
  fs.writeFileSync(path.join(ref,'tb.v'),`module tb;
reg clk=0; reg [7:0] a,b; wire [7:0] q; reg [23:0] vectors[0:3]; reg [7:0] observed; integer i;
arbitrary_adder dut(clk,a,b,q);
initial begin
 $readmemh("vectors.hex",vectors);
 for(i=0;i<4;i=i+1) begin
  a=vectors[i][23:16]; b=vectors[i][15:8]; #1;
  observed = q;
  if(observed !== vectors[i][7:0]) $fatal(1,"OUTPUT_MISMATCH");
 end
 $display("COVERAGE_HIT overflow count=1");
 $display("FUNCTIONAL_PASS checks=4"); $finish;
end
endmodule
`);
  fs.writeFileSync(path.join(ref,'preflight.json'),JSON.stringify({negative_controls:[{id:'output-stuck-one',failure_marker:'OUTPUT_MISMATCH',force:{signal:'dut.q[0]',value:"1'b1"}}]}));
  const registered=registerReference(vault,'acceptance-reference');
  const {taskState,enforceRequirements}=await import('../../../engine/runner/task.mjs');
  const current=taskState(vault);
  const admission=prepareDesign({projectFolder:current.workFolder,reference:current.acceptance,traceDir:path.join(root,'trace')},
    {sources:['adder.v'],top:'arbitrary_adder',clock:'clk',period:20});
  enforceRequirements(vault,admission,{freeze:false});
  return {vault,ref,registered,admission,task:current};
};
