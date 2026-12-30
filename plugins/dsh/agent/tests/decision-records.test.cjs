const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('live progress never substitutes unchecked metrics for verified batch results',async()=>{
  const {explorationProgress}=await import('../src/route-probes.mjs');
  const row={id:'candidate-1',status:'completed',changes:{},history:[{metrics:{setup_ns:999}}]};
  const state=explorationProgress({scope:'orfs-exploration',status:'completed',candidates:[row]});
  assert.deepEqual(state.candidates,[{id:'candidate-1',status:'completed',changes:{}}]);
  assert.equal(state.resultsTool,'eda_repair_policy');
  assert.equal(explorationProgress(null),null);
});

test('evidence counts and pin locations survive long reports, unknown masters and truncation',async t=>{
  const {violationIndex}=await import('../src/violation-index.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-findings-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=(name,body)=>{
    const target=path.join(root,'attempt-01',name);
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,body);
  };
  const report='implementation/reports/nangate45/other/base/6_finish.rpt';
  file('input/config.json',JSON.stringify({DESIGN_NAME:'other',PDK:'nangate45'}));
  const query=()=>violationIndex(root,'owned',1,{check:'max_cap',object:'a/Y'});
  assert.equal(query().summary.max_cap.status,'missing');
  file(report,'padding\n'.repeat(20000)+'max capacitance\na/Y 5.0 6.0 -1.0 (VIOLATED)\nmax cap violation count 1');
  file('implementation/results/nangate45/other/base/6_final.v',' NEW_CELL a (.A(src), .Y(long_wire));\n');
  assert.equal(query().summary.max_cap.status,'complete');
  assert.deepEqual(query().rows.map(r=>[r.line,r.net,r.driver,r.slack]),[[20002,'long_wire','NEW_CELL',-1]]);
  file('implementation/logs/nangate45/other/base/6_report.json',JSON.stringify({finish__timing__drv__max_cap:2}));
  assert.equal(query().summary.max_cap.status,'partial');
  file(report,'max cap violation count 0\n');
  assert.equal(query().summary.max_cap.located,0);
  assert.equal(query().summary.max_cap.status,'partial');
  file('implementation/logs/nangate45/other/base/6_report.json',JSON.stringify({finish__timing__drv__max_cap:0}));
  file(report,'truncated before electrical checks');
  assert.equal(query().summary.max_cap.status,'unverified');
});

test('decision projection preserves user instructions and an outstanding tool call',async()=>{
  const {Session}=await import('@deepseek-ai/dsh-session-store');
  const {createUserMessage,createAssistantMessage}=await import('@deepseek-ai/dsh-llm');
  const {compactDecisionHistory}=await import('../src/decision-context.mjs');
  const {Context}=await import('@deepseek-ai/cordis');
  const {FixtureData}=await import('./fixtures/harness.mjs');
  const s=new Session(await new FixtureData(new Context()).create('decision-fixture',{}),'create'), add=(type,data)=>s.append(type,data,{surfaceOp:'append'});
  const msg=text=>createUserMessage({source:{kind:'user'},content:[{type:'text',text}]});
  add('user/message',msg('固定 20 ns / Keep the clock fixed.'));
  for(let i=0;i<3;i++)add('user/message',createUserMessage({source:{kind:'eda-execution',form:'notice',summary:'completed'},
    content:[{type:'text',text:'completed '.repeat(200)}]}));
  add('user/message',msg('停止 / Stop'));
  add('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{kind:'model',provider:'test',model:'test'},
    content:[{type:'tool-call',id:'pending',name:'eda_read',arguments:'{}'}]})});
  const before=s.deriveMessages().length;
  compactDecisionHistory(s,{runId:'r',receipt:'op'});
  const after=s.deriveMessages();
  assert.ok(after.length<before);
  assert.deepEqual(after.filter(m=>m.source.kind==='user').map(m=>m.content[0].text),['固定 20 ns / Keep the clock fixed.','停止 / Stop']);
  assert.equal(after.at(-1).content[0].id,'pending');
  assert.equal(s.eventAt(1).data.source.summary,'completed');
});

test('route probe calls join in flight and reuse only matching sealed observations',async t=>{
  const {planProbe,claimProbe,probeSummary}=await import('../src/route-probes.mjs');
  const {readOperations,claimOperation}=await import('../src/tool-operations.mjs');
  const {digest}=await import('../../../../engine/runner/project.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-probe-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  function write(relative,value){
    const file=path.join(dir,relative);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(value));
    return file;
  }
  const session={dir},run={runId:'run-a',run:{begin:{timeout:3600},tag:'owned'},state:{engineState:{attempt:1}}};
  const checkpoint={baseline_attempt:1,checkpoint_stage:'cts'},args={checkpoint};
  const image='image-a',config={ROUTING_LAYER_ADJUSTMENT:0.25};
  const manifest=write('attempt-01/checkpoints/cts.json',{image});
  write('attempt-01/input/config.json',config);
  const {key}=planProbe(dir,run,args);
  assert.equal(planProbe(dir,run,{...args,routing_layer_adjustment:0.25}).key,key);
  assert.notEqual(planProbe(dir,run,{...args,routing_layer_adjustment:0.15}).key,key);
  const owner=claimOperation(session,'eda_route_probe',args,'call-1');
  const alias=claimOperation(session,'eda_route_probe',args,'call-2');
  assert.equal(claimProbe(session,key,owner.id).owner,owner.id);
  assert.equal(claimProbe(session,key,alias.id).owner,owner.id);
  alias.save({executionStatus:'running',probeOwner:owner.id});
  const link={directory:'runs/run-a',requestId:'req-a',runId:'run-a',tag:'owned',action:'route_probe'};
  owner.save({links:[link],executionStatus:'running'});
  const folder='attempt-01/route-probes/'+'a'.repeat(64),hash=digest(manifest);
  const row={checkpoint,checkpoint_sha256:hash,receipt:folder+'/receipt.json',image,probe_deadline_seconds:600,
    probe_iterations:5,status:'timeout',returncode:124,adjustment:0.25,comparisons:[{status:'incomparable',baseline:'other.json'}]};
  write(row.receipt,row);
  assert.equal(planProbe(dir,run,args).cached,undefined);
  write(folder+'/fixture.json',{checkpoint_sha256:hash,config});
  const cached=planProbe(dir,run,args).cached;
  const exploration={through:'global_route',candidates:[{}, {ROUTING_LAYER_ADJUSTMENT:0.15}]};
  assert.equal(planProbe(dir,run,{...args,exploration}),null);
  const candidates=[{status:'completed'}, {status:'pruned',dominated_by:'candidate-1'}];
  const comparisons=[{baseline:'candidate-1',candidate:'candidate-2',status:'insufficient_evidence',measurements:null}];
  const batch=probeSummary({...row,scope:'orfs-exploration',plan:exploration,parallelism:2,candidates,comparisons,
    receipt:'attempt-01/explorations/'+'b'.repeat(64)+'/receipt.json',status:'partial',returncode:0},'owned');
  assert.equal(batch.stage,'exploration');
  assert.deepEqual(batch.comparisons,comparisons);
  assert.equal(batch.returncode,0);
  assert.equal(batch.formalRouteVerified,false);
  assert.equal(batch.candidates[1].dominated_by,'candidate-1');
  assert.match(batch.evidence.evidenceId,/^ev1-/);
  assert.equal(cached.reused,true);
  assert.equal(cached.returncode,124);
  assert.equal(cached.formalRouteVerified,false);
  assert.equal(cached.comparisons[0].overflowReductionPct,null);
  write(link.directory+'/responses/req-a.json',{id:'req-a',ok:true,result:row});
  const observed=readOperations(session,{operation_id:alias.id});
  assert.equal(observed.executionStatus,'failed');
  assert.deepEqual(observed.probe,probeSummary(row,'owned'));
  run.run.begin.timeout=90;
  assert.equal(planProbe(dir,run,args).cached,undefined);
  run.run.begin.timeout=3600;
  write('attempt-01/checkpoints/cts.json',{image,revision:2});
  assert.equal(planProbe(dir,run,args).cached,undefined);
});

test('missing report suggestions resolve to actual evidence and distinguish physical hints from effective config',async t=>{
  const {diagnosticSources,physicalHintSummary}=await import('../src/report-query.mjs');
  const {resolveSessionArtifact}=await import('../src/session-artifacts.mjs');
  const {TEXT_REPORT}=await import('../src/report-text.mjs');
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'eda-sources-')),tag='owned';
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const job=path.join(workspace,'desktop/eda/.runtime/runs',tag),attempt=path.join(job,'attempt-02');
  const session={workspace,dir:workspace,sessionFile:path.join(workspace,'session.json')};
  fs.writeFileSync(session.sessionFile,JSON.stringify({boundTags:[tag]}));
  fs.mkdirSync(path.join(attempt,'implementation'),{recursive:true});
  fs.mkdirSync(path.join(attempt,'input'));
  fs.writeFileSync(path.join(attempt,'implementation/config.mk'),'export PLACE_DENSITY = 0.63\n');
  fs.writeFileSync(path.join(attempt,'input/project-physical-hints.json'),JSON.stringify({
    source:'config.mk',sha256:'source-digest',applied:false,changes:{PLACE_DENSITY:0.54}}));
  const [suggestion]=diagnosticSources(job,tag,2,'wrong/base/config.mk');
  const file=resolveSessionArtifact(session,undefined,{evidenceId:suggestion.read.arguments.evidence_id}).file;
  assert.ok(TEXT_REPORT.test(file));
  assert.match(fs.readFileSync(file,'utf8'),/0\.63/);
  const hints=physicalHintSummary(job,tag,2);
  assert.equal(hints.applied,false);
  assert.equal(hints.suggested.PLACE_DENSITY,0.54);
  assert.equal(hints.effective.PLACE_DENSITY,'0.63');
  const logs='implementation/logs/nangate45/top/base';
  fs.mkdirSync(path.join(job,'attempt-01',logs),{recursive:true});
  fs.writeFileSync(path.join(job,'attempt-01',logs,'1_1_yosys_canonicalize.log'),'sealed synthesis');
  fs.writeFileSync(path.join(attempt,'checkpoint-reuse.json'),JSON.stringify({stage:'synthesis',source_attempt:1}));
  const missing='attempt-02/'+logs+'/1_1_yosys.log';
  const {artifactReference}=await import('../../../../engine/runner/report-index.mjs');
  assert.throws(()=>resolveSessionArtifact(session,undefined,{evidenceId:artifactReference(missing,tag).evidenceId}),
    err=>err.message.startsWith('EVIDENCE_NOT_FOUND:') && err.tag===tag && err.evidencePath===missing);
  const [original]=diagnosticSources(job,tag,2,missing);
  assert.equal(original.sourceAttempt,1);
  assert.equal(original.path,'attempt-01/'+logs+'/1_1_yosys_canonicalize.log');
});

test('synthesis decisions expose measured INIT coverage and mapped cells without copying the evidence',async t=>{
  const {synthesisResults}=await import('../src/report-query.mjs');
  const {noticeSnapshot}=await import('../src/decision-context.mjs');
  const job=fs.mkdtempSync(path.join(os.tmpdir(),'eda-synth-'));
  t.after(()=>fs.rmSync(job,{recursive:true,force:true}));
  function write(name,body){
    const file=path.join(job,'attempt-01',name);
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);
  }
  write('input/config.json','{"DESIGN_NAME":"top"}');
  assert.equal(synthesisResults(job,'tag',1).memories,null);
  const cell=INIT=>({type:'$mem_v2',parameters:{SIZE:'10',WIDTH:'10',INIT}});
  write('implementation/results/nangate45/top/base/mem.json',JSON.stringify({modules:{top:{cells:{
    rom:cell('1010'),ram:cell('xxxx'),partial:cell('1x00')}}}}));
  write('implementation/reports/nangate45/top/base/synth_stat.txt','=== other ===\n  9 - 9 - cells\n=== top ===\n  27 1.2E+02 27 1.2E+02 cells\n');
  const summary=synthesisResults(job,'tag',1);
  assert.equal(summary.mappedCells,27);
  assert.deepEqual([summary.memories.fullyInitialized,summary.memories.partial,summary.memories.unknown],[1,1,1]);
  assert.equal(summary.memories.largest.bits,4);
  const full={stage:'synthesis',contract:{period:20,sdcPolicy:'fixed',functionalSpec:'x'.repeat(2000)},
    decision:{phase:'input',decision:{action:'stage',stage:'synthesis',reason:'y'.repeat(2000)}},synthesis:summary};
  const notice=noticeSnapshot(full);
  assert.equal(notice.contract.sdcPolicy,'fixed');
  assert.equal(notice.decision.action,'stage');
  assert.equal(notice.synthesis,summary);
  assert.ok(JSON.stringify(notice).length<JSON.stringify(full).length/2);
  assert.equal(full.contract.functionalSpec.length,2000);
});

test('ordinary congestion repairs preserve qualitative hypotheses; controlled comparisons require a measured target',async t=>{
  const {repairHypothesis,compareRepairObservations}=await import('../src/repair-candidates.mjs');
  const {artifactReference}=await import('../../../../engine/runner/report-index.mjs');
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'eda-hypothesis-')),tag='owned';
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const job=path.join(workspace,'desktop/eda/.runtime/runs',tag);
  fs.mkdirSync(path.join(job,'attempt-01'),{recursive:true});
  const session={workspace,dir:workspace,sessionFile:path.join(workspace,'session.json')};
  fs.writeFileSync(session.sessionFile,JSON.stringify({boundTags:[tag]}));
  const receipt='attempt-01/route-execution.json';
  fs.writeFileSync(path.join(job,receipt),'{"failure_category":"global_route_timeout"}');
  const input={cause:'Global routing exhausted its deadline',side_effects:'Increased wire length',
    falsify:'Formal route hits the same deadline',evidence_ids:[artifactReference(receipt,tag).evidenceId]};
  const result=repairHypothesis(session,input,tag);
  const minimal=repairHypothesis(session,{cause:input.cause,evidence_ids:input.evidence_ids},tag);
  assert.equal(minimal.evidence[0].path,receipt);
  assert.equal(minimal.sideEffects,undefined);
  assert.equal(result.cause,input.cause);
  assert.deepEqual(result.guardrails,[]);
  assert.equal(result.evidence[0].path,receipt);
  assert.equal(compareRepairObservations({}, {},result).hypothesisStatus,'inconclusive');
  assert.throws(()=>repairHypothesis(session,input,tag,{comparison:true}),/positive min_gain/);
  assert.throws(()=>repairHypothesis(session,{...input,expected:{metric:'setupNs',min_gain:0}},tag),/positive min_gain/);
});

test('detailed operation queries skip actions without request IDs and match only their own receipts',async t=>{
  const {readOperations,claimOperation}=await import('../src/tool-operations.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-recovery-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const session={dir};
  const run={directory:'runs/run-test',runId:'run-test',tag:'owned'};
  const pathFor=file=>path.join(dir,run.directory,file);
  fs.mkdirSync(pathFor('responses'),{recursive:true});
  const write=(file,value)=>fs.writeFileSync(pathFor(file),JSON.stringify(value));
  const recovery=claimOperation(session,'eda_recover',{},'recover');
  const read=()=>readOperations(session,{operation_id:recovery.id,include_result:true});
  const saved={runId:run.runId,recovering:true};
  const launch={...run,action:'resume-launch'};
  write('state.json',{status:'running'});
  recovery.save({links:[launch],result:saved});
  assert.deepEqual(read().result,saved);
  assert.equal(read().actions[0].executionStatus,'unknown');
  const restore={...run,action:'restore',requestId:'req-restore'};
  recovery.save({links:[launch,restore]});
  write('state.json',{status:'running',actionId:'req-restore'});
  assert.deepEqual(read().actions.map(a=>a.executionStatus),['unknown','running']);
  write('responses/req-restore.json',{id:'req-other',ok:true,result:{other:true}});
  assert.deepEqual(read().result,saved);
  // Legacy versions recorded a successful supervisor launch even while restore was pending.
  recovery.save({executionStatus:'succeeded',result:{reattaching:true,executionStatus:'succeeded'}});
  assert.equal(read().executionStatus,'running');
  write('state.json',{status:'interrupted',actionId:'req-restore'});
  assert.equal(read().executionStatus,'unknown');
  assert.equal(read().result,undefined);
  write('responses/req-restore.json',{id:'req-restore',action:'stage',ok:true,result:{other:true}});
  assert.equal(read().executionStatus,'unknown');
  assert.equal(read().resultEvidence,undefined);
  write('responses/req-restore.json',{id:'req-restore',action:'restore',ok:true,result:{restored:true}});
  const restored=read();
  assert.deepEqual(restored.result,{restored:true});
  assert.equal(restored.executionStatus,'succeeded');
  assert.deepEqual(restored.actions.map(a=>a.executionStatus),['unknown','succeeded']);
  const compact=readOperations(session,{operation_id:recovery.id});
  assert.equal(compact.resultEvidence.path,'runs/run-test/responses/req-restore.json');
  assert.deepEqual(compact.resultEvidence,restored.resultEvidence);
  write('responses/req-restore.json',{id:'req-restore',action:'restore',ok:false,error:'interrupted',executionStatus:'failed'});
  assert.deepEqual(read().result,{error:'interrupted',executionStatus:'failed'});
  assert.equal(read().executionStatus,'failed');
  assert.equal(readOperations(session,{operation_id:recovery.id}).executionStatus,'failed');
  assert.equal(readOperations(session,{operation_id:recovery.id}).result,undefined);
});

test('operation listing can include a local launch, cancellation or unbound route probe',async t=>{
  const {readOperations,claimOperation}=await import('../src/tool-operations.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-operation-list-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const [tool,action] of [['eda_begin','launch'],['eda_cancel','cancel'],['eda_route_probe','route_probe']]){
    const op=claimOperation({dir},tool,{},tool);
    op.save({links:[{directory:'runs/run-test',runId:'run-test',action}],result:{tool}});
  }
  const {operations}=readOperations({dir},{include_result:true});
  assert.equal(operations.length,3);
  for(const item of operations){
    assert.equal(item.actions[0].requestId,null);
    assert.equal(item.actions[0].executionStatus,'unknown');
    assert.equal(item.actions[0].probe,undefined);
    assert.deepEqual(item.result,{tool:item.tool});
  }
});

test('a supervised SSH reattachment wakes its owner once, including after a host restart',async t=>{
  const {installRunProgress}=await import('../src/run-progress.mjs');
  const {claimOperation}=await import('../src/tool-operations.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-reattach-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const runId='run-test',directory='runs/'+runId;
  const events=[],notices=[],logs=[],hooks=new Map();
  const session={dir,workspace:dir,sessionFile:path.join(dir,'session.json'),taskDir:dir,task:()=>null,
    currentRunId:runId,runDir:id=>path.join(dir,'runs',id),observeOnly:true,log:m=>logs.push(m)};
  const write=(name,value)=>{
    const file=path.join(dir,directory,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(value));
  };
  write('run.json',{runId,tag:'owned',begin:{model_supervised:true,flowProfile:{runtime:'ssh'}}});
  const state={status:'idle',actionId:'req-a',engineState:{phase:'route',reviewed:['route'],next_actions:['stage:extracted_sta']}};
  write('state.json',state);
  write('heartbeat.json',{pid:process.pid,at:Date.now()});
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {};});
  installRunProgress({on:(event,fn)=>hooks.set(event,fn)},{forExec:()=>session});
  const attach=()=>hooks.get('agent/created')({agent:{session:{snapshotEvents:()=>events},steer:m=>notices.push(m)}});
  const record=(requestId,source,reattaching)=>{
    const op=claimOperation(session,'eda_recover',{},requestId,undefined,source);
    op.save({links:[{directory,runId,action:'restore',requestId}],executionStatus:'succeeded',result:{reattaching}});
    return op;
  };
  const op=record('req-a','model',true);
  // Only the restore notification should be delivered after the worker resolves
  // a previously unknown request. The old receipt is still queryable.
  const original=claimOperation(session,'eda_advance',{},'prior',undefined,'model');
  original.save({links:[{directory,runId,action:'advance',requestId:'req-previous'}],executionStatus:'unknown',
    deliveryStatus:'failed',reviewOperationId:'review',error:'connection lost'});
  write('responses/req-previous.json',{id:'req-previous',action:'advance',ok:true,reconciledBy:'req-a',
    result:{executed:{action:'stage'},state:state.engineState}});
  const response={id:'req-a',action:'restore',ok:true,result:{restored:true,state:state.engineState}};
  attach();tick();
  write('responses/req-a.json',{...response,id:'req-stale'});tick();
  write('responses/req-a.json',{...response,action:'stage'});tick();
  write('responses/req-a.json',response);
  write('state.json',{...state,actionId:'req-b'});tick();
  write('state.json',{...state,pauseRequested:true});tick();
  write('state.json',{...state,batchWait:{queue:true}});tick();
  write('state.json',{...state,status:'cancelled'});tick();
  assert.deepEqual(notices,[]);
  write('state.json',state);tick();tick();
  assert.deepEqual(logs,[]);
  assert.equal(notices.length,1);
  assert.equal(notices[0].source.summary,'eda-completed-'+op.id);
  const payload=JSON.parse(notices[0].content[0].text);
  assert.equal(payload.operation,'restore');
  const {readOperations}=await import('../src/tool-operations.mjs');
  const previous=readOperations(session,{operation_id:original.id});
  assert.equal(previous.executionStatus,'succeeded');
  assert.equal(previous.actions[0].reconciledBy,'req-a');
  assert.equal(previous.resultEvidence.path,'runs/run-test/responses/req-previous.json');
  assert.match(payload.instruction,/eda_advance/);
  assert.deepEqual(payload.snapshot.reviewed,['route']);
  events.push({type:'user/message',data:notices[0]});
  attach();tick();
  for(const [id,source,reattaching] of [['req-b','external-api',true],['req-c','model',false]]){
    record(id,source,reattaching);
    write('state.json',{...state,actionId:id});
    write('responses/'+id+'.json',{...response,id});tick();
  }
  assert.equal(notices.length,1);
  const failed=record('req-d','model',true);
  failed.save({executionStatus:'running',result:{running:true,detached:true,reattaching:true}});
  write('state.json',{...state,actionId:'req-d',status:'interrupted',closeReason:'ssh-detached'});
  write('responses/req-d.json',{id:'req-d',action:'restore',ok:false,error:'network unavailable'});
  tick();tick();
  assert.equal(notices.length,2);
  assert.equal(JSON.parse(notices[1].content[0].text).ok,false);
  assert.deepEqual(logs,[]);
});

test('restart follows an unused model decision on the original checkpoint, never a user queue or another stage', async t=>{
  const {installRunProgress,progressVersion}=await import('../src/run-progress.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-wake-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const runId='run-test',folder=path.join(dir,'runs',runId);
  fs.mkdirSync(folder,{recursive:true});
  const session={dir,workspace:dir,currentRunId:runId,sessionId:'owner',runDir:()=>folder,taskDir:dir,
    task:()=>({id:'task',version:1,requirementsStatus:'confirmed'}),log:()=>{}};
  const save=(name,value)=>fs.writeFileSync(path.join(folder,name+'.json'),JSON.stringify(value));
  save('run',{runId,tag:'test',sessionId:'owner',taskId:'task',taskVersion:1,begin:{model_supervised:true}});
  save('heartbeat',{at:Date.now(),pid:process.pid});
  const before={phase:'signoff',attempt:1,stage_index:5,checkpoint:{sha256:'current'}};
  save('decision-snapshot',{runId,operationId:'op-a',progressVersion:progressVersion(runId,{...before,reviewed:[],progress_version:10}),
    receiptBoundary:progressVersion(runId,before)});
  const state={...before,reviewed:['signoff'],progress_version:11,
    model_decision:{source:'model',used:false,decision:{action:'verify'}}};
  save('state',{status:'idle',engineState:state});
  const receipt={source:{kind:'eda-execution',summary:'eda-completed-op-a'}};
  const events=[{type:'user/message',data:receipt},{type:'tool/call',data:{name:'eda_review'}},
    {type:'turn/end',data:{reason:{kind:'completed'}}},{type:'user/message',data:{source:{kind:'time-context'}}}];
  let tick,now=0,wakes=0;
  const inbox={hasPending:false};
  const hooks=new Map(),notices=[];
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {};});
  installRunProgress({on:(name,fn)=>hooks.set(name,fn)},{forExec:()=>session,access:'workspace'},{now:()=>now});
  const attach=()=>hooks.get('agent/created')({agent:{session:{snapshotEvents:()=>events},inbox,
    steer:message=>notices.push(message),wake:()=>wakes++}});
  attach();tick();
  now=9000;
  attach();
  save('state',{status:'idle',engineState:{...state,checkpoint:{sha256:'changed'}}});
  tick();
  save('state',{status:'idle',engineState:state});
  Object.assign(inbox,{hasPending:true,nextStep:[receipt],nextTurn:[{source:{kind:'user'}}]});
  tick();
  assert.equal(wakes,0);
  assert.equal(notices.length,0);
  inbox.hasPending=false;
  tick();tick();
  assert.equal(notices.length,1);
  assert.match(notices[0].content[0].text,/eda_advance/);
  now+=20000;
  state.model_decision.decision={action:'restart'};
  save('state',{status:'idle',engineState:state});
  events.push({type:'turn/end',data:{reason:{kind:'aborted',reason:{kind:'user'}}}});
  tick();
  assert.equal(notices.length,1);
  events.push({type:'turn/start'},{type:'user/message',data:notices[0]},
    {type:'tool/call',data:{name:'eda_review'}},{type:'turn/end',data:{reason:{kind:'completed'}}});
  tick();
  assert.equal(notices.length,2);
  assert.match(notices[1].content[0].text,/eda_restart/);
});

test('plain repair notes stay qualitative and comparisons cannot bypass the evidence contract',async()=>{
  const {normalizeRestart}=await import('../src/tools/optimization.mjs');
  const args={changes:{CAP_MARGIN:20},reason:'preserve clocks',hypothesis:'reduce cap violations'};
  assert.deepEqual(normalizeRestart(args),{changes:args.changes,reason:'preserve clocks\nreduce cap violations'});
  const comparison={...args,comparison:{baseline_attempt:1,checkpoint_stage:'cts'}};
  assert.equal(normalizeRestart(comparison),comparison);
});

test('scoped aliases resolve only owned reports and reject traversal, symlinks and foreign IDs',async t=>{
  const {fileAliases}=await import('../src/scoped-files.mjs');
  const {artifactReference}=await import('../src/session-artifacts.mjs');
  const {engineRunDir}=await import('../src/runs.mjs');
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'owned-reports-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const tag='owned',root=path.join(workspace,'project'),job=engineRunDir(workspace,tag);
  fs.mkdirSync(root);
  const session={workspace,dir:workspace,sessionFile:path.join(workspace,'session.json'),projectOrThrow:()=>({root})};
  fs.writeFileSync(session.sessionFile,JSON.stringify({boundTags:[tag]}));
  const relative='attempt-01/route.log',file=path.join(job,relative);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,'header\nroute failed\nend');
  const tools=Object.fromEntries(fileAliases(session).map(t=>[t.name,t.run]));
  const id=artifactReference(relative,tag).evidenceId;
  for(const name of [relative,file,id]){
    const read=await tools.read({file_path:name,offset:2,limit:1});
    assert.equal(read.text,'route failed');
    assert.equal(read.evidenceId,id);
  }
  assert.equal(tools.grep({path:relative,pattern:'failed'}).results[0].line,2);
  assert.deepEqual(tools.glob({path:path.dirname(file),pattern:'*.log'}).files,[relative]);
  fs.writeFileSync(file,'padding\n'.repeat(20000)+'last report line');
  assert.equal((await tools.read({file_path:id,offset:20001,limit:1})).text,'last report line');
  for(const name of [artifactReference(relative,'foreign').evidenceId, path.join(workspace,'foreign.log'),
    'attempt-01/../manifest.json','attempt-01/.env']){
    await assert.rejects(async()=>tools.read({file_path:name}));
  }
  if(process.platform!=='win32'){
    fs.symlinkSync(file,path.join(job,'attempt-01/link.log'));
    assert.throws(()=>tools.read({file_path:'attempt-01/link.log'}),/symlinks/);
  }
});

test('restart accepts top-level evidence aliases without changing nested or caller evidence',async()=>{
  const {normalizeRestart}=await import('../src/tools/optimization.mjs');
  const hypothesis={cause:'measured load'};
  const args={hypothesis,evidence_ids:['ev1-a'],evidence_refs:['ev1-a','attempt-01/verdict.json']};
  assert.deepEqual(normalizeRestart(args).hypothesis.evidence_ids,['ev1-a','attempt-01/verdict.json']);
  assert.deepEqual(hypothesis,{cause:'measured load'});
  assert.deepEqual(normalizeRestart({...args,hypothesis:{...hypothesis,evidence_ids:['ev1-b']}}).hypothesis.evidence_ids,['ev1-b']);
  assert.throws(()=>normalizeRestart({...args,evidence_refs:'wrong'}),/array/);
});

test('restart normalizes nested evidence_refs, deduplicates aliases and keeps explicit IDs authoritative',async()=>{
  const {normalizeRestart}=await import('../src/tools/optimization.mjs');
  const cause='measured load';
  const hypothesis=Object.freeze({cause,evidence_refs:Object.freeze(['ev1-a','ev1-a'])});
  const expected={hypothesis:{cause,evidence_ids:['ev1-a']}};
  assert.deepEqual(normalizeRestart({hypothesis}),expected);
  assert.deepEqual(normalizeRestart({hypothesis:{...hypothesis,evidence_ids:[]},
    evidence_ids:['ev1-b'],evidence_refs:['ev1-a','ev1-c']}),
    {hypothesis:{cause,evidence_ids:['ev1-a','ev1-b','ev1-c']}});
  assert.deepEqual(normalizeRestart({hypothesis:{...hypothesis,evidence_ids:['ev1-c']}}),
    {hypothesis:{cause,evidence_ids:['ev1-c']}});
  assert.throws(()=>normalizeRestart({hypothesis:{cause,evidence_refs:'ev1-a'}}),/array/);
});
