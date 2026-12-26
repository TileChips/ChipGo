const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {existingPower}=require('../compat/power');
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

test('power reads per-corner totals in Watts, rejects missing units and malformed totals',()=>{
 const work=fs.mkdtempSync(path.join(os.tmpdir(),'eda-power-')),dir=path.join(work,'input/runs/flow/58-openroad-stapostpnr/nom_tt_025C_1v80');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'power.rpt');
 fs.writeFileSync(path.join(dir,'../config.json'),JSON.stringify({STA_CORNERS:['nom_tt_025C_1v80']}));fs.writeFileSync(file,'Power (Watts)\nTotal 0.001 0.002 0.00001 0.00301\n');const p=existingPower(work);assert.equal(p.total_w,0.00301);assert.equal(p.corners[0].leakage_w,0.00001);assert.equal(p.source,'existing-report');assert.equal(p.corners[0].sha256.length,64);
 fs.writeFileSync(file,'Total 0.001 0.002 0.00001 0.00301\n');assert.equal(existingPower(work),null);fs.writeFileSync(file,'Power (Watts)\nTotal 0.001 0.002 0.00001 999\n');assert.equal(existingPower(work),null);
});
test('power tool is permission gated and flow continuation asks for it before verify',async()=>{const {authorize}=await import('../../engine/runner/access.mjs'),{continuation}=await import('../../engine/runner/recovery.mjs');await assert.rejects(()=>authorize('read-only','eda_power',{},()=>{},{}),/Read-only/);assert.match(continuation({plan:true,functional_pass:true,stage_index:3,reviewed:['signoff']}).text,/eda_power/);});
