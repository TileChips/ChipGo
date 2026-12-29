const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const put=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));};

test('a backfilled LEF is visible only when it matches the accepted ODB and export hash',async t=>{
  const {verifiedLefArtifact}=await import('../../../../engine/runner/implementation-results.mjs');
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'harness-lef-'));
  t.after(()=>fs.rmSync(work,{recursive:true,force:true}));
  const rel='input/runs/flow/final/lef/chip.lef';
  const file=path.join(work,rel);
  put(file,'MACRO chip\nEND chip\n');
  const artifact={path:rel,bytes:fs.statSync(file).size,sha256:hash(file)};
  const verdict={passed:true,result_status:'PASS',artifacts:{odb:{sha256:'accepted-odb'}}};
  assert.equal(verifiedLefArtifact(work,verdict),null);
  put(path.join(work,'lef-export.json'),{schema:1,odb_sha256:'accepted-odb',artifact});
  assert.deepEqual(verifiedLefArtifact(work,verdict),artifact);
  assert.equal(verifiedLefArtifact(work,{...verdict,artifacts:{odb:{sha256:'different-odb'}}}),null);
  put(file,'changed content');
  assert.equal(verifiedLefArtifact(work,verdict),null);
});

test('physical boundary freezes numerical geometry and coverage is explicitly declarative',async()=>{
  const {enforcePhysical,physicalDefinition,coverageDeclaration}=await import('../../../../engine/runner/implementation-results.mjs');
  const definition={physical:{die_area_um:[0,0,281.22,291.94]}};
  enforcePhysical({FP_SIZING:'absolute',DIE_AREA:'0 0 281.22 291.94'},definition);
  assert.throws(()=>enforcePhysical({FP_CORE_UTIL:45},definition),/PHYSICAL_BOUNDARY_CHANGED/);
  assert.throws(()=>physicalDefinition({die_area_um:[0,0,-1,10]}));
  assert.equal(coverageDeclaration({covered:['22 vectors: A/B -8..8; shift 0..3'],unverified:['INT8 extremes; shift 4..15; reset during compute']}).source,'declaration-not-measured-coverage');
});

function fixture(root,name,area,power){
  const work=path.join(root,name,'attempt-01');
  const metrics={design__instance__area:area,design__instance__count:7021,design__core__area:72711,design__die__area:82099.4,route__wirelength:92603,'timing__setup__ws__corner:nom_tt_025C_1v80':1,'timing__hold__ws__corner:nom_tt_025C_1v80':.1,
    'design__instance__count__class:tap_cell':1010,'design__instance__count__class:antenna_cell':2139};
  put(path.join(work,'input/config.json'),{DESIGN_NAME:'top',CLOCK_PORT:'clk',CLOCK_PERIOD:20,PNR_SDC_FILE:'dir::constraints.sdc',SIGNOFF_SDC_FILE:'dir::constraints.sdc'});
  put(path.join(work,'input/constraints.sdc'),'create_clock -period 20 [get_ports clk]');
  put(path.join(work,'input/task-requirements.json'),{requirementHash:'frozen'});
  put(path.join(work,'input-lock.json'),Object.fromEntries(['config.json','constraints.sdc','task-requirements.json'].map(rel=>[rel,hash(path.join(work,'input',rel))])));
  put(path.join(work,'../manifest.json'),{pins:{image:'pinned',pdk:'nangate45'},tool_identity:{image_id:'sha256:fixed'}});
  const metricsFile=path.join(work,'input/runs/flow/final/metrics.json');put(metricsFile,metrics);
  put(path.join(work,'verdict.json'),{passed:true,functional_pass:true,physical_pass:true,timing_pass:true,result_status:'PASS',metrics_sha256:hash(metricsFile),acceptance_id:name});
  const corners=['max_ff_n40C_1v95','nom_tt_025C_1v80'].map((corner,i)=>{
    const total=power*(i?0.8:1), rel='power-analysis/'+corner+'/power.rpt';
    put(path.join(work,rel),'Power (Watts) '+total);
    return {corner,total_w:total,internal_w:total*.7,switching_w:total*.3,leakage_w:0,path:rel,sha256:hash(path.join(work,rel))};
  });
  put(path.join(work,'power-estimate.json'),{status:'estimated',unit:'W',measurement_type:'vectorless',method:'OpenSTA',activity_assumption:'default',coverage_scope:'standard cells + extracted parasitics',period_ns:20,corner:corners[0].corner,total_w:power,corners,expected_corners:corners.map(c=>c.corner)});
  return work;
}

test('same-contract comparison exposes regression and blocks mismatched/stale power evidence',async t=>{
  const {compareImplementationResults}=await import('../../../../engine/runner/implementation-results.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-ppa-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const a=fixture(root,'baseline',43050,.001821723),b=fixture(root,'candidate',43641.9,.001911620);
  const result=compareImplementationResults(a,b);
  assert.equal(result.basis,'matched');assert.equal(result.powerComparable,true);
  assert.equal(result.recommendation,'retain-baseline');assert.equal(result.improvement,false);
  assert.ok(Math.abs(result.delta.areaPct-1.374913)<.00001);
  assert.ok(Math.abs(result.delta.powerPct-4.93472)<.0001);
  assert.equal(result.perCorner.length,2);
  const file=path.join(b,'power-estimate.json'), original=JSON.parse(fs.readFileSync(file));
  for(const change of [{method:'other'},{activity_assumption:'workload'}, {expected_corners:['nom_tt_025C_1v80']},{corners:null}]){
    put(file,{...original,...change});
    const mismatch=compareImplementationResults(a,b);
    assert.equal(mismatch.powerComparable,false);assert.equal(mismatch.delta.powerPct,null);
  }
  put(file,original);
  put(path.join(b,original.corners[0].path),'changed report');
  assert.equal(compareImplementationResults(a,b).powerComparable,false);
  put(path.join(b,'input/constraints.sdc'),'create_clock -period 40 [get_ports clk]');
  assert.equal(compareImplementationResults(a,b).basis,'insufficient');
});

test('209 added physical cells are decomposed without claiming a causal proof',async()=>{
  const {physicalOverhead}=await import('../../../../engine/runner/implementation-results.mjs');
  const a={design__instance__count:7021,route__wirelength:92603},b={design__instance__count:7230,route__wirelength:94960};
  for(const [k,x,y] of [['tap_cell',1010,1113],['antenna_cell',2139,2229],['clock_buffer',48,54],['clock_inverter',36,41],['timing_repair_buffer',438,443]]){
    a['design__instance__count__class:'+k]=x;b['design__instance__count__class:'+k]=y;
  }
  const result=physicalOverhead(a,b);
  assert.equal(result.cellCountDelta,209);assert.equal(result.wirelengthDeltaUm,2357);
  assert.equal(Object.values(result.cellClassDelta).filter(x=>x!==null).reduce((a,b)=>a+b,0),209);
});

test('a single accepted baseline is reportable in both languages with hash-checked facts',async t=>{
  const {implementationResults,renderSingleReport}=await import('../../../../engine/runner/implementation-results.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-baseline-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const work=fixture(root,'baseline',146181,.003482868);
  const result=implementationResults(work);
  assert.equal(result.accepted,true);
  assert.equal(result.power.available,true);
  const vectorPower={...result,power:{...result.power,measurementType:'gate_vcd'}};
  assert.match(renderSingleReport(vectorPower,'run-123-abc',1,'zh'),/最大功耗 \(mW\)/);
  assert.match(renderSingleReport(vectorPower,'run-123-abc',1,'en'),/Maximum power \(mW\)/);
  assert.match(renderSingleReport(result,'run-123-abc',1,'zh'),/实现基线验收报告[\s\S]*146181/);
  assert.match(renderSingleReport(result,'run-123-abc',1,'en'),/Implementation baseline report[\s\S]*3.482868/);
  put(path.join(work,'power-analysis/max_ff_n40C_1v95/power.rpt'),'changed');
  assert.equal(implementationResults(work).power.available,false);
  put(path.join(work,'input/runs/flow/final/metrics.json'),{});
  assert.equal(implementationResults(work).accepted,false);
});

test('explicit optimization priorities accept only supported tradeoffs and render authoritative deltas',async t=>{
  const {compareImplementationResults,renderComparisonReport}=await import('../../../../engine/runner/implementation-results.mjs');
  const {objectiveDecision}=await import('../../../../core/src/policy/optimization-objective.mjs');
  const d={areaPct:1.37,powerPct:4.93,setupNs:.3,holdNs:.01};
  assert.equal(objectiveDecision({mode:'timing',max_power_pct:5},d,{setup:3,hold:.2},20).improvement,true);
  assert.equal(objectiveDecision({mode:'timing',max_power_pct:4},d,{setup:3,hold:.2},20).improvement,false);
  assert.equal(objectiveDecision({mode:'weighted',weights:{area:1,timing:4}},d,{setup:3,hold:.2},20).improvement,true);
  assert.equal(objectiveDecision({mode:'area'},d,{setup:3,hold:-.01},20).improvement,false);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-report-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const result=compareImplementationResults(fixture(root,'a',43050,.001821723),fixture(root,'b',43641.9,.001911620));
  for(const locale of ['zh','en']){
    const report=renderComparisonReport(result,['run-a','run-b'],locale);
    assert.match(report,/43050 \| 43641\.9 \| 1\.374913%/);
    assert.match(report,/retain-baseline/);
  }
});

test('source-list defaults launch without redundant assertions or unrelated config discovery',async t=>{
  const {implementationIntent}=await import('../../../../engine/runner/implementation-intent.mjs');
  const {checkDesignAdmission}=await import('../../../../core/src/policy/admission-checks.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-intent-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const config={DESIGN_NAME:'chip',FP_CORE_UTIL:30,PL_TARGET_DENSITY_PCT:40};
  assert.equal(implementationIntent(root,{},config).source,'backend-defaults');
  assert.deepEqual(implementationIntent(root,{},config,{FP_CORE_UTIL:30}).expected,{FP_CORE_UTIL:30});
  put(path.join(root,'src/config.json'),{...config,FP_CORE_UTIL:50,PL_TARGET_DENSITY_PCT:55});
  const intent=implementationIntent(root,{sources:['top.v']},config);
  assert.equal(intent.source,'backend-defaults');
  assert.doesNotThrow(()=>checkDesignAdmission({dir:root,config},intent.expected));
  assert.throws(()=>checkDesignAdmission({dir:root,config},{FP_CORE_UTIL:50}),/IMPLEMENTATION_CONFIG_MISMATCH/);
});

test('advance results remain lossless JSON when the bridge omits stage-specific fields',async()=>{
  const {compactAdvanceResult}=await import('../src/advance-result.mjs');
  for(const response of [
    {executed:{action:'plan'},result:{steps:['a']},state:{phase:'input_frozen',attempt:1}},
    {executed:{action:'functional'},result:{passed:true,observed_checks:54},state:{functional_pass:true}},
    {executed:{action:'verify'},result:{passed:true,result_status:'PASS'},state:{current_verdict:{passed:true}}},
    {blocked:true,next:{action:'inspect',blocked:true},state:{failed:true}},
  ]){
    const value=compactAdvanceResult(response,'run-actual','tag-actual');
    assert.deepEqual(JSON.parse(JSON.stringify(value)),value);
    assert.equal(value.result.passed,response.result?.passed);
  }
});

test('advance results report skipped LVS and bounded antenna attribution with class-wide repair targets',async()=>{
  const {compactAdvanceResult}=await import('../src/advance-result.mjs');
  const pins=Array.from({length:300},(_,i)=>'block/data['+i+']');
  const reason='skipped_non_native';
  const current_verdict={lvs_mode:reason, lvs_pass:null, physical_checks:{lvs:{status:'skipped',reason}},
    antenna_sources:{markers:380,attributed:360,ports:['clk'],macro_outputs:pins},
    measured_repairs:{ANTENNA_BUFFER_MACRO_OUTPUTS:pins}};
  const compact=compactAdvanceResult({state:{current_verdict}},'run-id','tag').state.current_verdict;
  assert.deepEqual(JSON.parse(JSON.stringify(compact)),compact);
  assert.equal(compact.lvs_pass,null);
  assert.equal(compact.lvs_mode,reason);
  assert.equal(compact.physical_checks.lvs.reason,reason);
  assert.equal(compact.antenna_sources.truncated,true);
  assert.equal(compact.antenna_sources.macro_output_count,pins.length);
  assert.deepEqual(compact.antenna_sources.ports,['clk']);
  assert.ok(compact.antenna_sources.macro_outputs.length<pins.length);
  assert.deepEqual(compact.measured_repairs.ANTENNA_BUFFER_MACRO_OUTPUTS,['*']);
  assert.deepEqual(current_verdict.measured_repairs.ANTENNA_BUFFER_MACRO_OUTPUTS,pins);
});

test('physical reports accept null functional status and comparisons require matching RTL',async t=>{
  const {compareImplementationResults,implementationResults,renderSingleReport}=await import('../../../../engine/runner/implementation-results.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-physical-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const a=fixture(root,'a',500,0.001),b=fixture(root,'b',480,0.0009);
  const mark=(work,rtl)=>{
    const verdict=path.join(work,'verdict.json');
    put(verdict,{...JSON.parse(fs.readFileSync(verdict)),verification_policy:'physical-signoff',functional_pass:null,
      verification_scope:{functional_status:'benchmark-assumed'}});
    const task=path.join(work,'input/task-requirements.json'), lock=path.join(work,'input-lock.json');
    put(task,{requirementHash:'frozen',rtlHashes:{'chip.v':rtl}});
    put(lock,{...JSON.parse(fs.readFileSync(lock)),'task-requirements.json':hash(task)});
  };
  mark(a,'hash-a');
  const accepted=implementationResults(a);
  assert.equal(accepted.accepted,true);
  assert.match(renderSingleReport(accepted,'run-physical',1,'en'),/Physical acceptance passed/);
  assert.ok(compareImplementationResults(a,b).reasons.includes('acceptance-policy-mismatch'));
  mark(b,'hash-b');
  assert.ok(compareImplementationResults(a,b).reasons.includes('rtl-identity-mismatch'));
  mark(b,'hash-a');
  assert.equal(compareImplementationResults(a,b).basis,'matched');
  const verdict=path.join(b,'verdict.json');
  const row=JSON.parse(fs.readFileSync(verdict));
  const mode='skipped_non_native';
  put(verdict,{...row,lvs_pass:null,lvs_mode:mode,verification_scope:{...row.verification_scope,lvs_mode:mode}});
  const skipped=implementationResults(b);
  assert.equal(skipped.accepted,true);
  assert.equal(skipped.checks.lvsMismatches,null);
  assert.match(renderSingleReport(skipped,'run-physical',1,'en'),/Skipped \(no native LVS\)/);
  assert.match(renderSingleReport(skipped,'run-physical',1,'zh'),/已跳过（无原生 LVS）/);
  assert.ok(compareImplementationResults(a,b).reasons.includes('lvs-scope-mismatch'));
});
