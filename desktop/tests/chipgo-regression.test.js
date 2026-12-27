const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('built-in ORFS profiles share the execution contract and retain their confirmed digests',async()=>{
  const {orfsCommandArgs,orfsProfileForPdk,resolveFlow}=await import('../../engine/runner/flow-profiles.mjs');
  const {prepareDesign}=await import('../../engine/runner/design.mjs');
  const {PDK_PLATFORMS}=await import('../../engine/runner/platforms.mjs');
  const {renderSdc}=await import('../../engine/runner/sdc.mjs');
  const expected={
    nangate45:'6495c2b7ba6e13624ac423cdbcc0408bf08b4c14d9edb749ac009d82e97cf438',
    sky130hd:'4865d144bc0bcd49e6fd3ba25df0d4f65c0a557700ed83be73b7127ff1502410',
    gf180:'abc669857278ba458ac329db2082c46fd58fbfc30754df961a90847cd17b74a2',
  };
  const reference=resolveFlow();
  const project=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-pdk-contract-'));
  fs.writeFileSync(path.join(project,'top.v'),'module top(input clk); endmodule\n');
  try {
    for(const [pdk,technology] of Object.entries(PDK_PLATFORMS)){
      const id=orfsProfileForPdk(pdk), profile=resolveFlow(id);
      assert.equal(profile.digest,expected[pdk]);
      assert.deepEqual(profile.interfaces,reference.interfaces);
      assert.deepEqual(profile.stages,reference.stages);
      assert.deepEqual(profile.technology.corners,['typical']);
      assert.deepEqual(orfsCommandArgs(id,['python3','bridge.py']),['env',`CHIPGO_ORFS_PROFILE=${id}`,'python3','bridge.py']);
      const {parameters}=renderSdc({clock:'clk',period:30},technology);
      assert.deepEqual([parameters.driving_cell,parameters.driving_pin],technology.defaultDriver);
      const snapshot=prepareDesign({projectFolder:project,traceDir:path.join(project,pdk),targetPdk:pdk,verificationPolicy:'physical-signoff'},
        {sources:['top.v'],top:'top',clock:'clk',period:30});
      assert.equal(snapshot.config.PDK,pdk);
      assert.equal(snapshot.config.STD_CELL_LIBRARY,technology.library);
      const sdc=fs.readFileSync(path.join(snapshot.dir,'constraints.sdc'),'utf8');
      assert.ok(sdc.includes(`-lib_cell ${technology.defaultDriver[0]} -pin ${technology.defaultDriver[1]}`));
    }
    const gf180=resolveFlow(orfsProfileForPdk('gf180')).technology;
    assert.equal(gf180.makeVariables.CORNER,'TC');
    assert.match(gf180.files.liberty,/__tt_025C_5v00\.lib\.gz$/);
    assert.match(gf180.files.rcx,/_typ\.rules$/);
    assert.match(gf180.signoffBundle,/^[0-9a-f]{64}$/);
  } finally { fs.rmSync(project,{recursive:true,force:true}); }
});
test('optimization compares failed and cross-condition attempts within their own conversation',async()=>{
  const {compareRuns}=await import('../../plugins/dsh/workbench/src/run-comparison.mjs');
  const analysis={requirementHash:'frozen',period:20,corners:['tt','ss'],image:'sha256:pinned',pdk:'nangate45',pdkRevision:'rev',library:'NangateOpenCellLibrary',activity:'default',powerMethod:'OpenSTA',powerCorner:'ff',coverage:'post-route'};
  const run=(id,area,power)=>({id,source:'dsh-durable',sessionId:'session-a',verdictPassed:true,attemptRows:[{n:1,metrics:{area,setup:1,hold:0.1},power:{totalW:power},analysis}]});
  const baseline=run('baseline',100,0.002),candidate=run('candidate',101,0.0019);
  const result=compareRuns(baseline,candidate);assert.equal(result.basis,'matched');assert.equal(result.delta.areaPct,1);assert.ok(Math.abs(result.delta.powerPct+5)<1e-9);
  assert.equal(compareRuns(baseline,{...candidate,sessionId:'other'}).basis,'insufficient');
  assert.equal(compareRuns(baseline,{...candidate,verdictPassed:false}).basis,'matched');
  const changed=structuredClone(candidate);changed.attemptRows[0].analysis.period=40;
  assert.equal(compareRuns(baseline,changed).basis,'different');
  assert.equal(compareRuns(baseline,changed).rawDelta.area,1);
  assert.equal(compareRuns({...baseline,attemptRows:[...baseline.attemptRows,{...candidate.attemptRows[0],n:2}]},baseline,{baselineAttempt:2,candidateAttempt:1}).rawDelta.area,-1);
  const power=structuredClone(candidate);power.attemptRows[0].analysis.activity='workload';assert.equal(compareRuns(baseline,power).delta.powerPct,null);
});

test('optimization stage evidence preserves zero, original fields, reuse and failed metrics',async()=>{
  const {optimizationResults,optimizationStageFiles,optimizationCommands}=await import('../../plugins/dsh/agent/src/optimization-results.mjs');
  const {compareStageMetric}=await import('../../plugins/dsh/workbench/src/optimization-model.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-stage-qor-'));
  const a='attempt-02';
  const write=(rel,v)=>{const file=path.join(root,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof v==='string'?v:JSON.stringify(v));};
  try {
    const source='implementation/logs/nangate45/design/base/5_2_route.json';
    write(`${a}/${source}`,{'detailedroute__route__drc_errors':0,'detailedroute__route__wirelength':234.5});
    write(`${a}/stages/05-routing/metrics.json`,{stage:'route',status:'failed',metrics:[{key:'routing_drc_errors',status:'measured',value:0,unit:'count',source:{path:source,field:'detailedroute__route__drc_errors'}}]});
    write(`${a}/route-commands.jsonl`,'{"argv":["tool","-opt"],"cwd":"/work"}\n{"incomplete":');
    write(`${a}/attempt-change.json`,{reason:'Review of route constraints',diff:{PLACE_DENSITY:0.4}});
    write(`${a}/checkpoint-reuse.json`,{stage:'floorplan',completed:2});
    const measured=optimizationResults(root,a,{DESIGN_NAME:'design'});
    const drc=measured.stages.route.metrics.routing_drc_errors;
    assert.equal(drc.value,0);assert.equal(drc.source.path,`${a}/${source}`);
    assert.equal(measured.stages.route.metrics.wirelength.value,234.5);
    assert.equal(measured.stages.route.status,'failed');
    assert.equal(measured.change.params.PLACE_DENSITY,0.4);
    assert.equal(measured.reuse.completed,2);
    assert.equal(measured.stages.cts,undefined);
    assert.equal(optimizationStageFiles(root,a,'route').find(row=>row.kind==='command').path,`${a}/route-commands.jsonl`);
    assert.deepEqual(optimizationCommands(root,`${a}/route-commands.jsonl`),[{argv:['tool','-opt'],cwd:'/work'}]);
    const after={...drc,value:3};
    assert.equal(compareStageMetric(drc,after,true,'routing_drc_errors').regressed,true);
    assert.deepEqual(compareStageMetric(drc,after,false,'routing_drc_errors'),{delta:3,comparable:false,regressed:false});
    assert.equal(optimizationResults(root,'../unsafe'),null);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('optimization preview binds exact edits and checkpoint to the current frozen attempt',async()=>{
  const {createHash}=require('node:crypto');
  const {optimizationCatalog,previewOptimization,saveOptimizationRequest,readOptimizationRequest}=await import('../../plugins/dsh/agent/src/optimization-plan.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-opt-plan-'));
  const sessionDir=path.join(root,'session'),workspace=path.join(root,'workspace');
  const runId='run-optimization';
  const put=(rel,v)=>{const target=path.join(root,rel);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(v));return createHash('sha256').update(fs.readFileSync(target)).digest('hex');};
  try {
    const task={id:'task-a',version:2,requirementsStatus:'confirmed',requirementHash:'frozen',definition:{execution:{physical_locks:{CORE_UTILIZATION:40}}}};
    put('session/session.json',{currentRunId:runId});
    put('session/task/task.json',task);
    put('attempt-01/input/task-requirements.json',task);
    put(`session/runs/${runId}/state.json`,{status:'completed',engineState:{attempt:1,current_verdict:{passed:true}}});
    put('attempt-01/verdict.json',{passed:true});
    const config={CLOCK_PERIOD:2,PLACE_DENSITY:.35};
    const inputs={'config.json':put('attempt-01/input/config.json',config),'top.v':put('attempt-01/input/top.v','RTL')};
    put('attempt-01/input-lock.json',inputs);
    const files={'floorplan.odb':put('attempt-01/floorplan.odb','ODB')};
    const controller={'orfs-lock.json':put('workspace/desktop/eda/orfs-lock.json',{image:'frozen-image'})};
    put('attempt-01/checkpoints/synthesis.json',{schema:1,stage:'synthesis',completed:1,config,inputs,files,controller});
    put('attempt-01/checkpoints/floorplan.json',{schema:1,stage:'floorplan',completed:2,config,inputs,files,controller});
    const scope={root,sessionDir,workspace,runId,attempt:1};
    assert.equal(optimizationCatalog(scope).parameters.find(row=>row.name==='CLOCK_PERIOD').readOnly,true);
    assert.throws(()=>previewOptimization(scope,{CLOCK_PERIOD:3},''),/FROZEN_TASK_PARAMETER/);
    assert.throws(()=>previewOptimization(scope,{PLACE_DENSITY:4},''),/INVALID_IMPLEMENTATION_VALUE/);
    const preview=previewOptimization(scope,{PLACE_DENSITY:.4},'Target placement');
    assert.equal(preview.earliestStage,'placement');assert.equal(preview.nextStage,'placement');
    assert.equal(preview.checkpoint.stage,'floorplan');assert.equal(preview.checkpoint.completed,2);
    assert.deepEqual(readOptimizationRequest({dir:sessionDir},saveOptimizationRequest(sessionDir,preview)),preview);
    put('attempt-01/checkpoints/global_place.json',{schema:2,stage:'global_place',completed:2,config,inputs,files,controller});
    assert.equal(previewOptimization(scope,{CAP_MARGIN:8},'Resize').checkpoint.stage,'global_place');
    assert.equal(previewOptimization(scope,{CAP_MARGIN:8},'Earlier',{checkpointStage:'floorplan'}).checkpoint.stage,'floorplan');
    assert.throws(()=>previewOptimization(scope,{PLACE_DENSITY:.4},'',{checkpointStage:'global_place'}),/downstream/);
    const macro={instance:'ram',x_um:15,y_um:25,orientation:'MY'};
    const macroPlan=previewOptimization(scope,{MACRO_PLACEMENTS:[macro]},'Move SRAM');
    assert.equal(macroPlan.earliestStage,'floorplan');assert.equal(macroPlan.checkpoint.stage,'synthesis');
    const group={pins:['data[0]','data[1]'],edge:'top',start_um:50,end_um:90};
    const groupPlan=previewOptimization(scope,{IO_PIN_GROUPS:[group]},'Move data pins');
    assert.equal(groupPlan.earliestStage,'placement');assert.equal(groupPlan.checkpoint.stage,'floorplan');
    assert.throws(()=>previewOptimization(scope,{IO_PIN_GROUPS:[group,group]},''),/DUPLICATE_IO_PIN/);
    put('attempt-01/input/top.v','different RTL');
    const changed=previewOptimization(scope,{PLACE_DENSITY:.4},'Target placement');
    assert.equal(changed.checkpoint,null);assert.notEqual(changed.revision,preview.revision);
    put(`session/runs/${runId}/state.json`,{status:'running',engineState:{attempt:1}});
    assert.throws(()=>previewOptimization(scope,{PLACE_DENSITY:.4},''),/no longer available/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('provisional timing does not turn a live flow into a final failure banner',async()=>{
  const {statusBanner,stageStates}=await import('../../plugins/dsh/workbench/src/format.mjs');
  const run={state:'running',metricsProvisional:true,currentStage:'route',metrics:{hold:-1}};
  assert.equal(statusBanner(run,null,[{severity:'error',title:'hold'}]).tone,'busy');
  assert.equal(stageStates(run).find(stage=>stage.key==='route').state,'active');
  assert.equal(stageStates(run).find(stage=>stage.key==='synthesis').state,'done');
});
test('engineering metrics keep finite corners when tool output contains Infinity',async()=>{
  const {engineeringReports}=await import('../../plugins/dsh/agent/src/engineering-reports.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-metrics-'));
  try{
    const dir=path.join(root,'attempt-01/input/runs/flow/final');fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'metrics.json'),'{"unused":Infinity,"timing__setup__ws__corner:ss":3.27}');
    assert.equal(engineeringReports(root,'attempt-01').timing.find(row=>row.corner==='ss').setup,3.27);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('the ledger deduplicates shared engine evidence while preserving distinct runs',async()=>{
  const {optimizationRows}=await import('../../plugins/dsh/workbench/src/optimization-model.mjs');
  const runs=[{id:'alias',tag:'physical-a',attemptRows:[{n:1}]},
    {id:'active',tag:'physical-a',attemptRows:[{n:1},{n:3},{n:2},{n:1}]},
    {id:'other',tag:'physical-b',attemptRows:[{n:1}]}];
  const rows=optimizationRows(runs,'active');
  assert.deepEqual(rows.map(({runId,n})=>[runId,n]),[['active',3],['active',2],['active',1],['other',1]]);
  assert.equal(new Set(rows.map(row=>row.id)).size,rows.length);
});

test('issue actions preserve both the STA corner and the owning marker report',async()=>{
  const {timingIssueReports,markerIssueLocation}=await import('../../plugins/dsh/workbench/src/physical-locations.mjs');
  const run={engineering:{paths:[{type:'max',corner:'ss',slack:-0.2,group:'clk',startpoint:'a',endpoint:'b',nets:['n']}],
    timing:[{corner:'ff',setup:-0.2,setupTns:-3,setupEndpoints:9},{corner:'ss',setup:-0.2,setupTns:-0.9,setupEndpoints:4}]}};
  const evidence=timingIssueReports(run,'setup',-0.2);
  assert.equal(evidence.tns,-0.9);
  assert.equal(evidence.endpoints,4);
  assert.deepEqual(evidence.locate,{kind:'path',value:0});
  assert.equal(timingIssueReports(run,'setup',-0.5).tns,undefined);
  const markers=[{x:2,y:3,reportPath:'verification-1/drc.lyrdb'}, {net:'data_net',reportPath:'reports/5_route_drc.rpt'}];
  assert.deepEqual(markerIssueLocation(markers,{id:'routeDrc'}),{kind:'net',value:'data_net'});
  assert.equal(markerIssueLocation(markers,{id:'antenna'}),null);
});
test('new desktop API validates published enums, fields and geometry before dispatch',()=>{
  const contract=require('../../plugins/dsh/shared/desktop-contract.cjs');
  assert.deepEqual(contract.methods.filter(name=>!contract.schemas[name]),[]);
  assert.throws(()=>contract.validate('read-workbench-file',{path:'file',preview:'false'}));
  assert.throws(()=>contract.validate('workbench-action',{action:'detail-open'}));
  assert.throws(()=>contract.validate('navigate',{tab:'deleted'}));
  assert.throws(()=>contract.validate('navigate',{executeJavaScript:'x'}));
  assert.throws(()=>contract.validate('set-window',{width:5}));
  assert.throws(()=>contract.validate('set-locale',{}));
  assert.doesNotThrow(()=>contract.validate('navigate',{tab:'delivery',panel:'workbench'}));
  assert.doesNotThrow(()=>contract.validate('workbench-action',{action:'set-view-options',options:{layoutZoom:32,layoutPanX:-8000,layoutPanY:4200}}));
  assert.throws(()=>contract.validate('workbench-action',{action:'set-view-options',options:{layoutZoom:Infinity}}));
  assert.throws(()=>contract.validate('workbench-action',{action:'set-view-options',options:{layoutPanX:1e10}}));
  assert.deepEqual(contract.tabs,['overview','issues','flow','ppa','spec','history']);
  assert.equal(contract.legacyTabs.delivery,'overview');
  assert.doesNotThrow(()=>contract.validate('workbench-action',{action:'scroll-section',section:'paths',top:200}));
  assert.doesNotThrow(()=>contract.validate('workbench-action',{action:'detail-open',detail:'artifact-gds'}));
  assert.throws(()=>contract.validate('workbench-action',{action:'detail-open',detail:500}));
  assert.doesNotThrow(()=>contract.validate('workbench-action',{action:'select-open',control:'memoryKind'}));
  assert.doesNotThrow(()=>contract.validate('workbench-action',{action:'select-option',control:'comparisonBaseline',value:''}));
  assert.throws(()=>contract.validate('workbench-action',{action:'select-open',control:'arbitrary-selector'}));
  assert.throws(()=>contract.validate('workbench-action',{action:'select-option',control:'memoryKind'}));
});

test('API and task launcher share mission construction and project containment',async()=>{
  const {missionPayload}=await import('../../plugins/dsh/workbench/src/mission-request.mjs');
  const run={id:'run-owned',evidenceDir:'run'},task={version:4};
  const payload=missionPayload('ppa',{cwd:'D:/design',files:['D:/design/top.v'],details:'keep clk',run,task,sessionId:'session-a'});
  assert.equal(payload.sessionId,'session-a');assert.match(payload.prompt,/run-owned/);assert.match(payload.prompt,/v4/);assert.match(payload.prompt,/task_propose/);
  assert.equal(missionPayload('rtl',{cwd:'D:/design',run,sessionId:'session-a'}).sessionId,null);
  assert.throws(()=>missionPayload('ppa',{cwd:'D:/design'}));
  assert.throws(()=>missionPayload('rtl',{cwd:'D:/design',files:['D:/design/../secret']}));
  assert.throws(()=>missionPayload('rtl',{cwd:'D:/design',files:['D:/design2/top.v']}));
});

test('artifact preview bounds large files, preserves UTF-8 and reports missing/binary data',()=>{
  const {readTextPreview}=require('../../plugins/dsh/shared/text-preview.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-preview-'));
  try {
    const file=path.join(dir,'large.def');
    fs.writeFileSync(file,'VERSION 5.8 ;\n'+'组件'.repeat(600000));
    const preview=readTextPreview(file);
    assert.equal(preview.eof,false);assert.equal(preview.truncated,true);
    assert.ok(preview.bytesRead<=256*1024);assert.match(preview.text,/VERSION 5.8/);assert.equal(preview.text.includes('�'),false);
    fs.writeFileSync(file,'line\n'.repeat(5000));assert.equal(readTextPreview(file).text.split('\n').length,2000);
    fs.writeFileSync(file,'abc');assert.deepEqual(readTextPreview(file),{text:'abc',eof:true,truncated:false,bytesRead:3});
    fs.writeFileSync(file,Buffer.from([0,1,2]));assert.throws(()=>readTextPreview(file),/Binary/);
    assert.throws(()=>readTextPreview(path.join(dir,'missing')));
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('delivery bookmarks resolve to the overview without a duplicate page',async()=>{
  const {canonicalWorkbenchTab,workbenchTabs}=await import('../../plugins/dsh/workbench/src/workbench-navigation.mjs');
  assert.equal(canonicalWorkbenchTab('delivery'),'overview');
  assert.equal(workbenchTabs.includes('delivery'),false);
  assert.equal(canonicalWorkbenchTab('issues'),'issues');
});
test('copied critical paths merge within a corner and retain both evidence links',async()=>{
  const {uniqueTimingPaths}=await import('../../plugins/dsh/workbench/src/physical-locations.mjs');
  const path={startpoint:'a/Q',endpoint:'b/D',group:'clk',type:'max',slack:1,arrival:'3',required:'4'};
  const rows=[{...path,reportPath:'flow/max_ff_1v8/checks.rpt'},{...path,reportPath:'power/max_ff_1v8/checks.rpt'},{...path,reportPath:'flow/max_ss_1v6/checks.rpt'}];
  const merged=uniqueTimingPaths(rows);
  assert.equal(merged.length,2);assert.equal(merged[0].reportPaths.length,2);
  assert.equal(rows[0].reportPaths,undefined);
  assert.deepEqual(uniqueTimingPaths(null),[]);
  assert.equal(uniqueTimingPaths([{...path,reportPath:'a.rpt'},{...path,reportPath:'b.rpt'}]).length,2);
});
test('layout zoom keeps the cursor anchor stationary and pan has no image-edge clamp',async()=>{
  const {zoomLayout,panLayout,fitLayout}=await import('../../plugins/dsh/workbench/src/layout-view.mjs');
  const before={zoom:2,x:30,y:-20},anchor={x:120,y:60};
  const next=zoomLayout(before,8,anchor);
  assert.equal((anchor.x-before.x)/before.zoom,(anchor.x-next.x)/next.zoom);
  assert.equal((anchor.y-before.y)/before.zoom,(anchor.y-next.y)/next.zoom);
  assert.deepEqual(panLayout(before,-5000,3000),{zoom:2,x:-4970,y:2980});
  assert.equal(zoomLayout(before,1e6).zoom,64);
  assert.equal(zoomLayout(before,0).zoom,0.05);
  assert.deepEqual(fitLayout(),{zoom:1,x:0,y:0});
});

test('interactive zoom reaches the same physical scale across die sizes and database units',async()=>{
  const {fitLayout,layoutCoordinates,layoutScale,maxLayoutZoom,zoomLayout}=await import('../../plugins/dsh/workbench/src/layout-view.mjs');
  for(const [microns,units] of [[20,1000],[20_000,2000]]){
    const model={die:[0,0,microns*units,microns*units],units};
    for(const size of [{width:340,height:280},{width:1160,height:780}]){
      const anchor={x:90,y:-50};
      const before=fitLayout(), limit=maxLayoutZoom(model,size);
      const after=zoomLayout(before,Infinity,anchor,limit);
      assert.ok(Math.abs(layoutScale(model.die,size)*after.zoom*units-2000)<1e-9);
      const cursor=[size.width/2+anchor.x,size.height/2+anchor.y];
      const expected=layoutCoordinates(model.die,size,before,...cursor);
      layoutCoordinates(model.die,size,after,...cursor).forEach((value,i)=>assert.ok(Math.abs(value-expected[i])<1e-6));
    }
  }
});
test('launcher options reach the frozen task policy and can require approval for reruns',async()=>{
  const {missionPayload}=await import('../../plugins/dsh/workbench/src/mission-request.mjs');
  const {applyLauncherOptions}=await import('../../core/src/policy/execution-policy.mjs');
  const {confirmPhysicalRerun}=await import('../../plugins/dsh/agent/src/adapters/questions.mjs');
  const {prompt}=missionPayload('rtl',{cwd:'D:/design',spec:{pdk:'nangate45',periodNs:'5',maxArea:'500',utilization:'58',maxAttempts:'3',maxMinutes:'20',acceptance:'functional-and-physical',confirmRerun:true}});
  const definition={execution:{physical_locks:{CORE_MARGIN:4}}};
  assert.equal(applyLauncherOptions(definition,prompt),'nangate45');
  assert.equal(definition.period,5);
  assert.deepEqual(definition.limits,{max_area:500});
  assert.equal(definition.acceptance,'functional-and-physical');
  assert.deepEqual(definition.execution,{physical_locks:{CORE_MARGIN:4,CORE_UTILIZATION:58},max_attempts:3,
    cost_budget:{limits:{wallSeconds:1200}},confirm_physical_reruns:true});
  const task={requirementsStatus:'confirmed',definition};
  const ctx={userQuestions:{ask:async()=>({answers:[{id:'physical_rerun',selected:['取消 / Cancel']}]})}};
  await assert.rejects(confirmPhysicalRerun(ctx,{},null,task),/PHYSICAL_RERUN_NOT_CONFIRMED/);
  ctx.userQuestions.ask=async()=>({answers:[{id:'physical_rerun',selected:['Confirm rerun']}]});
  await confirmPhysicalRerun(ctx,{},null,task);
});

test('ChipGO selects current metadata and still admits frozen benchmark inputs',async()=>{
  const {projectMetadataName}=await import('../../engine/runner/project-metadata.mjs');
  for(const kind of ['input','evaluation-input','flow']){
    const current=`chipgo-${kind}.json`, legacy=`chipmind-${kind}.json`;
    const files=new Set();
    const select=()=>projectMetadataName(kind,name=>files.has(name));
    assert.equal(select(),current);
    files.add(legacy);
    assert.equal(select(),legacy);
    files.add(current);
    assert.equal(select(),current);
  }
  const {canonicalPreset}=require('../../plugins/dsh/agent/src/agent-modes.cjs');
  for(const mode of ['frontend','backend','closure'])
    assert.equal(canonicalPreset('chipmind-'+mode),'chipgo-'+mode);
  assert.equal(canonicalPreset('chipmind-custom'),'chipmind-custom');
});

test('built-in manual matches the bundled image',()=>{
  const library=require('../src/manual-library.cjs');
  const bytes=fs.readFileSync(path.join(__dirname,'../../toolchain',library.asset));
  const docs=library.decodeBundle(bytes);
  const copy=JSON.stringify(docs);
  assert.match(copy,/ChipGO/);
  assert.doesNotMatch(copy,/ChipMind/);
  assert.equal(library.asset,'chipgo-manuals.json');
  assert.doesNotMatch(bytes.toString(),/chipmind/i);
  assert.deepEqual(JSON.parse(bytes).toolchain,{image_id:require('../../engine/chipgo_engine/orfs-lock.json').image_id});
});
