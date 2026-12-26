const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const workspace=path.resolve(__dirname,'../..'),temp=()=>fs.mkdtempSync(path.join(workspace,'desktop/.runtime/transport-test-'));
test('reused transport audits shell changes, observes external edits and leaves unchanged files untouched',require('./integration-environment').container(),async()=>{
  const {ProjectTools}=await import('../../engine/runner/project.mjs');const root=temp(),source=path.join(root,'project'),trace=path.join(root,'trace');fs.mkdirSync(source);fs.mkdirSync(trace);fs.writeFileSync(path.join(source,'rtl.sv'),'original');fs.writeFileSync(path.join(source,'stim.bin'),Buffer.from([0,255]));
  const taskDir=path.join(root,'vault');
  const {workFolder}= (await import('../../engine/runner/task.mjs')).createVersion(taskDir,source);
  const p=new ProjectTools({workspace,taskDir,projectFolder:workFolder,traceDir:trace,allowEda:true,provider:{distro:'Ubuntu'}});
  try{
    const first=await p.run({program:'python3',args:['-c',"import numpy,shutil;assert shutil.which('g++');print(numpy.__version__)"]});assert.equal(first.returncode,0);assert.equal(p.search({path:'rtl.sv',query:'original'}).results[0].line,1);const stage=p.staged.dir,mtime=fs.statSync(path.join(workFolder,'rtl.sv')).mtimeMs;
    const second=await p.run({program:'python3',args:['-c',"from pathlib import Path;assert Path('rtl.sv').read_text()=='original';Path('stim.bin').write_bytes(bytes([0,12]));Path('new.sv').write_text('new')"]});
    assert.equal(second.returncode,0,second.tail);assert.equal(second.transportReused,true);assert.equal(p.staged.dir,stage);assert.equal(fs.statSync(path.join(workFolder,'rtl.sv')).mtimeMs,mtime);assert.deepEqual(second.changes.map(c=>c.path).sort(),['new.sv','stim.bin']);
    fs.writeFileSync(path.join(workFolder,'rtl.sv'),'external');fs.unlinkSync(path.join(workFolder,'new.sv'));
    const third=await p.run({program:'python3',args:['-c',"from pathlib import Path;assert Path('rtl.sv').read_text()=='external',Path('rtl.sv').read_text();assert not Path('new.sv').exists(),'deleted file still visible';Path('rtl.sv').unlink()"]});
    assert.equal(third.returncode,0,third.tail);assert.equal(third.changes[0].deleted,true);assert.equal(third.changeTracking,'complete-within-declared-scope');const {environment}=await import('../../engine/runner/environment.mjs');const env=await environment(p);if(!env.synlig){
      assert.equal(env.expressionWidthProbe.status,'not-tested');
      assert.match(env.synlig_probe,/synlig|yosys missing/i);
    } else {
      assert.equal(env.expressionWidthProbe.status,'measured');assert.equal(env.expressionWidthProbe.inlineCastMatches,false);assert.equal(env.expressionWidthProbe.explicitWidthMatches,true);assert.match(env.frontendCaution,/SAME frozen oracle/);}
    assert.equal((await environment(p)).cached,true);
  }finally{p.dispose();}
});
test('transport rejects concurrent external modifications without overwriting them',async()=>{
  const {stageDirectory,syncDirectory}=await import('../../engine/runner/transport.mjs');const root=temp(),source=path.join(root,'project');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'rtl.v'),'before');const stage=await stageDirectory(source,{workspace,provider:{distro:'Ubuntu'}});
  try{fs.writeFileSync(path.join(stage.dir,'rtl.v'),'command');fs.writeFileSync(path.join(source,'rtl.v'),'external');assert.throws(()=>syncDirectory(stage),/without overwriting/);assert.equal(fs.readFileSync(path.join(source,'rtl.v'),'utf8'),'external');}finally{stage.dispose();}
});
test('discovery checkpoints guide decisions without stopping tools or setting a request budget',async()=>{
  const {ProgressTracker}=await import('../../engine/runner/progress.mjs');const p=new ProgressTracker(temp());let r;for(let i=0;i<24;i++)r=p.record('project_read',{text:'evidence'});assert.equal(r.progressCheckpoint.discoveryCalls,24);assert.equal(r.text,'evidence');p.record('task_note',{});assert.equal(p.record('project_run',{}).progressCheckpoint,undefined);
  const {authorize}=await import('../../engine/runner/access.mjs');await assert.rejects(authorize('read-only','eda_environment',{},()=>{},{}),/Read-only/);
});
for (const simulator of ['verilator','iverilog']) test(simulator+' checks timed assertions or explicitly rejects unsupported timing',require('./integration-environment').verifier,async()=>{
  const {createVersion,enforceRequirements}=await import('../../engine/runner/task.mjs'),{prepareDesign}=await import('../../engine/runner/design.mjs');const r=temp(),source=path.join(r,'source');fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'core.sv'),simulator==='iverilog' ? 'module core(input logic clk,en,input logic [7:0] d,output logic [7:0] q);always_ff @(posedge clk) if(en) q<=d;endmodule' : 'package data_pkg; typedef struct packed {logic [7:0] v;} data_t; endpackage\nmodule core(input logic clk,en,input data_pkg::data_t d,output data_pkg::data_t q);always_ff @(posedge clk) if(en) q<=d;endmodule');
  fs.writeFileSync(path.join(source,'tb.sv'),'module tb;logic clk=0,en=1;logic[7:0] d=17,q;core u(clk,en,d,q);always #5 clk=~clk;initial begin @(posedge clk);#1;assert(q==17) else $fatal;en=0;d=19;@(posedge clk);#1;assert(q==17) else $fatal;$display("FUNCTIONAL_PASS");$finish;end endmodule');
  const taskDir=path.join(r,'task'),t=createVersion(taskDir,source,{period:10}),a=prepareDesign({workspace,projectFolder:t.workFolder,traceDir:path.join(r,'trace')},{sources:['core.sv'],top:'core',clock:'clk',period:10,testbench:'tb.sv',simulator});enforceRequirements(taskDir,a);
  const {linuxPath:lp,run:runLinux}=require('./integration-environment');
  const replaceTest = text => runLinux(['python3','-c','import sys,pathlib; pathlib.Path(sys.argv[1]).write_text(sys.argv[2])',lp(path.join(a.dir,'tb.sv')),text],{encoding:'utf8'});
  const script="import sys,json;sys.path.insert(0,sys.argv[1]);from functional import verify;v=verify(sys.argv[2],sys.argv[3]);print(json.dumps({'passed':v['passed'],'error':v.get('error'),'simulator':v.get('simulator')}))";
  const v=JSON.parse(runLinux(['python3','-c',script,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(path.join(r,'good'))],{encoding:'utf8',timeout:180000}));assert.equal(v.simulator,simulator);
  if (simulator==='verilator' && !v.passed && fs.existsSync(path.join(r,'good/verilator.log')) &&
      fs.readFileSync(path.join(r,'good/verilator.log'),'utf8').includes('Timed HDL testbenches require Verilator 5')) {
    // Version 4 must reject timed tests without silently removing delays.
    assert.equal(fs.existsSync(path.join(r,'good/simulation.log')),false);
    return;
  }
  assert.equal(v.passed,true,JSON.stringify(v));
  const netlist=path.join(r,'mapped.v');fs.writeFileSync(netlist,'module core(input clk,en,input[7:0]d,output[7:0]q);wire[7:0]n;genvar i;generate for(i=0;i<8;i=i+1)begin MUX2_X1 m(.A(q[i]),.B(d[i]),.S(en),.Z(n[i]));DFF_X1 f(.CK(clk),.D(n[i]),.Q(q[i]));end endgenerate endmodule');
  const gateScript="import sys,json;from pathlib import Path;sys.path.insert(0,sys.argv[1]);from functional import verify;from orfs_flow import gate_models;models=Path(sys.argv[4]).parent;v=verify(sys.argv[2],sys.argv[3],netlist=sys.argv[4],cell_models=gate_models(models,models));print(json.dumps({'passed':v['passed'],'error':v.get('error')}))";
  const gate=JSON.parse(runLinux(['python3','-c',gateScript,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(path.join(r,'gate')),lp(netlist)],{encoding:'utf8',timeout:180000}));assert.equal(gate.passed,true,JSON.stringify(gate));
  const headerDir=path.join(a.dir,'runs/flow/05-yosys-jsonheader');fs.mkdirSync(headerDir,{recursive:true});fs.writeFileSync(path.join(headerDir,'core.h.json'),JSON.stringify({modules:{core:{parameter_default_values:{LAT:'00000000000000000000000000000010'}}}}));
  const originalNetlist=fs.readFileSync(netlist,'utf8'),originalTb=fs.readFileSync(path.join(a.dir,'tb.sv'),'utf8');replaceTest(originalTb.replace('core u','core #(.LAT(2)) u'));
  const adapted=JSON.parse(runLinux(['python3','-c',gateScript,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(path.join(r,'gate-parameter')),lp(netlist)],{encoding:'utf8',timeout:180000}));assert.equal(adapted.passed,true,JSON.stringify(adapted));assert.equal(fs.readFileSync(netlist,'utf8'),originalNetlist);
  replaceTest(originalTb.replace('core u','core #(.LAT(3)) u'));const wrongParameter=JSON.parse(runLinux(['python3','-c',gateScript,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(path.join(r,'gate-parameter-wrong')),lp(netlist)],{encoding:'utf8',timeout:180000}));assert.equal(wrongParameter.passed,false,'wrong elaborated parameter cannot pass');replaceTest(originalTb);


  const tb=path.join(a.dir,'tb.sv');replaceTest(fs.readFileSync(tb,'utf8').replace('q==17','q==99'));const bad=JSON.parse(runLinux(['python3','-c',script,lp(path.join(workspace,'engine/chipgo_engine')),lp(a.dir),lp(path.join(r,'bad'))],{encoding:'utf8',timeout:180000}));assert.equal(bad.passed,false,'failed assertions must not pass');
});

test('source admission accepts Synlig only via ORFS configuration and rejects unknown options',async()=>{
 const {prepareDesign}=await import('../../engine/runner/design.mjs');const root=temp();fs.writeFileSync(path.join(root,'core.sv'),'module core(input clk);endmodule');fs.writeFileSync(path.join(root,'tb.sv'),'module tb;initial $finish;endmodule');const design={sources:['core.sv'],top:'core',clock:'clk',period:50,testbench:'tb.sv'},spec={projectFolder:root,traceDir:path.join(root,'ok')};assert.throws(()=>prepareDesign(spec,{...design,USE_SYNLIG:true}),/USE_SYNLIG/);fs.writeFileSync(path.join(root,'orfs.json'),JSON.stringify({DESIGN_NAME:'core',CLOCK_PORT:'clk',CLOCK_PERIOD:50,VERILOG_FILES:['dir::core.sv'],USE_SYNLIG:true}));
 assert.equal(prepareDesign(spec,{config:'orfs.json',testbench:'tb.sv'}).config.USE_SYNLIG,true);
 fs.mkdirSync(path.join(root,'headers'));assert.throws(()=>prepareDesign({...spec,traceDir:path.join(root,'directory')},{...design,includes:['headers']}),/List files individually/);assert.throws(()=>prepareDesign({...spec,traceDir:path.join(root,'bad')},{...design,USE_SYNILG:true}),/Unsupported/);assert.throws(()=>prepareDesign({...spec,traceDir:path.join(root,'mixed')},{...design,config:'config.json'}),/Use either/);
});

test('engineering memory remains lossless JSON after failures and partial historical records',async()=>{
 const {engineeringContext,remember}=await import('../../engine/runner/task.mjs');const r=temp();for(const item of [{kind:'failure',text:'failed',evidence:[{path:'report.log'}]},{kind:'repair',changes:{FP_CORE_UTIL:30},evidence:[{path:'input-lock.json'}]},{kind:'implementation',run:'old-run',evidence:[{path:'manifest.json'}]},{kind:'implementation',run:'new-run',design:{sources:['core.sv'],top:'core',clock:'clk',period:50},evidence:[{path:'manifest.json'}]},{kind:'finding',text:'facts',evidence:[{path:'core.sv'}]}])remember(r,item);const data=engineeringContext(r);assert.deepEqual(JSON.parse(JSON.stringify(data)),data);assert.equal(data.repairs.length,2);assert.equal(data.findings[0].text,'facts');assert.deepEqual(data.designs[1].design,{sources:['core.sv'],top:'core',clock:'clk',period:50});
});
