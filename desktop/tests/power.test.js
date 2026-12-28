const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {engineFiles, powerHelpers}=require('../../engine/runner/engine-inventory.cjs');

test('adapted power manifests and capture helpers use the same DUT hierarchy',async()=>{
 const {workloadScope}=await import('../../engine/runner/power-workload.mjs');
 const {preparePowerProject}=await import('../../engine/runner/power-preflight.mjs');
 assert.equal(workloadScope('bench.core.dut'),'bench/core/dut');
 for(const scope of ['dut','tb//dut','tb/../dut',null])assert.throws(()=>workloadScope(scope),/POWER_WORKLOAD_REQUIRED/);
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'workload-scope-'));
 try {
   const source=path.join(temp,'input'), output=path.join(temp,'output'), alias=path.join(temp,'alias');
   fs.mkdirSync(output);
   fs.symlinkSync(fs.realpathSync(output), alias, 'junction');
   const staging=path.join(alias,'adapted');
   fs.mkdirSync(path.join(source,'rtl'),{recursive:true});fs.writeFileSync(path.join(source,'rtl/chip.v'),'module chip(input clk);endmodule');
   preparePowerProject(source,staging,{top:'chip',clock:'clk',period:10,sources:['rtl/chip.v'],
     workload:{tb:'module bench; endmodule',description:'fixture',scope:'bench.core'}});
   const power=path.join(staging,'tests/power');
   for (const file of ['run.py', 'workload_sim.py', 'window.py', 'clock_activity.py']) {
     assert.ok(fs.statSync(path.join(power, file)).size > 0, file);
   }
   assert.equal(JSON.parse(fs.readFileSync(path.join(power,'workload.json'))).scope,'bench/core');
   assert.match(fs.readFileSync(path.join(power,'capture.svh'),'utf8'),/\$dumpvars\(0,bench\.core\)/);
   const config=JSON.parse(fs.readFileSync(path.join(staging,'orfs.json')));
   assert.equal(config.PNR_SDC_FILE,config.SIGNOFF_SDC_FILE);
   assert.deepEqual(config.VERILOG_FILES,['dir::rtl/chip.v']);
   const meta=JSON.parse(fs.readFileSync(path.join(staging,'chipgo-evaluation-input.json')));
   assert.ok(fs.existsSync(path.join(staging,meta.provenance)));
   assert.equal(meta.rtl_sha256['rtl/chip.v'],require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(source,'rtl/chip.v'))).digest('hex'));
 } finally {fs.rmSync(temp,{recursive:true,force:true});}
});

test('backend adaptation preserves original constraints, support files and incomplete workload contracts',async t=>{
 const {preparePowerProject,hasNativeOrfs,hasPowerInputs,needsPowerPreflight}=await import('../../engine/runner/power-preflight.mjs');
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-intake-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');
 const write=(relative,value)=>{
   const file=path.join(source,relative);
   fs.mkdirSync(path.dirname(file),{recursive:true});
   fs.writeFileSync(file,value);
 };
 const sdc='create_clock -period 10 [get_ports clk]\n';
 write('core.v','module core(input clk); endmodule');
 write('inputs/custom.sdc',sdc);
 write('views/ram.gds',Buffer.from([0,255,42]));
 write('README.md','original');
 write('coverage','original input');
 write('tests/power/README.md','documentation only');
 write('.env','excluded');
 const plan={top:'core',clock:'clk',period:10,sources:['core.v'],config:{ADDITIONAL_GDS:['dir::views/ram.gds']},
   workload:{tb:'module tb; endmodule',description:'fixture'}};
 const staging=path.join(tmp,'prepared');
 assert.equal(hasPowerInputs(source),false);
 assert.equal(hasPowerInputs(source,{'tests/power/tb.sv':'frozen'}),true);
 const {snapshot,copiedFrom}=preparePowerProject(source,staging,plan);
 assert.equal(copiedFrom['constraints/pnr.sdc'],'inputs/custom.sdc');
 assert.equal(snapshot.hashes.coverage.length,64);
 assert.equal(fs.readFileSync(path.join(staging,'constraints/pnr.sdc'),'utf8'),sdc);
 assert.deepEqual(fs.readFileSync(path.join(staging,'views/ram.gds')),Buffer.from([0,255,42]));
 assert.equal(fs.readFileSync(path.join(staging,'README.md'),'utf8'),'original');
 assert.ok(!fs.existsSync(path.join(staging,'.env')));
 assert.throws(()=>preparePowerProject(source,path.join(tmp,'restricted'),{...plan,support:{'.env':'core.v'}}),/Invalid preflight/);
 assert.throws(()=>preparePowerProject(source,path.join(tmp,'conflict'),{...plan,support:{'inputs/custom.sdc':'core.v'}}),/cannot replace/);
 write('inputs/other.sdc','different clock');
 assert.throws(()=>preparePowerProject(source,path.join(tmp,'ambiguous'),plan),/Multiple project constraints/);
 write('orfs.json',JSON.stringify({DESIGN_NAME:'core',CLOCK_PORT:'clk',CLOCK_PERIOD:10,
   VERILOG_FILES:['core.v'],PNR_SDC_FILE:'inputs/custom.sdc'}));
 assert.equal(hasNativeOrfs(source),true);
 assert.equal(needsPowerPreflight(source),false);
 const manifest='{"scope":"tb/core"}\n';
 write('tests/power/workload.json',manifest);
 assert.equal(hasPowerInputs(source),true);
 assert.equal(needsPowerPreflight(source),true);
 const supplemented=path.join(tmp,'supplemented');
 preparePowerProject(source,supplemented,{workload:plan.workload});
 assert.equal(fs.readFileSync(path.join(supplemented,'tests/power/workload.json'),'utf8'),manifest);
 assert.match(fs.readFileSync(path.join(supplemented,'tests/power/capture.svh'),'utf8'),/tb\.core/);
 assert.equal(needsPowerPreflight(supplemented),false);
});
test('engine snapshots and staged releases include the gate-VCD power runtime', () => {
 const files = new Set(engineFiles(path.join(__dirname, '../../engine/chipgo_engine')));
 for (const file of ['workload_power.py', 'power_activity.py', 'power_window.py', 'workload_sim.py', 'workload-power.tcl']) {
  assert.ok(files.has(file), `${file} must be staged with the engine`);
 }
});

test('the standalone Host can read every project preparation helper outside ASAR', () => {
 const {build} = require('../package.json');
 for (const resource of Object.values(powerHelpers)) {
   const name = 'engine/chipgo_engine/' + resource;
   assert.ok(build.extraResources.some(set => set.to === 'app.asar.unpacked' && set.filter.includes(name)), name);
 }
});

test('power tool is permission gated and flow continuation asks for it before verify',async()=>{const {authorize}=await import('../../engine/runner/access.mjs'),{continuation}=await import('../../engine/runner/recovery.mjs');await assert.rejects(()=>authorize('read-only','eda_power',{},()=>{},{}),/Read-only/);assert.match(continuation({plan:true,functional_pass:true,stage_index:3,reviewed:['signoff']}).text,/eda_power/);});
