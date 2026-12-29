const {test} = require('node:test');
const assert = require('node:assert/strict');

test('analysis titles name the operation without repeating the lane as a destination', async () => {
  const {executionEventTitle} = await import('../src/execution-format.mjs');
  assert.equal(executionEventTitle({kind:'probe',action:'route_probe',stage:'route'}),'运行布线探针');
  assert.equal(executionEventTitle({kind:'operation',action:'power',stage:'signoff'}),'分析功耗');
  assert.equal(executionEventTitle({kind:'decision',decision:{action:'continue',stage:'route'}}),'继续至布线');
});

test('shared elapsed scale preserves the ratio of measured attempt durations',async()=>{
  const {executionWidths}=await import('../src/execution-swimlane-model.mjs');
  const durations=[39,22,10];
  const widths=executionWidths(durations,900);
  assert.ok(widths.reduce((sum,width)=>sum+width.column,0)<=900);
  assert.ok(Math.abs(widths[0].track/widths[1].track-39/22)<1e-7);
  assert.ok(widths[2].column>=widths[2].track);
  for (const zoom of [.5, 2, 8]) {
    const scaled=executionWidths(durations,900,zoom);
    scaled.forEach(({track,column},i)=>{
      assert.equal(track,widths[i].track*zoom);
      assert.ok(column>=138 && column>=track+32);
    });
    if (zoom>1) assert.ok(scaled.reduce((sum,item)=>sum+item.column,0)>900);
  }
});

test('nearby execution symbols stagger vertically without moving timestamps or changing evidence', async () => {
  const {positionExecutionMarks} = await import('../src/execution-swimlane-model.mjs');
  const entries = [
    {event:{kind:'stage'}, start:1000, end:1400},
    {event:{kind:'probe'}, start:1410, end:1410},
    {event:{kind:'decision'}, start:1430, end:1430},
    {event:{kind:'reuse'}, start:1800, end:1800},
  ];
  const original = structuredClone(entries);
  const column = {start:1000,duration:1000,track:100};
  const small = positionExecutionMarks(column,entries);
  assert.equal(small.levels,3);
  assert.deepEqual(small.items.map(item=>item.level),[0,1,2,0]);
  assert.deepEqual(small.items.map(item=>item.left),[0,41,43,80]);
  assert.equal(small.items[0].width,40);
  const large = positionExecutionMarks({...column,track:1000},entries);
  assert.equal(large.levels,1);
  assert.deepEqual(large.items.map(item=>item.left),[0,410,430,800]);
  assert.deepEqual(entries,original);
  const point = positionExecutionMarks({...column,duration:0,track:1},[entries[1]]);
  assert.equal(point.items[0].left,0);
  assert.equal(point.levels,1);
  const edges = positionExecutionMarks(column,[
    {event:{kind:'operation'}, start:1000, end:1010},
    {event:{kind:'repair'}, start:1990, end:2000},
  ]);
  assert.deepEqual(edges.items.map(item=>item.left+item.width/2),[0.5,99.5]);
});

test('transcript cards keep detached status out of success and display measured zeros', async () => {
  const {toolExecutionModel} = await import('../src/execution-format.mjs');
  const result = {callTime:1000,time:2000,call:{argsRaw:'{"name":"route"}'},
    content:[{type:'text',text:'{"running":true,"operationId":"abc"}'}],isError:false};
  assert.equal(toolExecutionModel('eda_stage','result',result).status,'running');
  assert.equal(toolExecutionModel('eda_stage','result',result).end,null);
  const receipt = {status:'failed', stage:'route', attempt:2, startedAt:1300, endedAt:8000, metrics:{wns:-1.2,drc:0}};
  const model = toolExecutionModel('eda_stage','result',result,receipt);
  assert.equal(model.status,'failed');
  assert.equal(model.end,8000);
  assert.deepEqual(model.metrics,['WNS -1.200 ns','DRC 0']);
  assert.match(model.output,/operationId/);
  const typed = {...result,content:[{type:'text',text:'{"metrics":[{"key":"drc","unit":"count","value":0}]}'}]};
  assert.deepEqual(toolExecutionModel('eda_stage','result',typed).metrics,['DRC 0']);
  const accepted = {...result,content:[{type:'text',text:'{"result_status":"PASS_WITH_LIMITATIONS"}'}]};
  assert.equal(toolExecutionModel('eda_verify','result',accepted).verdict,'独立验收通过（有限制）');
  assert.equal(toolExecutionModel('eda_review','result',accepted).verdict,'');
});

test('phase bands use record coordinates in ordering and compressed modes and time in actual mode', async () => {
  const {stageBands} = await import('../src/execution-format.mjs');
  const event = {id:'s',kind:'stage',stage:'placement',startedAt:13000,endedAt:16000};
  const spans = [{start:0,end:1,realStart:1000,realEnd:2000},{start:1,end:2,realStart:12000,realEnd:14000},
    {start:2,end:3,realStart:15000,realEnd:16000},{start:3,end:4,realStart:30000,realEnd:31000}];
  for (const mode of ['sequence','duration','time']) {
    assert.deepEqual(stageBands([event],spans,{start:0,end:4},mode,40000), [{...event,from:1,to:3}]);
  }
  assert.deepEqual(stageBands([event],[],{start:14000,end:19000},'actual',40000), [{...event,from:14000,to:16000}]);
  assert.deepEqual(stageBands([{...event,endedAt:null}],spans,{start:0,end:4},'sequence',40000), []);
});

test('swimlane coverage follows independent attempt durations and accounts for intervals without evidence', async () => {
  const {organizeExecution, inspectExecution} = await import('../src/execution-swimlane-model.mjs');
  const event = (id, attempt, stage, startedAt, endedAt, kind = 'stage', status = 'succeeded') =>
    ({id,attempt,stage,startedAt,endedAt,kind,status});
  const events = [
    event('init',1,null,1000,4000,'operation'),
    event('route',1,'route',7000,15000),
    event('cts',1,'cts',8000,10000),
    event('review',1,'route',16000,20000,'decision'),
    event('reuse',2,'cts',25000,25000,'reuse','reused'),
    event('next-route',2,'route',26000,null,'stage','running'),
  ];
  const {attempts:[first, second]} = organizeExecution(events,['cts','route','verify'],30000);
  assert.equal(first.duration,19000);
  assert.equal(second.duration,5000);
  assert.deepEqual(first.coverage.map(({start,end,entry})=>[start,end,entry?.event.id ?? 'gap']), [
    [1000,4000,'init'],[4000,7000,'gap'],[7000,8000,'route'],[8000,10000,'cts'],
    [10000,15000,'route'],[15000,16000,'gap'],[16000,20000,'review'],
  ]);
  assert.equal(inspectExecution(first,8500,'route').entry.event.id,'route');
  assert.equal(inspectExecution(first,8500).entry.event.id,'cts');
  assert.equal(inspectExecution(first,19000,'verify').entry.event.id,'review');
  assert.equal(inspectExecution(second,28000).entry.event.id,'next-route');
  const gap = inspectExecution(first,5000,'verify');
  assert.equal(gap.before.id,'init');
  assert.equal(gap.after.id,'route');
  assert.equal(gap.gap.end,7000);
});
