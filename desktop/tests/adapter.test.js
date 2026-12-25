const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
test('compaction has a bounded summary output and does not spend it on reasoning',async()=>{
 const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-compact-')),real=global.fetch;let body;
 try{global.fetch=async(_url,opts)=>{body=JSON.parse(opts.body);return Response.json({choices:[{message:{content:'Durable facts and evidence'},finish_reason:'stop'}]});};const a=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions',thinking:true},key:'test',traceDir:dir,notify:()=>{}});await Array.fromAsync(a.stream({model:'test',messages:[],maxTokens:4096,purpose:'compaction'}));assert.deepEqual(body.thinking,{type:'disabled'});assert.equal(body.max_tokens,4096);await Array.fromAsync(a.stream({model:'test',messages:[],maxTokens:16384}));assert.equal(body.thinking.type,'enabled');}finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});
test('parallel tool calls remain distinct and legacy request caps cannot stop further requests',async()=>{
  const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-json-')),real=global.fetch;
  try{global.fetch=async()=>Response.json({model:'test',choices:[{message:{tool_calls:[{id:'a',function:{name:'eda_state',arguments:'{}'}},{id:'b',function:{name:'eda_inspect',arguments:'{}'}}]},finish_reason:'tool_calls'}]});
    const a=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{},maxCalls:1}),chunks=[];
    for await(const c of a.stream({model:'test',messages:[]}))chunks.push(c);
    assert.deepEqual(chunks.filter(c=>c.type==='block-end').map(c=>c.block.name),['eda_state','eda_inspect']);
    for(let i=1;i<85;i++)for await(const c of a.stream({model:'test',messages:[]}))void c;assert.equal(a.calls,85);assert.ok(fs.existsSync(path.join(dir,'85-response.json')));
  }finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});
test('Harness wire projection preserves native tool IDs and returned reasoning',async()=>{const {wireMessages}=await import('../harness/adapter.mjs');const messages=wireMessages({messages:[{role:'assistant',content:[{type:'reasoning',text:'actual provider text'},{type:'tool-call',id:'c1',name:'eda_state',arguments:'{}'}]},{role:'tool',toolCallId:'c1',content:[{type:'text',text:'{"stage":2}'}],source:{callId:'c1'}}]});assert.equal(messages[0].reasoning_content,'actual provider text');assert.equal(messages[0].tool_calls[0].id,messages[1].tool_call_id);});
test('split UTF-8 SSE and argument deltas produce lossless Harness chunks; secrets stay out of traces',async()=>{const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-sse-')),real=global.fetch;try{const payloads=[{choices:[{delta:{reasoning_content:'分析电路'}}]},{choices:[{delta:{tool_calls:[{index:0,id:'c1',function:{name:'eda_state',arguments:'{'}}]}}]},{choices:[{delta:{tool_calls:[{index:0,function:{arguments:'}'}}]},finish_reason:'tool_calls'}]},{choices:[],usage:{prompt_tokens:80,completion_tokens:20,total_tokens:100,prompt_cache_hit_tokens:40}}];const bytes=new TextEncoder().encode(payloads.map(p=>'data: '+JSON.stringify(p)+'\n\n').join('')+'data: [DONE]\n\n');global.fetch=async()=>new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=7)c.enqueue(bytes.slice(i,i+7));c.close();}}),{headers:{'content-type':'text/event-stream'}});const a=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions',thinking:true},key:'private-test-secret',traceDir:dir,notify:()=>{}}),chunks=[];for await(const c of a.stream({model:'test',messages:[{role:'user',content:[{type:'text',text:'test'}]}]})){assert.deepEqual(JSON.parse(JSON.stringify(c)),c);chunks.push(c);}assert.equal(chunks.find(c=>c.type==='reasoning-delta').text,'分析电路');assert.deepEqual(chunks.filter(c=>c.type==='block-end').at(-1).block,{type:'tool-call',id:'c1',name:'eda_state',arguments:'{}'});assert.equal(chunks.find(c=>c.type==='usage').usage.inputTokens,40);assert.equal(chunks.at(-1).reason.kind,'tool-calls');for(const f of fs.readdirSync(dir))assert.ok(!fs.readFileSync(path.join(dir,f),'utf8').includes('private-test-secret'));}finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}});

test('interrupted provider stream is retryable and preserves actual partial evidence',async()=>{const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-interrupted-')),real=global.fetch;try{global.fetch=async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));},pull(c){c.error(new TypeError('terminated'));}}),{headers:{'content-type':'text/event-stream'}});const adapter=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'private-secret',traceDir:dir,notify:()=>{}});await assert.rejects(async()=>{await Array.fromAsync(adapter.stream({model:'test',messages:[]}));},e=>e.code==='NETWORK');const partial=JSON.parse(fs.readFileSync(path.join(dir,'01-partial.json')));assert.equal(partial.incomplete,true);assert.equal(partial.content,'partial');}finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}});

test('malformed streaming payload is a non-retryable protocol error with partial evidence preserved',async()=>{
  const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-protocol-')),real=global.fetch;
  try{global.fetch=async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"kept"}}]}\n\n'));c.enqueue(new TextEncoder().encode('data: {broken-json}\n\n'));c.close();}}),{headers:{'content-type':'text/event-stream'}});
    const adapter=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{}});
    let caught;try{for await(const _ of adapter.stream({model:'test',messages:[]}))void _;}catch(e){caught=e;}
    assert.ok(caught,'expected the malformed event to reject');assert.equal(caught.code,'PROTOCOL');assert.notEqual(caught.code,'NETWORK');
    const partial=JSON.parse(fs.readFileSync(path.join(dir,'01-partial.json')));assert.equal(partial.incomplete,true);assert.equal(partial.content,'kept');
  }finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});

test('unknown finish reason is a non-retryable incomplete-stream error',async()=>{
  const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-incomplete-')),real=global.fetch;
  try{const frames=['data: '+JSON.stringify({choices:[{delta:{content:'partial'},finish_reason:'content_filter'}]})+'\n\n','data: [DONE]\n\n'];
    global.fetch=async()=>new Response(new ReadableStream({start(c){for(const f of frames)c.enqueue(new TextEncoder().encode(f));c.close();}}),{headers:{'content-type':'text/event-stream'}});
    const adapter=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{}});
    let caught;try{for await(const _ of adapter.stream({model:'test',messages:[]}))void _;}catch(e){caught=e;}
    assert.ok(caught,'expected the incomplete finish to reject');assert.equal(caught.code,'INCOMPLETE');assert.notEqual(caught.code,'NETWORK');
  }finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});

test('genuine fetch failure remains the retryable network class',async()=>{
  const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-network-')),real=global.fetch;
  try{global.fetch=async()=>{throw new TypeError('fetch failed');};
    const adapter=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{}});
    let caught;try{for await(const _ of adapter.stream({model:'test',messages:[]}))void _;}catch(e){caught=e;}
    assert.ok(caught,'expected the fetch failure to reject');assert.equal(caught.code,'NETWORK');
  }finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});

test('request deadline is configurable, bounded and defaults long enough for 16k tokens',async()=>{
  const {StudioAdapter,resolveRequestTimeout}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-deadline-config-')),old=process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS;
  try{delete process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS;
    assert.equal(resolveRequestTimeout(undefined),600000);assert.equal(resolveRequestTimeout('not-a-number'),600000);assert.equal(resolveRequestTimeout(10),600000);
    assert.equal(resolveRequestTimeout(900000),900000);assert.equal(resolveRequestTimeout(99999999),3600000);
    const explicit=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{},requestTimeoutMs:123456});assert.equal(explicit.requestTimeoutMs,123456);
    const configured=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions',requestTimeoutMs:777000},key:'synthetic',traceDir:dir,notify:()=>{}});assert.equal(configured.requestTimeoutMs,777000);
    process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS='700000';
    const fromEnv=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{}});assert.equal(fromEnv.requestTimeoutMs,700000);
  }finally{if(old===undefined)delete process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS;else process.env.EDA_ADAPTER_REQUEST_TIMEOUT_MS=old;fs.rmSync(dir,{recursive:true,force:true});}
});

test('per-request deadline reports TIMEOUT distinctly from NETWORK',async()=>{
  const {StudioAdapter}=await import('../harness/adapter.mjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-deadline-fire-')),real=global.fetch;
  try{global.fetch=async(_url,{signal})=>new Promise((_resolve,reject)=>{
      // Simulate an open request while Node's unreferenced AbortSignal timer runs.
      const watchdog=setTimeout(()=>reject(new Error('Mock fetch did not abort')),5000);
      const abort=()=>{clearTimeout(watchdog);reject(signal.reason);};
      if(signal.aborted)abort();
      else signal.addEventListener('abort',abort,{once:true});
    });
    const adapter=new StudioAdapter({config:{endpoint:'https://test.example/chat/completions'},key:'synthetic',traceDir:dir,notify:()=>{},requestTimeoutMs:1000});
    let caught;const started=Date.now();try{for await(const _ of adapter.stream({model:'test',messages:[]}))void _;}catch(e){caught=e;}
    assert.ok(caught,'expected the deadline to reject');assert.equal(caught.code,'TIMEOUT');assert.notEqual(caught.code,'NETWORK');assert.ok(Date.now()-started>=900);
  }finally{global.fetch=real;fs.rmSync(dir,{recursive:true,force:true});}
});
