const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
test('permission presets preserve legacy behavior and never silently approve failed reviews',async()=>{
 const {authorize}=await import('../../engine/runner/access.mjs');let count=0;const ask=async()=>{count++;return {answers:[{selected:['Allow once']}]};};
 await authorize('workspace-write','project_write',{},ask,{});assert.equal(count,0);
 await authorize('workspace-write','project_run',{},ask,{});await authorize('workspace-write','eda_begin',{},ask,{});assert.equal(count,2);
 await authorize('full-access','project_run',{},ask,{});await authorize('workspace','eda_begin',{},ask,{});assert.equal(count,2);
 await authorize('auto-review','project_read',{},ask,{},async()=>({allow:true}));assert.equal(count,2);
 await authorize('auto-review','project_write',{},ask,{},async()=>{throw Error('offline');});assert.equal(count,3);
 await assert.rejects(authorize('auto-review','project_write',{},async()=>({answers:[{selected:['拒绝']}]}),{},async()=>({allow:false})),/did not authorize/);
 await assert.rejects(authorize('auto-review','project_write',{},ask,{signal:AbortSignal.abort()},async()=>({allow:true})));assert.equal(count,3);
 await assert.rejects(authorize('read-only','project_write',{},ask,{},async()=>({allow:true})),/Read-only/);
});
test('same-model reviewer records decisions and real usage; malformed/truncated decisions require a human',async()=>{
 const {createAccessReviewer}=await import('../compat/access-review.mjs');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-review-')),requests=[],events=[];
 const responses=[['stop','{"allow":true,"reason":"范围内读取"}'],['stop','{"allow":false,"reason":"超出用户任务"}'],['stop','not json'],['length','{"allow":true,"reason":"partial"}']];
 const server=http.createServer(async(req,res)=>{let body='';for await(const b of req)body+=b;requests.push(JSON.parse(body));const [finish_reason,content]=responses.shift();res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'fixture',usage:{prompt_tokens:100,completion_tokens:10,prompt_cache_hit_tokens:80},choices:[{finish_reason,message:{role:'assistant',content}}]}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{const review=createAccessReviewer({traceDir:dir,userRequest:'读取 counter.v',provider:{model:'fixture',endpoint:`http://127.0.0.1:${server.address().port}`}},'fixture',(method,data)=>events.push({method,data}));
 assert.equal((await review('project_read',{path:'counter.v'})).allow,true);assert.equal((await review('project_write',{path:'other.v'})).allow,false);assert.equal((await review('project_read',{})).incomplete,true);assert.equal((await review('project_read',{})).allow,false);
 assert.equal(requests.length,4);assert.ok(requests.every(r=>r.model==='fixture'&&!r.tools));assert.match(requests[0].messages[1].content,/读取 counter.v/);
 const usage=events.filter(e=>e.method==='studio.stream');assert.equal(usage.length,4);assert.ok(usage.every(e=>e.data.purpose==='permission-review'&&e.data.usage.prompt_tokens===100));assert.equal(new Set(usage.map(e=>e.data.turn)).size,4);
 assert.equal(fs.readFileSync(path.join(dir,'permission-review/decisions.jsonl'),'utf8').trim().split('\n').length,4);
 }finally{await new Promise(r=>server.close(r));}
});
