const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('execution projection keeps evidence timing, reviewed decisions and live action identities', async t => {
  const {projectExecutionTimeline} = await import('../src/execution-timeline.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-execution-'));
  t.after(() => {
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, {recursive:true, force:true});
  });
  const sessionDir = path.join(root, 'session'), runDir = path.join(sessionDir, 'runs/run-timeline');
  const engineDir = path.join(root, 'engine'), runId = 'run-timeline';
  const base = Date.parse('2026-01-02T12:00:00Z');
  const write = (root, rel, record) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.writeFileSync(target, JSON.stringify(record));
  };
  const op = 'op-' + 'a'.repeat(64);
  write(sessionDir, 'operations/'+op+'/operation.json', {id:op,callId:'call-2',links:[
    {runId,requestId:'req-review'},{runId:'run-other',requestId:'req-route'},
  ]});
  for (const [index, id, action, args] of [['01','req-placed','advance',{}],['02','req-review','review',{phase:'placement'}],
    ['03','req-route','advance',{}],['04','req-pending','stage',{name:'extracted_sta'}]]) {
    write(runDir, 'requests/'+index+'-'+id+'.json', {id,action,arguments:args,at:base + Number(index) * 10000});
  }
  write(runDir,'responses/req-placed.json',{id:'req-placed',ok:true,at:base+18000,
    result:{state:{attempt:1},executed:{action:'stage',arguments:{name:'placement'}},result:{returncode:0}}});
  write(runDir,'responses/req-review.json',{id:'req-review',ok:true,at:base+22000,
    result:{phase:'placement',attempt:1,decision:{action:'restart',reason:'Congestion 12%'},evidence:[{path:'attempt-01/../private.json'}]}});
  write(engineDir,'attempt-01/placement-execution.json',{stage:'placement',status:'completed',returncode:0,
    started_at_ms:base+11000,seconds:5,metrics:[{key:'setup_ns',unit:'ns',value:-0.2},{key:'setup_ns',unit:'ns',value:0.4}]});
  write(engineDir,'attempt-02/route-execution.json',{stage:'route',status:'running',started_at_ms:base+31000});
  write(engineDir,'attempt-01/synthesis-execution.json',{stage:'synthesis',status:'failed',started_at_ms:base+1000,seconds:4});
  const state = {status:'running', actionId:'req-route', actionStarted:base+30000, engineState:{attempt:2}};
  const result = projectExecutionTimeline({sessionDir,runDir,engineDir,runId,state,live:true,currentStage:'route',stageStartedAt:base+31000,now:base+60000});
  assert.deepEqual(result.events.map(row=>[row.stage,row.attempt,row.status]), [
    ['synthesis',1,'failed'],['placement',1,'succeeded'],['placement',1,'succeeded'],['route',2,'running'],['extracted_sta',null,'unknown'],
  ]);
  assert.deepEqual(result.latestDecision, {action:'restart',reason:'Congestion 12%',stage:null,phase:'placement'});
  assert.equal(result.events[1].startedAt,base+11000);
  assert.equal(result.events[1].endedAt,base+16000);
  assert.deepEqual(result.events[1].metrics,{wns:-0.2,drc:null});
  assert.equal(result.events[2].callId,'call-2');
  assert.equal(result.events[2].operationId,op);
  assert.equal(result.events[2].evidencePath,null);
  assert.equal(result.events[3].callId,null);
  assert.equal(result.events[3].endedAt,null);
  assert.equal(result.events[4].endedAt,null);
});

test('copying a completed run cannot stretch its attempts or replay reused stage times', async t => {
  const {projectExecutionTimeline} = await import('../src/execution-timeline.mjs');
  const {organizeExecution} = await import('../../workbench/src/execution-swimlane-model.mjs');
  const {clockDuration} = await import('../../workbench/src/execution-format.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-copy-time-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const base = Date.parse('2026-12-07T07:18:06.454Z');
  const state = {status:'completed',startedAt:new Date(base).toISOString(),completedAt:new Date(base+4086271).toISOString()};
  const options = {runDir:root,engineDir:root,runId:'run-tested',state,live:false};
  function write(rel, data, at = base){
    const file = path.join(root,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file, JSON.stringify(data));
    fs.utimesSync(file, new Date(at), new Date(at));
    return file;
  }
  const files = [];
  for(const [n,offset,seconds] of [[1,0,1725],[2,1732,1291],[3,3035,1041]]){
    const id='req-test-'+n, start=base+offset*1000;
    write('requests/'+n+'-'+id+'.json',{id,at:start,action:n===1?'begin':'restart'});
    write('responses/'+id+'.json',{id,ok:true,at:start+5000,result:{attempt:n}});
    const folder='attempt-0'+n+'/';
    files.push(write(folder+'synthesis-execution.json',{started_at_ms:base+5000,seconds:10,returncode:0}));
    files.push(write(folder+'route-execution.json',{started_at_ms:start+20000,seconds:seconds-20,returncode:0}));
    if(n>1)files.push(write(folder+'checkpoint-reuse.json',{source_attempt:1,stage:'synthesis'},start+3000));
  }
  const original=projectExecutionTimeline(options);
  const copyTime=new Date(base+5*86400000);
  for(const file of files)fs.utimesSync(file,copyTime,copyTime);
  const copied=projectExecutionTimeline(options);
  const {attempts}=organizeExecution(copied.events,[],copied.sampledAt);
  assert.deepEqual(attempts.map(c=>clockDuration(c.duration/1000)),['28:45','21:31','17:21']);
  assert.deepEqual(copied.events,original.events);
  assert.deepEqual(copied.events.filter(e=>e.kind==='reuse').map(e=>[e.attempt,e.startedAt,e.endedAt]),[
    [2,base+1732000,base+1732000],[3,base+3035000,base+3035000],
  ]);
  assert.equal(copied.events.filter(e=>e.stage==='synthesis' && e.kind==='stage').length,1);
});

test('a genuinely long attempt retains its entire measured interval', async t => {
  const {projectExecutionTimeline} = await import('../src/execution-timeline.mjs');
  const {organizeExecution} = await import('../../workbench/src/execution-swimlane-model.mjs');
  const {clockDuration} = await import('../../workbench/src/execution-format.mjs');
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-long-run-'));
  t.after(() => fs.rmSync(engineDir, {recursive:true, force:true}));
  const folder = path.join(engineDir,'attempt-01');
  fs.mkdirSync(folder);
  const startedAt = Date.parse('2026-12-07T07:18:06Z');
  const seconds = 117*3600 + 22*60 + 42;
  fs.writeFileSync(path.join(folder,'route-execution.json'),JSON.stringify({started_at_ms:startedAt,seconds,returncode:0}));
  const state = {status:'completed',startedAt,completedAt:startedAt+seconds*1000};
  const result = projectExecutionTimeline({engineDir,runId:'real-long-run',state,live:false});
  const {attempts} = organizeExecution(result.events,[],result.sampledAt);
  assert.equal(clockDuration(attempts[0].duration/1000),'117:22:42');
  assert.deepEqual(result.untimedEvents,[]);
});

test('legacy CTS and checkpoint reuse are anchored to their own attempt evidence', async t => {
  const {projectExecutionTimeline} = await import('../src/execution-timeline.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-execution-legacy-'));
  t.after(() => {
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, {recursive:true, force:true});
  });
  const base = Date.parse('2026-01-02T12:00:00Z');
  const write = (rel, record, at) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, JSON.stringify(record));
    const stamp = new Date(at);
    fs.utimesSync(file, stamp, stamp);
  };
  const source = 'implementation/logs/nangate45/design/base/4_1_cts.json';
  const synthesis = {started_at_ms:base+1000, seconds:10, returncode:0};
  write('attempt-01/synthesis-execution.json', synthesis, base+11000);
  write('attempt-01/route-execution.json', {started_at_ms:base+20000,seconds:40,returncode:0}, base+60000);
  write('attempt-01/stages/04-clock-tree/execution.json', {stage:'cts',status:'completed',time_scope:'tool_substeps',
    tool_commands:[{stage:'4_1_cts',seconds:5}]}, base+60000);
  write('attempt-01/stages/04-clock-tree/manifest.json', {files:{'outputs/logs/4_1_cts.json':{source}}}, base+60000);
  write('attempt-01/'+source, {}, base+26000);
  write('attempt-02/synthesis-execution.json', synthesis, base+11000);
  write('attempt-02/checkpoint-reuse.json', {source_attempt:1,stage:'cts',reused_at_ms:base+90000,files:{'synthesis-execution.json':'hash'}}, base+86400000);
  const {events} = projectExecutionTimeline({engineDir:root, runId:'run-history'});
  assert.deepEqual(events.map(({attempt,stage,status})=>[attempt,stage,status]), [
    [1,'synthesis','succeeded'],[1,'route','succeeded'],[1,'cts','succeeded'],[2,'cts','reused'],[2,'synthesis','reused'],
  ]);
  assert.equal(events[2].startedAt,base+21000);
  assert.equal(events[2].endedAt,base+26000);
  assert.equal(events[3].startedAt,base+90000);
  assert.equal(events[3].endedAt,base+90000);
  assert.equal(events[4].sourceAttempt,1);

  // A legacy copy with no event in the new attempt keeps the evidence,
  // but neither the original synthesis start nor the copy date can time it.
  write('attempt-02/checkpoint-reuse.json',{source_attempt:1,stage:'cts',files:{'synthesis-execution.json':'hash'}},base+86400000);
  write('attempt-03/route-execution.json',{seconds:5,returncode:0},base+86400000);
  write('attempt-03/placement-execution.json',{started_at_ms:base+95000,seconds:30,returncode:0},base+86400000);
  const imported=projectExecutionTimeline({engineDir:root,runId:'run-history',state:{startedAt:base,completedAt:base+100000}});
  assert.deepEqual(imported.events,events.slice(0,3));
  assert.deepEqual(imported.untimedEvents.map(e=>e.id).sort(),[
    'attempt-02/checkpoint-reuse.json#cts','attempt-02/checkpoint-reuse.json#synthesis',
    'attempt-03/placement-execution.json','attempt-03/route-execution.json',
  ]);
  assert.ok(imported.untimedEvents.every(e=>e.startedAt===null && e.endedAt===null && e.evidencePath));
});
