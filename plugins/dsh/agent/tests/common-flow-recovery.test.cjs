const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const temp=t=>{const r=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-common-')));t.after(()=>fs.rmSync(r,{recursive:true,force:true,maxRetries:5,retryDelay:100}));return r;};
const write=(r,f,v)=>{const p=path.join(r,f);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof v==='string'?v:JSON.stringify(v));};

test('nested config freezes actual RTL, includes and SDC with explicit legacy root-path normalization',async t=>{
 const root=temp(t),{prepareDesign}=await import('../../../../engine/runner/design.mjs');
 write(root,'rtl/core.v','module core(input clk);endmodule');write(root,'include/defs.vh','`define VALUE 1');write(root,'constraints/x.sdc','create_clock -period 20 [get_ports clk]');write(root,'test/tb.v','module tb;endmodule');
 write(root,'macros/sram.lef','LEF view');write(root,'macros/sram.lib','Liberty view');
 write(root,'macros/sram.gds','layout view');write(root,'macros/sram.cdl','schematic view');
 write(root,'pnr/config.json',{DESIGN_NAME:'core',CLOCK_PORT:'clk',CLOCK_PERIOD:20,VERILOG_FILES:['dir::../rtl/*.v'],VERILOG_INCLUDE_DIRS:['dir::../include'],PNR_SDC_FILE:'dir::constraints/x.sdc',ADDITIONAL_LEFS:['../macros/sram.lef'],ADDITIONAL_LIBS:['dir::../macros/sram.lib'],ADDITIONAL_GDS:['../macros/sram.gds'],ADDITIONAL_CDL:['../macros/sram.cdl']});
 const a=prepareDesign({projectFolder:root,traceDir:path.join(root,'admit')},{config:'pnr/config.json',testbench:'test/tb.v'});
 assert.equal(a.config.VERILOG_FILES[0],'dir::rtl/*.v');assert.equal(a.config.PNR_SDC_FILE,'dir::constraints/x.sdc');
 assert.equal(fs.readFileSync(path.join(a.dir,'include/defs.vh'),'utf8'),'`define VALUE 1');
 assert.deepEqual(a.config.ADDITIONAL_LEFS,['dir::macros/sram.lef']);assert.deepEqual(a.config.ADDITIONAL_LIBS,['dir::macros/sram.lib']);
 assert.equal(fs.readFileSync(path.join(a.dir,'macros/sram.lef'),'utf8'),'LEF view');
 assert.equal(fs.readFileSync(path.join(a.dir,'macros/sram.lib'),'utf8'),'Liberty view');
 assert.deepEqual(a.config.ADDITIONAL_GDS,['dir::macros/sram.gds']);assert.deepEqual(a.config.ADDITIONAL_CDL,['dir::macros/sram.cdl']);
 assert.equal(fs.readFileSync(path.join(a.dir,'macros/sram.gds'),'utf8'),'layout view');
 assert.equal(fs.readFileSync(path.join(a.dir,'macros/sram.cdl'),'utf8'),'schematic view');
 assert.ok(a.pathResolution.some(x=>x.base==='project-compatibility'));assert.ok(fs.existsSync(path.join(a.dir,'test/tb.v')));
});
test('config-local references win; missing and escaping references give actionable errors',async t=>{
 const root=temp(t),{resolveDesignPaths}=await import('../../../../engine/runner/design-paths.mjs');write(root,'pnr/a.v','local');write(root,'a.v','root');
 const r=resolveDesignPaths(root,path.join(root,'pnr/config.json'),{VERILOG_FILES:['dir::a.v']});assert.equal(r.config.VERILOG_FILES[0],'dir::pnr/a.v');
 assert.throws(()=>resolveDesignPaths(root,path.join(root,'pnr/config.json'),{x:'dir::missing.sdc'}),/DESIGN_INPUT_MISSING.*configDirectory/);
 assert.throws(()=>resolveDesignPaths(root,path.join(root,'pnr/config.json'),{x:'dir::../../outside.v'}),/OUTSIDE_PROJECT/);
});
test('SDC duty cycle has explicit percent units and does not change a supplied clock target',async()=>{
 const {renderSdc,SDC_OPTIONS_DESCRIPTION}=await import('../../../../engine/runner/sdc.mjs');
 assert.match(renderSdc({clock:'clk',period:20,duty_cycle:40}).text,/-waveform \{0 8\}/);
 assert.match(SDC_OPTIONS_DESCRIPTION,/duty_cycle/);assert.throws(()=>renderSdc({clock:'clk',period:20,duty_cycle:100}),/duty_cycle/);
});
test('nested failures cannot become command success; warnings and explicit negative diagnostics are distinct',async()=>{
 const {commandOutcome}=await import('../../../../engine/runner/command-outcome.mjs');
 for(const text of ['VL_COMPILE_RC=127','GXX_RC=1','/bin/ld: undefined reference to main','sh: make: command not found'])assert.equal(commandOutcome(text,0).commandSucceeded,false,text);
 assert.equal(commandOutcome('WARNING: benign\nEDA_CGROUP_EVIDENCE={"oom_kill":0}\n{"message":"command not found"}',0).commandSucceeded,true);
 const negative=commandOutcome('EXPECTED_BAD_INPUT\nERROR: expected rejection',1,{exit_codes:[1],marker:'EXPECTED_BAD_INPUT'});
 assert.equal(negative.diagnosticCompleted,true);assert.equal(negative.commandSucceeded,false);
 assert.equal(commandOutcome('EXPECTED_BAD_INPUT',124,{exit_codes:[124],marker:'EXPECTED_BAD_INPUT'}).diagnosticCompleted,false);
});
test('owned evidence directories and present cannot expose another session',async t=>{
 const root=temp(t),{readSessionArtifact,presentArtifacts}=await import('../src/session-artifacts.mjs');
 const session={dir:path.join(root,'session'),runsDir:path.join(root,'session/runs'),sessionFile:path.join(root,'session/session.json'),workspace:root,projectOrThrow:()=>({root:path.join(root,'project')})};
 write(root,'session/session.json',{});write(root,'project/DELIVERY.md','real report');write(root,'other/secret.txt','private');
 assert.equal(presentArtifacts(session,[{path:'DELIVERY.md'}]).files.length,1);
 assert.equal(presentArtifacts(session,['DELIVERY.md']).files[0].sha256,presentArtifacts(session,[{path:'DELIVERY.md'}]).files[0].sha256);
 assert.throws(()=>presentArtifacts(session,[null]),/PRESENT_FILES_INVALID/);
 assert.throws(()=>presentArtifacts(session,[{path:path.join(root,'other/secret.txt')}]),/EVIDENCE_NOT_FOUND/);
 assert.equal(readSessionArtifact(session,{path:path.join(root,'project')}).directory,true);
});
test('verifier timeout requests cooperative cleanup before reporting termination',async t=>{
 const {runVerifierCommand}=await import('../../../../engine/runner/run-verifier.mjs');const root=temp(t),cancel=path.join(root,'cancel');
 const script="const fs=require('fs');setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(130)},10)";
 let notified=0;await assert.rejects(runVerifierCommand({executable:process.execPath,args:['-e',script,cancel]},{timeoutMs:100,onCancel:()=>{notified++;fs.writeFileSync(cancel,'stop');}}),/timed out/);
 assert.equal(notified,1);
});

test('ORFS Tcl inputs resolve from the config directory and require fresh admission',async t=>{
 const root=temp(t),{resolveDesignPaths}=await import('../../../../engine/runner/design-paths.mjs');
 const {implementationPlan,orfsParameters}=await import('../../../../engine/runner/implementation-changes.mjs');
 write(root,'pnr/scripts/repair.tcl','puts repair');
 const resolve=value=>resolveDesignPaths(root,path.join(root,'pnr/config.json'),{PRE_DETAIL_ROUTE_TCL:value});
 const result=resolve('scripts/repair.tcl');
 assert.equal(result.config.PRE_DETAIL_ROUTE_TCL,'dir::pnr/scripts/repair.tcl');
 assert.ok(result.files.has('pnr/scripts/repair.tcl'));
 assert.deepEqual(implementationPlan(orfsParameters().orfsTcl).readmission,[...orfsParameters().orfsTcl].sort());
 for(const invalid of ['../../other.tcl','scripts/*.tcl','scripts/missing.tcl','$(HOME)/test.tcl',['scripts/repair.tcl']])
   assert.throws(()=>resolve(invalid));
});

test('ORFS preview detects same-path Tcl changes and returns the earliest compatible choice',async t=>{
 const {checkpointPlan,checkpointReviewPhase,projectCheckpointEdits,orfsParameters}=await import('../../../../engine/runner/implementation-changes.mjs');
 const root=temp(t),job=path.join(root,'job');
 const config={PRE_DETAIL_ROUTE_TCL:'dir::fix.tcl',POST_RESIZE_TCL:'dir::fix.tcl'};
 write(root,'fix.tcl','puts changed');
 write(root,'orfs.json',config);
 write(job,'manifest.json',{admitted_config:config});
 write(job,'attempt-01/input-lock.json',{'fix.tcl':'old'});
 const edits=projectCheckpointEdits(root,'orfs.json',job,1);
 assert.deepEqual(edits,config);
 assert.equal(checkpointPlan(Object.keys(edits)).latestAllowed,'global_place');
 assert.equal(checkpointPlan(['PRE_DETAIL_ROUTE_TCL']).latestAllowed,'global_route');
 assert.equal(checkpointPlan(['SYNTH_CANONICALIZE_TCL']).latestAllowed,null);
 assert.equal(checkpointPlan(['PLACE_DENSITY'],{ADDITIONAL_LEFS:['macro.lef']}).latestAllowed,'floorplan_init');
 assert.equal(checkpointReviewPhase('yosys',2),'input');
 assert.equal(checkpointReviewPhase('resize',2),'floorplan');
 assert.equal(checkpointReviewPhase('detail_route',2),'cts');
 assert.equal(checkpointReviewPhase('detail_route',1),'placement');
 for(const key of [...orfsParameters().orfsTcl,...Object.keys(orfsParameters().implementation)])
   assert.ok(Object.hasOwn(orfsParameters().orfsCheckpoints,orfsParameters().firstUse[key]));
});
