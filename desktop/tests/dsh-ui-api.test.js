const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('native window transitions wait for Linux to acknowledge both maximize and restore', async () => {
  const {setWindowState} = require('../src/window-state.cjs');
  const calls = [];
  let maximized = false;
  const window = {
    isDestroyed: () => false, isMinimized: () => false, isFullScreen: () => false,
    isMaximized: () => maximized,
    maximize() { calls.push('maximize'); setImmediate(() => { maximized = true; }); },
    unmaximize() { calls.push('unmaximize'); setImmediate(() => { maximized = false; }); },
  };
  await setWindowState(window, 'maximized', 'linux');
  assert.equal(maximized, true);
  await setWindowState(window, 'normal', 'linux');
  assert.equal(maximized, false);
  await setWindowState(window, 'normal', 'linux');
  assert.deepEqual(calls, ['maximize', 'unmaximize']);
});

test('an interrupted native window transition reports a closed window', async () => {
  const {setWindowState} = require('../src/window-state.cjs');
  let closed = false;
  const window = {isDestroyed: () => closed, isMinimized: () => false, minimize() { closed = true; }};
  await assert.rejects(setWindowState(window, 'minimized', 'linux'), /Window closed/);
});

test('conversation presentation accepts bounded view/scroll actions only',()=>{
  const {validate,presentationMethods}=require('../../plugins/dsh/shared/desktop-contract.cjs');
  assert.ok(presentationMethods.includes('conversation-action'));
  validate('conversation-action',{action:'view',view:'trajectory'});
  validate('conversation-action',{action:'scroll',position:'middle'});
  for(const args of [{action:'view'},{action:'scroll'},{action:'send',text:'run'},{action:'view',view:'unknown'},{action:'scroll',position:'bottom',script:'x'}]){
    assert.throws(()=>validate('conversation-action',args));
  }
});

test('native result persistence retries transient Windows locks without repeating the action', async t => {
  const {createNativeApi} = require('../src/native-api.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-native-lock-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const original = fs.renameSync;
  let locks = 0, calls = 0;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target.startsWith(directory) && JSON.parse(fs.readFileSync(source)).status === 'succeeded' && locks++ < 2) {
      throw Object.assign(Error('temporary reader lock'), {code:'EPERM'});
    }
    return original(source, target);
  });
  const native = createNativeApi({directory, handlers:new Map([['eda-desktop:settings', () => {calls++; return {ok:true};}]])});
  const id = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  await native({id, method:'settings'});
  await native({id, method:'settings'});
  assert.equal(calls, 1);
  assert.equal(locks, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, id+'.json'))).status, 'succeeded');
  assert.deepEqual(fs.readdirSync(directory), [id+'.json']);
});

test('native jobs yield through prolonged Windows locks and publish the original result once', async t => {
  const {createNativeApi} = require('../src/native-api.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-native-poll-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const file = path.join(directory, id + '.json');
  const original = fs.renameSync;
  let attempts = 0, calls = 0, polled;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file && JSON.parse(fs.readFileSync(source)).status === 'succeeded') {
      if (!attempts) setImmediate(() => { polled = JSON.parse(fs.readFileSync(file)).status; });
      if (++attempts <= 12) throw Object.assign(Error('file locked'), {code:'EPERM'});
    }
    return original(source, target);
  });
  const native = createNativeApi({directory, handlers:new Map([
    ['eda-desktop:settings', () => ({ok:true, sequence:++calls})],
  ])});
  fs.writeFileSync(file, JSON.stringify({id, status:'queued'}));
  await native({id, method:'settings'});
  await native({id, method:'settings'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(polled, 'running');
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {id, status:'succeeded', result:{ok:true, sequence:1}});
  assert.deepEqual(fs.readdirSync(directory), [id+'.json']);
});

test('a locked queued job cannot run during restart recovery', async t => {
  const {createNativeApi} = require('../src/native-api.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-native-restart-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const id = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const file = path.join(directory, id + '.json');
  fs.writeFileSync(file, JSON.stringify({id, status:'queued'}));
  const original = fs.renameSync;
  let locked = true, calls = 0;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file && locked) {
      locked = false;
      throw Object.assign(Error('file locked'), {code:'EBUSY'});
    }
    return original(source, target);
  });
  const native = createNativeApi({directory, handlers:new Map([
    ['eda-desktop:settings', () => { calls++; }],
  ])});
  await native({id, method:'settings'});
  await require('node:timers/promises').setTimeout(75);
  assert.equal(calls, 0);
  assert.equal(JSON.parse(fs.readFileSync(file)).status, 'interrupted');
});

async function fixture(t) {
  const {createUiApi} = await import('../../plugins/dsh/agent/src/ui-api.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-ui-api-'));
  const abort = new AbortController();
  let calls = 0;
  const peer = {signal: abort.signal, dispose: async () => abort.abort()};
  const descriptor = (method, mode) => ({
    namespace: 'fixture',
    method,
    mode,
    parameters: [],
    invocation: {kind: 'direct'},
    result: {mode: 'src-json'},
  });
  const ctx = {
    connection: {
      createPeer: () => peer,
      createSharedFetchHandler: () => ({
        fetch: async (request) => {
          calls++;
          const body = await request.json();
          return Response.json({result: {ok: true, value: body.payload.args}});
        },
      }),
    },
    typert: {
      local: {
        list: () => [
          descriptor('call'),
          descriptor('follow', 'stream'),
          descriptor('input', 'stream'),
        ],
      },
    },
    typertGateway: {
      wireStream: {
        failure: (error) => ({code: 'fixture', message: error.message}),
        open: async function* (endpoint, payload, uplink, _peer, signal) {
          if (endpoint === 'fixture/input') {
            for await (const item of uplink) yield item;
            return;
          }
          if (endpoint === '$events') {
            yield {type: 'ready', clientId: 'fixture'};
            await uplink.return();
          } else for (let n = 0; n < 1010; n++) yield n;
          await new Promise((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', resolve, {once: true});
          });
        },
      },
    },
  };
  const api = createUiApi({ctx, directory});
  t.after(async () => {
    await api.close();
    fs.rmSync(directory, {recursive: true, force: true});
  });
  return {api, calls: () => calls, directory};
}
test('UI commands only invoke published methods and durable keys never repeat mutations', async (t) => {
  const {api, calls, directory} = await fixture(t);
  const body = {endpoint: 'fixture/call', args: {value: 1}};
  assert.deepEqual(await api.call(body, 'same'), {ok: true, value: {value: 1}});
  await api.call(body, 'same');
  assert.equal(calls(), 1);
  await assert.rejects(() => api.call({...body, args: {value: 2}}, 'same'), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
  await assert.rejects(() => api.call({endpoint: 'fixture/private'}, 'private'), {
    code: 'UNKNOWN_UI_METHOD',
  });
  await assert.rejects(() => api.call(body), {code: 'IDEMPOTENCY_KEY_REQUIRED'});
  const receipt = fs.readdirSync(path.join(directory, 'ui-receipts'))[0];
  const file = path.join(directory, 'ui-receipts', receipt),
    record = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({...record, status: 'running'}));
  await assert.rejects(() => api.call(body, 'same'), {code: 'UI_CALL_INTERRUPTED'});
  assert.equal(calls(), 1);
});
test('event answers require explicit human provenance', async (t) => {
  const {api, calls} = await fixture(t);
  await assert.rejects(() => api.call({endpoint: '$events/result', args: {}}, 'answer'), {
    code: 'HUMAN_APPROVAL_REQUIRED',
  });
  assert.equal(calls(), 0);
});
test('stream retention reports gaps and closed stream handles cannot be reused', async (t) => {
  const {api} = await fixture(t);
  const stream = api.open({endpoint: 'fixture/follow'});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.throws(() => api.poll(stream.id, 0), {code: 'STREAM_GAP'});
  assert.equal(api.poll(stream.id, 10).frames.length, 100);
  assert.throws(() => api.poll(stream.id, -1), {code: 'INVALID_CURSOR'});
  api.closeStream(stream.id);
  assert.throws(() => api.poll(stream.id, 10), {code: 'STREAM_GONE'});
});
test('bidirectional streams deliver input, end cleanly and enforce backpressure', async (t) => {
  const {api} = await fixture(t);
  const stream = api.open({endpoint: 'fixture/input'});
  api.input(stream.id, {value: {type: 'write', data: 'hello'}});
  api.input(stream.id, {end: true});
  await new Promise((resolve) => setTimeout(resolve, 10));
  const result = api.poll(stream.id, 0);
  // end closes pending input only after queued input has been consumed.
  assert.equal(result.status, 'ended');
  assert.deepEqual(
    result.frames.map((f) => f.value),
    [{type: 'write', data: 'hello'}],
  );
  assert.throws(() => api.input(stream.id, {value: 'late'}), {code: 'UPLINK_CLOSED'});
  const next = api.open({endpoint: 'fixture/input'});
  assert.throws(() => api.input(next.id, {value: 'x'.repeat(1024 * 1024)}), {code: 'UPLINK_FULL'});
});
test('native bridge admits only named actions and persists failure and restart outcomes', async (t) => {
  const {createNativeApi} = require('../src/native-api.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-native-api-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const old = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  fs.writeFileSync(
    path.join(directory, old + '.json'),
    JSON.stringify({id: old, status: 'running'}),
  );
  let calls = 0;
  const native = createNativeApi({
    directory,
    handlers: new Map([
      [
        'eda-desktop:settings',
        () => {
          calls++;
          return {ok: true};
        },
      ],
      ['eda-desktop:save-settings', () => ({ok: false, error: 'invalid'})],
    ]),
  });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(directory, old + '.json'))).status,
    'interrupted',
  );
  const id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  await native({id, method: 'arbitrary-shell'});
  assert.equal(calls, 0);
  await Promise.all([native({id, method: 'settings'}), native({id, method: 'settings'})]);
  await native({id, method: 'settings'});
  assert.equal(calls, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, id + '.json'))).status, 'succeeded');
  const bad = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  await native({id: bad, method: 'save-settings'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, bad + '.json'))).status, 'failed');
});

test('desktop view actions accept only supported editors, layout targets and sections',()=>{
  const {validate}=require('../../plugins/dsh/shared/desktop-contract.cjs');
  for(const editor of ['runtime','directory','external','storage','panels'])validate('settings-open',{section:'general',editor});
  validate('workbench-action',{action:'select-open',control:'page'});
  validate('capture',{target:'layout'});
  validate('trajectory-action',{target:'page',action:'composer',expanded:false});
  for(const group of ['targets','budget']) validate('workbench-action',{action:'task-section',group,expanded:true});
  for(const [method,args] of [
    ['capture',{target:'other'}],
    ['settings-open',{section:'models',editor:'runtime'}],
    ['settings-open',{section:'general',editor:'unknown'}],
    ['trajectory-action',{target:'page',action:'composer'}],
    ['workbench-action',{action:'task-section',group:'targets'}],
    ['workbench-action',{action:'task-section',group:'other',expanded:false}],
  ]) assert.throws(()=>validate(method,args),method);
});

test('UI receipt rotation removes only expired or excess completed calls',async t=>{
  const {pruneUiReceipts}=await import('../../plugins/dsh/agent/src/ui-api.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ui-rotation-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const now=Date.now(), active=new Map();
  function add(n,age,status='finished'){
    const id=String(n).padStart(64,'0'), file=path.join(dir,id+'.json');
    fs.writeFileSync(file,JSON.stringify({status}));
    fs.utimesSync(file,new Date(now-age),new Date(now-age));
    return file;
  }
  const keep=add(1,10),excess=add(2,100),old=add(3,10000),running=add(4,20000,'running'),busy=add(5,30000);
  active.set('5'.padStart(64,'0'),true);
  const rotate=()=>pruneUiReceipts(dir,active,{now,ttl:5000,capacity:1});
  assert.equal(await rotate(),2);
  assert.equal(await rotate(),0);
  for(const file of [keep,running,busy])assert.ok(fs.existsSync(file));
  for(const file of [old,excess])assert.ok(!fs.existsSync(file));
});
