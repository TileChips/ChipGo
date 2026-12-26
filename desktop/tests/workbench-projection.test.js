const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createWorkbenchProjection} = require('../../plugins/dsh/agent/src/workbench-projection.cjs');
const fixture = path.join(__dirname, 'fixtures/workbench-scan-worker.cjs');

test('worker projection uses current evidence without caching or writing it', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-projection-'));
  const reader = createWorkbenchProjection();
  t.after(() => {reader.close();fs.rmSync(workspace, {recursive:true,force:true});});
  const first = await reader.read(workspace);
  assert.deepEqual(first.sessions, []);
  const file = path.join(workspace, 'desktop/eda/.runtime/dsh/session-worker-test/session.json');
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, JSON.stringify({sessionId:'session-worker-test',cwd:workspace}));
  const second = await reader.read(workspace);
  const direct = (await import('../../plugins/dsh/agent/src/read-model.mjs')).buildClientState({workspace});
  assert.equal(second.sessions.length, 1);
  assert.deepEqual(second.sessions, direct.sessions);
  assert.deepEqual(second.runs, direct.runs);
  assert.equal(fs.existsSync(path.join(workspace,'desktop/eda/.runtime/dsh-client-state.json')), false);
});

test('concurrent scans share work while the main event loop remains responsive', async t => {
  const reader = createWorkbenchProjection({workerFile:fixture});
  t.after(() => reader.close());
  const order = [], first = reader.read('synthetic-workspace');
  assert.equal(first, reader.read('synthetic-workspace'));
  const tick = new Promise(resolve => setTimeout(() => {order.push('main tick');resolve();}, 20));
  await first; order.push('scan finished'); await tick;
  assert.deepEqual(order, ['main tick','scan finished']);
  assert.notEqual(reader.read('synthetic-workspace'), first, 'a completed result must not be cached');
  await reader.read('synthetic-workspace');
});

test('worker failures reject pending reads and the next read starts cleanly', async t => {
  const reader = createWorkbenchProjection({workerFile:fixture});
  t.after(() => reader.close());
  await assert.rejects(reader.read('crash'), /SYNTHETIC worker failure/);
  assert.equal((await reader.read('recovered')).synthetic, true);
});

test('a stalled scan is bounded and closing a reader rejects later reads', async t => {
  const reader = createWorkbenchProjection({workerFile:fixture,timeoutMs:100});
  t.after(() => reader.close());
  await assert.rejects(reader.read('hang'), /timed out/);
  reader.close();
  await assert.rejects(reader.read('closed'), /closed/);
});
