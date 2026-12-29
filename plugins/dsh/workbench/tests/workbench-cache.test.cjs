const {test}=require('node:test');
const assert=require('node:assert/strict');
const modulePath='../src/workbench-cache.mjs';
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const options=read=>({read,keyOf:s=>JSON.stringify([s.sessionId,s.runId||null,s.cwd||'']),valid:(v,s)=>v.sessionId===s.sessionId});

test('conversation prefetch shares foreground I/O and explicit refresh sees new evidence',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let calls=0;const pending=deferred();
  const load=createWorkbenchCache(options(async s=>{calls++;return calls===1?pending.promise:{...s,revision:2};}));
  const s={sessionId:'a'},warm=load.prefetch(s),foreground=load(s);await Promise.resolve();assert.equal(calls,1);
  pending.resolve({...s,revision:1});await warm;await foreground;
  assert.equal(load.peek(s).revision,1);assert.equal((await load(s,{preferCache:true})).revision,1);assert.equal(calls,1);
  assert.equal((await load(s)).revision,2);assert.equal(calls,2);
});
test('explicit refresh during a scan reads the new run before returning',async()=>{
  const {createWorkbenchCache}=await import(modulePath);
  const first=deferred(), selection={sessionId:'a'};
  let reads=0;
  const load=createWorkbenchCache(options(async s=>++reads===1?first.promise:{...s,selectedRunId:'new'}));
  const opening=load(selection);
  await Promise.resolve();
  const refreshed=load(selection,{refresh:true});
  const subscriber=load(selection);
  first.resolve({...selection,selectedRunId:'old'});
  assert.equal((await opening).selectedRunId,'old');
  assert.equal((await refreshed).selectedRunId,'new');
  assert.equal((await subscriber).selectedRunId,'new');
  assert.equal(load.peek(selection).selectedRunId,'new');
  assert.equal(reads,2);
});
test('a queued refresh cannot start after its project changes',async()=>{
  const {createWorkbenchCache}=await import(modulePath);
  const first=deferred(), selection={sessionId:'a'};
  let project='old',reads=0;
  const load=createWorkbenchCache({...options(()=>{reads++;return first.promise;}),keyOf:()=>project});
  const warm=load.prefetch(selection);
  await Promise.resolve();
  const refreshed=load(selection,{refresh:true});
  project='new';
  first.resolve(selection);
  assert.equal(await warm,null);
  await assert.rejects(refreshed,{code:'WORKBENCH_SELECTION_CHANGED'});
  assert.equal(reads,1);
});
test('snapshots isolate conversations, run choices and project paths',async()=>{
  const {createWorkbenchCache}=await import(modulePath);const load=createWorkbenchCache(options(async s=>s));
  await load.prefetch({sessionId:'a',runId:'r1',cwd:'/old'});
  for(const s of [{sessionId:'b',runId:'r1',cwd:'/old'},{sessionId:'a',runId:'r2',cwd:'/old'},{sessionId:'a',runId:'r1',cwd:'/new'}])assert.equal(load.peek(s),null);
});
test('deletion during a read cannot repopulate a removed conversation',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let visible=true;const pending=deferred();
  const load=createWorkbenchCache({...options(()=>pending.promise),keyOf:s=>visible?s.sessionId:null});
  const warm=load.prefetch({sessionId:'a'});await Promise.resolve();visible=false;pending.resolve({sessionId:'a'});assert.equal(await warm,null);
  visible=true;assert.equal(load.peek({sessionId:'a'}),null);
});
test('remembering the current project during a workbench read preserves it, switching projects invalidates it',async()=>{
  const {createWorkbenchCache,workbenchSelectionKey}=await import(modulePath);
  const row={id:'a',cwd:require('node:path').resolve('test projects','design')};
  const selection={sessionId:row.id};
  let project='',pending=deferred();
  const load=createWorkbenchCache({...options(()=>pending.promise),keyOf:s=>workbenchSelectionKey(row,s.runId,project,'zh')});
  const opening=load(selection);await Promise.resolve();
  project=row.cwd;
  pending.resolve(selection);
  assert.equal(await opening,selection);
  assert.equal(load.peek(selection),selection);
  pending=deferred();
  const reading=load(selection);await Promise.resolve();
  project+='-other';
  pending.resolve(selection);
  await assert.rejects(reading,{code:'WORKBENCH_SELECTION_CHANGED'});
  assert.equal(load.peek(selection),null);
  assert.notEqual(workbenchSelectionKey(row,null,project,'zh'),workbenchSelectionKey({...row,cwd:project},null,project,'zh'));
});
test('archive and project changes invalidate already completed snapshots',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let path='/old',visible=true;
  const load=createWorkbenchCache({...options(async s=>s),keyOf:s=>visible?s.sessionId+path:null});
  const s={sessionId:'a'};await load.prefetch(s);visible=false;assert.equal(load.peek(s),null);
  visible=true;path='/new';assert.equal(load.peek(s),null);
});
test('a locale change during foreground I/O is retryable and never caches the old response',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let locale='zh',calls=0;const pending=deferred();
  const load=createWorkbenchCache({...options(async s=>++calls===1?pending.promise:{...s,locale}),keyOf:s=>s.sessionId+locale});
  const request=load({sessionId:'a'});await Promise.resolve();locale='en';pending.resolve({sessionId:'a',locale:'zh'});
  await assert.rejects(request,{code:'WORKBENCH_SELECTION_CHANGED'});assert.equal(load.peek({sessionId:'a'}),null);
  assert.equal((await load({sessionId:'a'})).locale,'en');
});
test('old snapshots paint immediately but prefetch revalidates; least recently used entries are evicted',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let time=0,calls=0;
  const load=createWorkbenchCache({...options(async s=>({...s,revision:++calls})),now:()=>time,maxAge:30,capacity:2});
  for(const sessionId of ['a','b'])await load.prefetch({sessionId});load.peek({sessionId:'a'});await load.prefetch({sessionId:'c'});
  assert.equal(load.peek({sessionId:'b'}),null);time=30;assert.equal(load.peek({sessionId:'a'}).revision,1);
  await load.prefetch({sessionId:'a'});assert.equal(load.peek({sessionId:'a'}).revision,4);
});
test('prefetch failure stays silent and does not poison the next attempt',async()=>{
  const {createWorkbenchCache}=await import(modulePath);let calls=0;
  const load=createWorkbenchCache(options(async s=>{if(++calls===1)throw Error('offline');return s;}));
  assert.equal(await load.prefetch({sessionId:'a'}),null);assert.equal(load.peek({sessionId:'a'}),null);assert.equal((await load({sessionId:'a'})).sessionId,'a');
});
test('rapid conversation switches keep one background read and the latest queued selection',async()=>{
  const {createConversationPrefetch}=await import(modulePath);const first=deferred(),calls=[];
  const queue=createConversationPrefetch({prefetch:async s=>{calls.push(s.sessionId);if(calls.length===1)await first.promise;}},0);
  queue.select({sessionId:'a'},'a');await new Promise(r=>setTimeout(r,10));
  queue.select({sessionId:'b'},'b');queue.select({sessionId:'c'},'c');assert.deepEqual(calls,['a']);
  first.resolve();await new Promise(r=>setTimeout(r,10));assert.deepEqual(calls,['a','c']);
  queue.select({sessionId:'d'},'d');queue.dispose();await new Promise(r=>setTimeout(r,10));assert.deepEqual(calls,['a','c']);
});

test('opening a workbench survives a locale switch without following a new project', async () => {
  const {createWorkbenchLoader} = await import('../src/data/loader.mjs');
  const row = {id:'session-a',cwd:'/first'};
  let locale = 'zh', active = row.id;
  const load = createWorkbenchLoader({
    locale:{getLocale:()=>({active:locale})},
    sessions:{list:{getSnapshot:()=>({byId:{[row.id]:row}})}},
  },()=>active);
  const opening = load();
  locale = 'en';
  active = 'session-b';
  const result = await opening;
  assert.equal(result.sessionId,row.id);
  assert.equal(result.sessionCwd,'/first');

  const changed = load({sessionId:row.id});
  row.cwd = '/second';
  locale = 'zh';
  await assert.rejects(changed,{code:'WORKBENCH_SELECTION_CHANGED'});
  const removed = load({sessionId:row.id});
  row.archived = true;
  locale = 'en';
  await assert.rejects(removed,{code:'WORKBENCH_SELECTION_CHANGED'});
});

test('background spec polls share misses without hiding saves, manual reads or access errors', async () => {
  const {createSpecReader} = await import(modulePath);
  let calls=0, now=0;
  const missing={ok:false,code:'not-found'};
  let result=missing;
  const read=createSpecReader(async()=>{calls++;return result;},{now:()=>now,ttl:100});
  const poll=cwd=>read(cwd,{background:true});
  await Promise.all(Array.from({length:50},()=>poll('/a')));
  await poll('/a');
  assert.equal(calls,1);
  await poll('/b');
  now=101;
  await poll('/a');
  assert.equal(calls,3);
  result={ok:true,spec:{version:1}};
  assert.equal((await read('/a')).ok,true);
  read.invalidate('/b');
  assert.equal((await poll('/b')).ok,true);
  result={ok:false,code:'permission-denied'};
  await poll('/b');
  result=missing;
  assert.equal((await poll('/b')).code,'not-found');
  const slow=deferred();
  let first=true;
  const raced=createSpecReader(()=>first?slow.promise:{ok:true});
  const pending=raced('/c',{background:true});
  await Promise.resolve();
  raced.invalidate('/c');
  first=false;
  slow.resolve(missing);
  await pending;
  assert.equal((await raced('/c',{background:true})).ok,true);
});
