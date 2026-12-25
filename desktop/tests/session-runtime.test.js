const {test}=require('node:test'),assert=require('node:assert/strict');
const {resolveRuntime,liveWorker}=require('../compat/session-runtime');
test('orphan markers, live reattached tools and current Harness use one state authority',()=>{
 assert.equal(resolveRuntime({state:'running'}).state,'interrupted');assert.equal(resolveRuntime({state:'waiting-user'}).busy,false);
 const workers=[{id:'run',status:{state:'running',heartbeat:Date.now()/1000}}];const r=resolveRuntime({state:'failed'},null,workers);assert.equal(r.busy,true);assert.equal(r.canStop,true);assert.equal(r.owner,'eda-worker');assert.equal(resolveRuntime({state:'running'},null,[{...workers[0],cancelling:true}]).state,'cancelling');
 assert.equal(liveWorker({state:'running',heartbeat:1}),false);assert.equal(resolveRuntime({state:'running'},{turn:{done:true}}).busy,false);assert.equal(resolveRuntime({state:'idle'},{turn:{done:false,question:{state:'pending'}}}).state,'waiting-user');
});
