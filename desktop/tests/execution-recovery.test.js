require('../src/agent-host.cjs');
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('response timeout closes and settles the adapter before allowing retry',async()=>{
 const {boundedResponse}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const request={signal:new AbortController().signal};let closed=false;
 const next=async function*(){try{await new Promise(resolve=>setTimeout(resolve,15));yield {type:'text-delta',text:'late'};}finally{closed=true;}};
 const rows=[];for await(const row of boundedResponse(next,request,5,50)){assert.equal(closed,true);rows.push(row);}
 assert.equal(rows[0].reason.failure.code,'CHIPGO_MODEL_RESPONSE_TIMEOUT');
 assert.equal(request.signal.aborted,false);
});
test('unconfirmed adapter cancellation cannot trigger the response retry hook',async()=>{
 const {boundedResponse}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const request={signal:new AbortController().signal};let release;
 const rows=[];for await(const row of boundedResponse(async function*(){await new Promise(resolve=>release=resolve);},request,5,5))rows.push(row);
 assert.equal(rows[0].reason.failure.code,'CHIPGO_MODEL_CANCELLATION_UNCONFIRMED');release();
});
test('transient retries recognize provider failures and exclude authentication, quota and user cancellation',async()=>{
 const {transientModelFailure}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 for(const failure of [{code:'TIMEOUT'},{code:'TRANSPORT'},{code:'STREAM_CLOSED'},
   {code:'SERVER',status:500},{code:'HTTP_503'},{message:'HTTP 500 Internal Server Error'}])
   assert.equal(transientModelFailure(failure),true);
 for(const code of ['AUTH','QUOTA','INVALID_REQUEST','ABORTED','RATE_LIMIT'])
   assert.equal(transientModelFailure({code,message:'HTTP 500'}),false);
});
test('step preparation times out without dispatching another step',async t=>{
 const dir=temp(t), handlers={};
 const {installProtocolRecovery}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const controller=new AbortController();
 let cancellations=0,preparations=0;
 const agent={session:{},cancel(){cancellations++;controller.abort();}};
 installProtocolRecovery({on:(name,fn)=>handlers[name]=fn},{forExec:()=>({traceDir:dir})},{preStepTimeoutMs:10});
 await assert.rejects(handlers['agent/pre-step']({agent,turn:1,step:10,signal:controller.signal},()=>{
   preparations++;
   return new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));
 }),/CHIPGO_STEP_PREPARATION_TIMEOUT/);
 assert.equal(preparations,1);
 assert.equal(cancellations,1);
 const events=fs.readFileSync(path.join(dir,'agent-progress.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(events.map(event=>event.status),['started','timeout']);
});
test('a cancelled preparation must settle before a new turn prepares the same phase',async t=>{
 const dir=temp(t),handlers={};
 const {installProtocolRecovery}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const initial=new AbortController();
 const retry=new AbortController();
 const agent={session:{},cancel(){initial.abort();}};
 installProtocolRecovery({on:(name,fn)=>handlers[name]=fn},{forExec:()=>({traceDir:dir})},{preStepTimeoutMs:30});
 const prepare=handlers['agent/pre-step'];
 let settle,dispatched=0;
 await assert.rejects(prepare({agent,turn:1,step:2,signal:initial.signal},()=>new Promise(resolve=>{settle=resolve;})),/TIMEOUT/);
 const pending=prepare({agent,turn:2,step:1,signal:retry.signal},async()=>++dispatched);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(dispatched,0);
 settle();
 assert.equal(await pending,1);
});
function temp(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-recovery-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));return root;}
test('malformed response recovery is bounded, persistent, cancellable and does not steer the chat',async t=>{
 const root=temp(t),handlers={},session={dir:root,taskDir:path.join(root,'task'),traceDir:path.join(root,'trace'),log:()=>{}};fs.mkdirSync(session.traceDir);
 const {installProtocolRecovery}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const ctx={on:(name,fn)=>handlers[name]=fn},store={forExec:()=>session};
 installProtocolRecovery(ctx,store,{sleep:async()=>{}});
 const payload={agent:{},turn:1,step:2,config:{provider:'deepseek-account'},reason:{kind:'error',failure:{code:'MALFORMED_RESPONSE'}},signal:new AbortController().signal};let delegates=0;
 const call=()=>handlers['agent/request-finish'](payload,async()=>{delegates++;});
 assert.deepEqual(await call(),{kind:'retry'});assert.deepEqual(await call(),{kind:'retry'});assert.equal(await call(),undefined);assert.equal(delegates,0);
 installProtocolRecovery(ctx,store,{sleep:async()=>{}});assert.equal(await call(),undefined);
 const state=JSON.parse(fs.readFileSync(path.join(root,'protocol-recovery.json')));
 assert.equal(state.last.provider,payload.config.provider);
 payload.reason={kind:'error',failure:{code:'AUTH'}};await call();assert.equal(delegates,1);
 payload.reason={kind:'stop'};await call();assert.equal(delegates,2);
 payload.reason={kind:'aborted',failure:{code:'MALFORMED_RESPONSE'}};await call();assert.equal(delegates,2);
 payload.reason={kind:'error',failure:{code:'CHIPGO_MODEL_CANCELLATION_UNCONFIRMED'}};await call();assert.equal(delegates,2);
 payload.reason={kind:'error',failure:{code:'MALFORMED_RESPONSE'}};payload.step=3;const abort=new AbortController();abort.abort();payload.signal=abort.signal;assert.equal(await call(),undefined);
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'protocol-recovery.json'))).turns['1'].total,2);
});
test('scoped file aliases shadow host readers and hide shell tools in the real registry',async t=>{
 const {Context}=await import('@deepseek-ai/cordis'),{ToolRuntime,defineTool}=await import('@deepseek-ai/dsh-tools');
 const {createScope}=await import('@deepseek-ai/dsh-scope');
 const {SessionStore}=await import('../../plugins/dsh/agent/src/state.mjs'),{installScopedFiles}=await import('../../plugins/dsh/agent/src/scoped-files.mjs'),{installConfirmationGuard}=await import('../../plugins/dsh/agent/src/confirmation.mjs');
 const root=temp(t);fs.writeFileSync(path.join(root,'top.v'),'module top;endmodule');fs.writeFileSync(path.join(root,'.env'),'not-public');
  const {executeTool} = await import('../../plugins/dsh/agent/tests/fixtures/harness.mjs');
 const ctx=new Context();ctx.provide('systemPrompt',{tools(){}});const runtime=new ToolRuntime(ctx),store=new SessionStore({workspace:root,access:'full-access'});
  runtime.setRoot(new (await import('@deepseek-ai/dsh-tool-registry-native')).NativeToolRegistry());
  let escaped=0,preset='workspace-write';
 ctx.provide('permissionPresets',{current:()=>preset});
 const presetKey={};const presetScope=createScope(ctx,presetKey);
 t.after(()=>presetScope.dispose());
 for(const name of ['read','glob','grep','working_directory','pwsh'])presetScope.ctx.tools.register(defineTool({name,description:'host',parameters:{},output:{schema:{type:'json'},render:()=>[]},execute:()=>{escaped++;return {native:name};}}));
 installScopedFiles(ctx,store);installConfirmationGuard({tools:runtime},store);
 const agent={id:'alias-session',session:{header:{cwd:root}}};
 const agentScope=createScope(ctx,agent,{parent:presetKey});t.after(()=>agentScope.dispose());
 assert.equal(runtime.get('read'),undefined);
 assert.equal(runtime.get('read',agent).description,'host');
 await ctx.serial('agent/created',{agent});
 const call=(name,args)=>executeTool(runtime, {name,arguments:args,agent,callId:name,signal:new AbortController().signal});
 assert.equal((await call('working_directory',{})).value.path,fs.realpathSync(root));
 assert.match((await call('read',{file_path:'top.v'})).value.text,/module top/);
 assert.deepEqual((await call('glob',{pattern:'*.v'})).value.files,['top.v']);
 assert.equal((await call('read',{file_path:'.env'})).isError,true);assert.equal((await call('read',{file_path:'../outside'})).isError,true);
 const outside=path.join(path.dirname(root),'outside');
 assert.equal((await call('read',{file_path:outside})).isError,true);
 assert.equal(escaped,0);
 preset='danger-full-access';
 const checkout=path.resolve(__dirname,'../..');
 const linked=path.join(temp(t),'source-link');
 fs.symlinkSync(checkout,linked,process.platform==='win32'?'junction':'dir');
 for(const target of [checkout,path.join(checkout,'desktop','scripts'),path.dirname(checkout),linked]){
   assert.throws(()=>store.forSession('protected-project',target),/CHIPGO_SOURCE_PROTECTED/);
   for(const [name,args] of [['read',{file_path:target}],['glob',{pattern:'*.mjs',path:target}],['grep',{pattern:'module',path:target}]]){
     assert.match(JSON.stringify(await call(name,args)),/CHIPGO_SOURCE_PROTECTED/);
   }
 }
 assert.equal(escaped,0);
 assert.deepEqual((await call('read',{file_path:outside})).value,{native:'read'});
 assert.deepEqual((await call('glob',{pattern:'*.v',path:outside})).value,{native:'glob'});
 assert.deepEqual((await call('grep',{pattern:'module',path:outside})).value,{native:'grep'});
 assert.equal((await call('read',{file_path:'../outside'})).isError,true);
 assert.match((await call('read',{file_path:'top.v'})).value.text,/module top/);
 assert.equal(runtime.get('pwsh',agent),undefined);
 const benchmark=t.mock.method(store.forExec({agent}),'task',()=>({
   requirementsStatus:'confirmed',definition:{benchmark:{kind:'local-snapshot'}},
 }));
 assert.equal((await call('read',{file_path:outside})).isError,true);
 assert.equal(escaped,3);
 benchmark.mock.restore();
 preset='workspace-write';
 assert.equal((await call('read',{file_path:outside})).isError,true);
 assert.equal(escaped,3);store.dispose();
});
test('task attempt budget includes all recovery runs and survives policy reload',async t=>{
 const root=temp(t),{attemptBudget,recordPolicy,proposalExecution,executionPolicy}=await import('../../core/src/policy/execution-policy.mjs');
 const task={id:'t',version:1,definition:{execution:{max_attempts:3,mode:'physical-only'}}};
 const jobs=['one','two'].map(n=>path.join(root,n));
 for(const [i,job] of jobs.entries())for(let n=1;n<=(i===0?2:1);n++){const dir=path.join(job,'attempt-'+String(n).padStart(2,'0'),'input');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'task-requirements.json'),JSON.stringify({id:'t',version:1}));}
 assert.equal(attemptBudget(task,root,jobs).remaining,0);assert.equal(attemptBudget(task,root,jobs).used,3);
 recordPolicy(root,task,{max_attempts:5,mode:'physical-only'},{confirmed:true});assert.equal(attemptBudget(task,root,jobs).remaining,2);
 recordPolicy(root,task,{max_attempts:5,mode:'rtl-and-physical'},{confirmed:true});assert.equal(executionPolicy(task,root).mode,'physical-only');
 assert.equal(proposalExecution(task,{execution:{mode:'rtl-and-physical'}},'不改变源码RTL，只做后端物理实现').mode,'physical-only');
});
test('exact structured revision approval works without fabricating a user quote',async t=>{
 const root=temp(t),source=path.join(root,'source'),vault=path.join(root,'task');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'top.v'),'module top;endmodule');
 const {createVersion,reviseRequirements,confirmedRevision}=await import('../../engine/runner/task.mjs');createVersion(vault,source,{functionalSpec:'test',period:20});
 const args={expected_version:1,changes:{period:10},reason:'confirmed new target'};
 assert.throws(()=>reviseRequirements(vault,args,''),/Quote the current/);
 assert.throws(()=>reviseRequirements(vault,args,'',{expected_version:1,changes:JSON.stringify(args.changes)}),/Quote the current/);
 const approved=confirmedRevision(args,{questionId:'revision',selected:true});
 assert.throws(()=>reviseRequirements(vault,{...args,changes:{period:40}},'',approved),/Quote the current/);
 const updated=reviseRequirements(vault,args,'',approved);assert.equal(updated.version,2);assert.equal(updated.definition.period,10);
 assert.equal(updated.revision?.source||JSON.parse(fs.readFileSync(path.join(vault,'versions/v2/revision.json'))).source,'confirmed-change-question');
});
test('physical-only mode prevents tool RTL edits and rejects modified RTL at admission',async t=>{
 const root=temp(t),source=path.join(root,'source'),vault=path.join(root,'task');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'top.v'),'module top(input clk);endmodule');
 const {createVersion}=await import('../../engine/runner/task.mjs'),{ProjectTools}=await import('../../engine/runner/project.mjs'),{assertRtlPolicy}=await import('../../core/src/policy/execution-policy.mjs');
 const task=createVersion(vault,source,{functionalSpec:'fixed RTL',period:20,execution:{mode:'physical-only'}}),p=new ProjectTools({taskDir:vault,projectFolder:task.workFolder,traceDir:path.join(root,'trace'),allowEda:true});
 p.read({path:'top.v'});assert.throws(()=>p.write({path:'top.v',text:'module changed;endmodule'}),/RTL_EDIT_FORBIDDEN/);
 p.write({path:'new_test.py',text:'print(1)'});
 assert.throws(()=>assertRtlPolicy(task,vault,{config:{VERILOG_FILES:['dir::top.v']},source_hashes:{'top.v':'bad'}}),/RTL_EDIT_FORBIDDEN/);
});

test('real DSH loop retries malformed responses, HTTP 500 and a stalled fetch without replaying tools',async t=>{
 const root=temp(t),{Context}=await import('@deepseek-ai/cordis');
 const {SessionStore}=await import('@deepseek-ai/dsh-session-store'),{SessionProjectionRegistry}=await import('@deepseek-ai/dsh-session-projection');
 const {AgentRegistry}=await import('@deepseek-ai/dsh-agent'),{AgentLoop}=await import('@deepseek-ai/dsh-agent-loop');
 const {LlmRuntime,LlmAdapter}=await import('@deepseek-ai/dsh-llm'),{ToolRuntime,defineTool}=await import('@deepseek-ai/dsh-tools'),{SystemPrompt}=await import('@deepseek-ai/dsh-system-prompt');
 const {installProtocolRecovery}=await import('../../plugins/dsh/agent/src/protocol-recovery.mjs');
 const ctx=new Context();new (await import('../../plugins/dsh/agent/tests/fixtures/harness.mjs')).FixtureData(ctx);new SessionProjectionRegistry(ctx);new SessionStore(ctx);const registry=new AgentRegistry(ctx);await registry[(await import('@deepseek-ai/cordis')).Service.init]();const prompt=new SystemPrompt(ctx,SystemPrompt.Config({includeHarnessIdentity:false}));await prompt[(await import('@deepseek-ai/cordis')).Service.init]();const tools=new ToolRuntime(ctx);
  tools.setRoot(new (await import('@deepseek-ai/dsh-tool-registry-native')).NativeToolRegistry());
  const llm=new LlmRuntime(ctx);
 let calls=0,executions=0,aborted=0;const routes=[];
 class Adapter extends LlmAdapter{async*stream(options){calls++;routes.push([options.provider,options.model]);
   if(calls===1){yield {type:'block-start',index:0,blockType:'tool-call'};yield {type:'tool-call-delta',index:0,id:'bad',name:'count',argumentsDelta:'{"bad":'};yield {type:'block-end',index:0,block:{type:'tool-call',id:'bad',name:'count',arguments:'{"bad":'}};yield {type:'finish',reason:{kind:'error',failure:{code:'MALFORMED_RESPONSE',message:'invalid JSON'}}};return;}
   if(calls===2){
     yield {type:'block-start',index:0,blockType:'reasoning'};
     for(let index=0;index<20;index++){
       await new Promise(resolve=>setTimeout(resolve,25));
       yield {type:'reasoning-delta',index:0,text:'still thinking'};
     }
     return;
   }
   if(calls===5){
     yield {type:'finish',reason:{kind:'error',failure:{code:'HTTP_ERROR',status:500,message:'service unavailable'}}};
     return;
   }
   if(calls===6){
     // A stage can finish while the model is waiting for an HTTP response.
     handle.agent.steer({id:'receipt',role:'user',source:{kind:'eda-execution',form:'notice',summary:'eda-completed-op-a'},
       content:[{type:'text',text:'stage completed'}]});
     await new Promise(resolve=>options.signal.addEventListener('abort',()=>{aborted++;resolve();},{once:true}));
     return;
   }
   const block=calls===3?{type:'tool-call',id:'valid',name:'count',arguments:'{}'}:{type:'text',text:'done'};
   yield {type:'block-start',index:0,blockType:block.type};yield {type:'block-end',index:0,block};
   yield {type:'usage',usage:{inputTokens:4,cacheReadTokens:12,outputTokens:2}};
   yield {type:'finish',reason:{kind:calls===3?'tool-calls':'stop'}};
 }}
 llm.registerAdapter(['fixture'],new Adapter());tools.register(defineTool({name:'count',description:'count side effects',parameters:{},output:{schema:{type:'json'},render:()=>[]},execute:()=>({count:++executions})}));
 const trace=path.join(root,'trace');fs.mkdirSync(trace);installProtocolRecovery(ctx,{forExec:()=>({dir:root,traceDir:trace,taskDir:path.join(root,'task'),log:()=>{}})},{sleep:async()=>{},timeoutMs:120,cancelTimeoutMs:70});
 const {installScopedFiles}=await import('../../plugins/dsh/agent/src/scoped-files.mjs'),{SessionStore:EdaStore}=await import('../../plugins/dsh/agent/src/state.mjs');const edaStore=new EdaStore({workspace:root,access:'full-access'});installScopedFiles(ctx,edaStore);
 const {installTaskCost}=await import('../../plugins/dsh/agent/src/task-cost.mjs'),{costBudget}=await import('../../core/src/policy/cost-budget.mjs');installTaskCost(ctx,edaStore);
 const loop=new AgentLoop(ctx,AgentLoop.Config({maxParallelToolCalls:1}));
 await loop[(await import('@deepseek-ai/cordis')).Service.init]();
 const handle=await ctx.agents.create({sessionId:'protocol-real',meta:{cwd:root},agentOptions:{provider:'fixture',model:'fixed'}});
 try{
  handle.agent.steer({id:'user-one',role:'user',source:{kind:'user'},content:[{type:'text',text:'run once'}]});await handle.agent.whenIdle();
  const events=handle.agent.session.snapshotEvents();
  assert.equal(calls,4,JSON.stringify(events.slice(-3)));assert.equal(executions,1);assert.ok(routes.every(r=>r[0]==='fixture'&&r[1]==='fixed'));
  assert.equal(events.filter(e=>e.type==='user/message').length,1);assert.equal(events.filter(e=>e.type==='tool/call').length,1);
  assert.equal(events.filter(e=>e.type==='assistant/attempt').length,2);
  assert.match(fs.readFileSync(path.join(trace,'protocol-recovery.jsonl'),'utf8'),/CHIPGO_MODEL_RESPONSE_TIMEOUT/);
  const session=edaStore.forExec({agent:handle.agent}),budget=costBudget(session.taskDir,session.task());
  assert.equal(budget.modelCalls,4);
  assert.equal(budget.unreportedModelCalls,2);
  assert.equal(budget.totals.cacheReadTokens,24);
  assert.equal(budget.totals.inputTokens,8);
  handle.agent.steer({id:'user-two',role:'user',source:{kind:'user'},content:[{type:'text',text:'continue'}]});
  await handle.agent.whenIdle();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,6);
  assert.equal(aborted,1);
  const end=handle.agent.session.snapshotEvents().findLast(e=>e.type==='turn/end').data;
  assert.equal(end.reason.reason?.reason,'CHIPGO_MODEL_CANCELLATION_UNCONFIRMED',JSON.stringify(end));
  const {supervisedRecovery}=await import('../../plugins/dsh/agent/src/supervised-recovery.mjs');
  let now=0;
  const reconcile=supervisedRecovery({agent:handle.agent,session:{sessionId:'owner',currentRunId:'run-a',taskDir:root,log:()=>{},
    task:()=>({id:'t',version:1,requirementsStatus:'confirmed'})},store:{access:'workspace'},signal:new AbortController().signal,now:()=>now});
  const run={runId:'run-a',live:true,status:'idle',state:{engineState:{phase:'route'}},
    run:{sessionId:'owner',begin:{model_supervised:true},taskId:'t',taskVersion:1},paths:{dir:root,controlFile:path.join(root,'control.json')}};
  assert.equal(handle.agent.inbox.hasPending,true);
  const notice={runId:'run-a',id:'op-a',version:'stable'};
  reconcile(run,notice,'stable');now+=10000;reconcile(run,notice,'stable');
  await handle.agent.whenIdle();
  assert.equal(calls,7);
  assert.equal(executions,1);
  assert.equal(handle.agent.inbox.hasPending,false);
  const messages=handle.agent.session.snapshotEvents().filter(e=>e.type==='user/message' && e.data.source.kind==='eda-execution');
  assert.deepEqual(messages.map(m=>m.data.id),['receipt']);
  assert.equal(handle.agent.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason.kind,'completed');
 }finally{await handle.dispose();edaStore.dispose();}
});

 test('operator evidence purge rejects active runs and preserves project source',async t=>{
  const root=temp(t),{purgeSessionArtifacts}=await import('../../plugins/dsh/agent/src/purge-run-data.mjs');
  const id='session-purge-fixture',base=path.join(root,'desktop/eda/.runtime'),dir=path.join(base,'dsh',id),run=path.join(dir,'runs/run-one'),job=path.join(base,'runs/dsh-123-abc');
  fs.mkdirSync(run,{recursive:true});fs.mkdirSync(job,{recursive:true});fs.writeFileSync(path.join(root,'source.v'),'untouched');
  fs.writeFileSync(path.join(dir,'session.json'),JSON.stringify({sessionId:id,workspace:root}));
  fs.writeFileSync(path.join(run,'run.json'),JSON.stringify({sessionId:id,tag:'dsh-123-abc'}));
  fs.writeFileSync(path.join(run,'state.json'),JSON.stringify({status:'running'}));
  assert.throws(()=>purgeSessionArtifacts(root,[id],true),/Active/);assert.ok(fs.existsSync(job));
  fs.writeFileSync(path.join(run,'state.json'),JSON.stringify({status:'failed'}));
  assert.equal(purgeSessionArtifacts(root,[id]).executed,false);assert.ok(fs.existsSync(dir));
  assert.throws(()=>purgeSessionArtifacts(root,['../escape'],true),/Invalid/);
  assert.equal(purgeSessionArtifacts(root,[id],true).paths.length,2);assert.equal(fs.existsSync(dir),false);assert.equal(fs.readFileSync(path.join(root,'source.v'),'utf8'),'untouched');
  assert.deepEqual(purgeSessionArtifacts(root,[id],true).paths,[]);
 });

 test('large JSON reports expose their summary and can be read completely by byte pages',async t=>{
  const root=temp(t),{reportText}=await import('../../plugins/dsh/agent/src/report-text.mjs'),file=path.join(root,'preflight.json');
  const text=JSON.stringify({ready:true,details:'约束检查🙂'.repeat(12000),end:'done'});fs.writeFileSync(file,text);
  const first=reportText(file);assert.ok(first.text.startsWith('{"ready":true'));assert.equal(first.offset,0);assert.ok(first.nextOffset>=18000&&first.nextOffset<=18003);
  let rebuilt='',offset=0;while(offset!==null){const page=reportText(file,{offset,limit:10000});rebuilt+=page.text;offset=page.nextOffset;}
  assert.equal(rebuilt,text);assert.throws(()=>reportText(file,{offset:-1}),/range/);
  const log=path.join(root,'tool.log');fs.writeFileSync(log,text);assert.ok(reportText(log).text.endsWith('"done"}'));
 });

test('partial workspace deletion can retry terminal session remnants without following unowned run records', async t => {
  const {purgeSessionArtifacts} = await import('../../plugins/dsh/agent/src/purge-run-data.mjs');
  const root = temp(t), id = 'session-orphan-fixture';
  const dir = path.join(root,'desktop/eda/.runtime/dsh',id), control = path.join(dir,'runs/run-one');
  fs.mkdirSync(control,{recursive:true});
  const state = path.join(control,'state.json'), run = path.join(control,'run.json');
  fs.writeFileSync(state,JSON.stringify({status:'running'}));
  assert.throws(() => purgeSessionArtifacts(root,[id],true), /Active/);
  fs.writeFileSync(state,JSON.stringify({status:'closed'}));
  fs.writeFileSync(run,JSON.stringify({sessionId:id,tag:'dsh-123-abc'}));
  assert.throws(() => purgeSessionArtifacts(root,[id],true), /ownership mismatch/);
  fs.unlinkSync(run);
  fs.writeFileSync(path.join(dir,'session.json'),JSON.stringify({sessionId:'someone-else',workspace:root}));
  assert.throws(() => purgeSessionArtifacts(root,[id],true), /ownership mismatch/);
  fs.unlinkSync(path.join(dir,'session.json'));
  assert.deepEqual(purgeSessionArtifacts(root,[id],true).paths, [path.join(fs.realpathSync(root),'desktop/eda/.runtime/dsh',id)]);
  assert.deepEqual(purgeSessionArtifacts(root,[id],true).paths, []);
});

test('a later ownership conflict preserves earlier session data and the workspace deletion can retry', async t => {
  const {installWorkspaceDeletion} = await import('../../plugins/dsh/agent/src/workspace-deletion.mjs');
  const workspace = fs.realpathSync(temp(t)), home = path.join(workspace,'dsh-home');
  const ids = ['session-first-fixture','session-later-fixture'];
  const logs = ids.map(id => path.join(home,'sessions','project',id));
  for (const dir of logs) fs.mkdirSync(dir,{recursive:true});
  const registry = {get:() => ({sessionIds:ids}), archiveSession:async () => {}, delete:async () => true};
  installWorkspaceDeletion({workspaceRegistry:registry,agents:new Map(),on(){},effect(){}},
    {workspace,sessions:new Map()},home);
  const evidence = path.join(workspace,'desktop/eda/.runtime/dsh',ids[1]);
  fs.mkdirSync(evidence,{recursive:true});
  const owner = path.join(evidence,'session.json');
  fs.writeFileSync(owner,JSON.stringify({sessionId:'another-session',workspace}));
  await assert.rejects(registry.delete('project'),/ownership mismatch/);
  assert.ok(logs.every(dir => fs.existsSync(dir)));
  fs.writeFileSync(owner,JSON.stringify({sessionId:ids[1],workspace}));
  assert.equal(await registry.delete('project'),true);
  assert.ok(logs.every(dir => !fs.existsSync(dir)));
});
