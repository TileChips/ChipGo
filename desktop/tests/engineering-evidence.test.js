const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('engineering projection reads actual steps, per-corner timing, power and marker sources without claiming acceptance',async()=>{
  const {engineeringEvidence}=await import('../../plugins/dsh/agent/src/engineering-evidence.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-engineering-'));
  const write=(relative,value)=>{const file=path.join(root,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));};
  try {
    write('attempt-01/input/config.json',{PDK:'nangate45',STD_CELL_LIBRARY:'NangateOpenCellLibrary',CLOCK_PERIOD:5});
    write('attempt-01/input/runs/flow/12-openroad-cts/state_out.json',{});
    write('attempt-01/input/runs/flow/12-openroad-cts/runtime.json',{seconds:12.5});
    write('attempt-01/input/runs/flow/final/metrics.json',{'timing__setup__ws__corner:ss':-0.2,'timing__setup__tns__corner:ss':-3});
    write('attempt-01/timing.rpt','Startpoint: u_a/Q\nEndpoint: u_b/D\nPath Group: clk\nPath Type: max\n  5.2 data arrival time\n  5.0 data required time\n -0.2 slack (VIOLATED)');
    write('attempt-01/drc.json',{violations:[{rule:'metal-spacing',layer:'met2',x:1.5,y:3,net:'n1'}]});
    write('attempt-01/power-estimate.json',{total_w:0.001,activity_assumption:'default activity',corners:[{corner:'tt',total_w:0.001,internal_w:0.0004}]});
    const facts=engineeringEvidence(root,'attempt-01',[{relPath:'attempt-01/timing.rpt'},{relPath:'attempt-01/drc.json'},{relPath:'../secret.json'}]);
    assert.equal(facts.steps[0].status,'output-recorded');assert.equal(facts.steps[0].seconds,12.5);
    assert.equal(facts.timing[0].setupTns,-3);assert.equal(facts.paths[0].slack,-0.2);
    assert.equal(facts.paths[0].arrival,5.2); assert.equal(facts.paths[0].required,5);
    assert.equal(facts.markers[0].x,1.5);assert.equal(facts.markers[0].reportPath,'attempt-01/drc.json');
    assert.equal(facts.power.totalW,0.001);assert.equal(facts.provenance.pdk,'nangate45');
    assert.equal(Object.hasOwn(facts,'passed'),false);
    assert.equal(engineeringEvidence(root,'../outside').steps.length,0);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('selected attempt comparison distinguishes missing evidence from mismatched conditions',async()=>{
  const {computeQor,comparisonBasis}=await import('../../plugins/dsh/workbench/src/format.mjs');
  const analysis={requirementHash:'same',period:5,corners:['ss','tt'],activity:'default',image:'pinned',pdk:'nangate45',pdkRevision:'rev1',library:'NangateOpenCellLibrary'};
  const run={attemptRows:[{n:1,metrics:{area:100},analysis},{n:2,metrics:{area:80},analysis},{n:3,metrics:{area:50},analysis:{...analysis,period:10}}]};
  const qor=computeQor(run,{baseline:2,candidate:1});
  assert.equal(qor.baseline.n,2);assert.equal(qor.candidate.n,1);assert.equal(qor.delta.areaPct,25);
  assert.equal(comparisonBasis(qor.baseline,qor.candidate),'matched');
  assert.equal(comparisonBasis(qor.baseline,computeQor(run).candidate),'different');
  assert.equal(comparisonBasis({n:1},{n:2}),'unknown');
});

test('design inputs distinguish declared files, missing dependencies and discovered configuration',()=>{
  const {writeSpecFile,listDesignInputs}=require('../../plugins/dsh/shared/project-files.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-dependencies-'));
  try {
    fs.writeFileSync(path.join(root,'chip.v'),'module chip; endmodule');
    fs.writeFileSync(path.join(root,'package.json'),'{}');
    fs.writeFileSync(path.join(root,'other.tcl'),'puts ok');
    const saved=writeSpecFile({cwd:root,spec:{top:'chip',functionalSpec:'test',sources:['chip.v','missing.v']}});
    assert.equal(saved.ok,true);
    const entries=listDesignInputs({cwd:root}).entries;
    assert.equal(entries.find(row=>row.name==='chip.v').participation,'declared');
    assert.equal(entries.find(row=>row.name==='missing.v').participation,'missing');
    assert.equal(entries.find(row=>row.name==='other.tcl').participation,'discovered');
    assert.equal(entries.some(row=>row.name==='package.json'),false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('registered reports project typed paths, markers, power and authenticated stage views',async t=>{
  const {engineeringEvidence}=await import('../../plugins/dsh/agent/src/engineering-evidence.mjs');
  const {readLayoutJson}=await import('../../plugins/dsh/workbench/src/layout-chunks.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-evidence-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const digest=raw=>require('node:crypto').createHash('sha256').update(raw).digest('hex');
  const attempt='attempt-01',step='steps/placement/0-tool/';
  function write(file,data){
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    const bytes=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data));
    fs.writeFileSync(target,bytes);
    return digest(bytes);
  }
  write('manifest.json',{flowProfile:{adapters:{tool:{}},stages:{placement:['tool'],route:['tool']},technology:{corners:['slow']}}});
  const view=require('node:zlib').gzipSync(JSON.stringify({version:1}));
  const sha256=digest(view);
  const layoutView={sha256,format:'chipgo-v1',path:step+'layout-data-'+sha256.slice(0,24)+'/summary.json.gz'};
  write(attempt+'/'+layoutView.path,view);
  const report=(file,format,items)=>({format,path:step+file,sha256:write(attempt+'/'+step+file,items)});
  const observationReports=[
    report('paths.json','timing-paths-v1',[{startpoint:'A',endpoint:'B',nets:['wire'],slackNs:-0.3}]),
    report('locations.json','markers-v1',[{rule:'spacing',xUm:1.2,yUm:3.4}]),
  ];
  const receipt={passed:true,steps:[{adapter:'tool',returncode:0,layoutView,observationReports}],
    metrics:[{key:'setup_tns_ns',value:-3,unit:'ns',corner:'slow',report:'timing.rpt'},
      {key:'power_w',value:0.15,unit:'W',corner:'slow',report:'power.rpt'}]};
  const file=attempt+'/placement-execution.json';
  write(file,receipt);
  const facts=engineeringEvidence(root,attempt);
  assert.equal(facts.paths[0].slack,-0.3);
  assert.equal(facts.markers[0].x,1.2);
  assert.equal(facts.timing[0].setupTns,-3);
  assert.equal(facts.power.totalW,0.15);
  assert.equal(facts.stageViews[0].adapter,'tool');
  const load=bytes=>readLayoutJson(async()=>({data:bytes,nextOffset:null}),true,sha256);
  assert.equal((await load(view)).version,1);
  await assert.rejects(load(Buffer.from('changed')),/hash mismatch/);
  const clean='steps/route/0-tool/locations.json';
  write(attempt+'/route-execution.json',{passed:true,steps:[{adapter:'tool',returncode:0,
    observationReports:[{format:'markers-v1',path:clean,sha256:write(attempt+'/'+clean,[])}]}]});
  const routed=engineeringEvidence(root,attempt);
  assert.deepEqual(routed.markers,[]);
  assert.equal(routed.paths[0].endpoint,'B');
  write(attempt+'/'+step+'paths.json',[{slackNs:2}]);
  assert.deepEqual(engineeringEvidence(root,attempt).paths,[]);
  receipt.passed=false;
  write(file,receipt);
  assert.equal(engineeringEvidence(root,attempt).layoutAvailable,false);
});
