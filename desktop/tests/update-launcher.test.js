const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {launchWindowsInstaller} = require('../dsh-shell/update-launcher.cjs');
const {readConversationDrafts, restoreConversationDrafts} = require('../dsh-shell/conversation-drafts.cjs');

test('an update carries DSH drafts to a new origin and retains saved fields there', () => {
  function origin(entries = []) {
    const rows = new Map(entries);
    return {
      get length() { return rows.size; },
      key: index => [...rows.keys()][index],
      getItem: key => rows.get(key) ?? null,
      setItem: (key, value) => rows.set(key, value),
    };
  }
  const first = 'dsh.conversation.session-1';
  const second = 'dsh.conversation.session-2';
  const draft = {text:'Run timing', references:[{type:'file', path:'top.v'}]};
  const before = origin([
    [first, JSON.stringify({draft, view:'old'})],
    [second, JSON.stringify({draft:'Review the log'})],
    ['dsh.conversation.bad-json', '{'],
    ['dsh.conversation.no-draft', JSON.stringify({view:'compact'})],
    ['dsh.provider.config', JSON.stringify({draft:'unrelated'})],
  ]);
  const after = origin([[first, JSON.stringify({view:'current'})]]);
  const drafts = readConversationDrafts(before);
  assert.deepEqual(drafts, [[first, draft], [second, 'Review the log']]);
  restoreConversationDrafts(after, drafts);
  assert.deepEqual(JSON.parse(after.getItem(first)), {view:'current', draft});
  assert.deepEqual(JSON.parse(after.getItem(second)), {draft:'Review the log'});
  assert.equal(after.length, 2);
});

test('Windows installer launch resolves only after the child emits spawn', async () => {
  const child = new EventEmitter();
  let unrefCount = 0;
  child.unref = () => { unrefCount += 1; };
  const started = launchWindowsInstaller('C:\\Temp\\ChipGO-1.4.0.exe', {
    spawnImpl: (_file, args) => {
      assert.deepEqual(args, ['/S', '--force-run']);
      return child;
    },
  });
  let settled = false;
  started.then(() => { settled = true; });
  await new Promise(done => setImmediate(done));
  assert.equal(settled, false);
  child.emit('spawn');
  assert.equal(await started, child);
  assert.equal(unrefCount, 1);
});

test('Windows installer launch returns the spawn error to the caller', async () => {
  const child = new EventEmitter();
  const pending = launchWindowsInstaller('C:\\Temp\\missing.exe', {
    spawnImpl: () => child,
  });
  const error = new Error('spawn ENOENT');
  child.emit('error', error);
  await assert.rejects(pending, error);
});

test('synchronous spawn failures are rejected', async () => {
  const error = new Error('permission denied');
  await assert.rejects(
    launchWindowsInstaller('C:\\Temp\\blocked.exe', {spawnImpl: () => { throw error; }}),
    error,
  );
});
