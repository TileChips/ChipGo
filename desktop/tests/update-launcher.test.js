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

test('a crash during trial preserves the last healthy component set', () => {
  const {transition} = require('../dsh-shell/runtime/activation.cjs');
  const s = {active:'A',pending:'B',phase:'staged'};
  const trial = transition(s,'begin');
  assert.equal(trial.active,'A');
  assert.deepEqual(transition(trial,'recover'),{active:'A',pending:null,phase:'idle'});
  assert.deepEqual(transition(trial,'healthy'),{active:'B',pending:null,phase:'idle'});
  assert.throws(() => transition(s,'healthy'), /INVALID_TRANSITION/);
  for (const pending of ['A', '../B', '', null, 7]) {
    assert.throws(() => transition({...s, pending}, 'begin'), /INVALID_TRANSITION/);
  }
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {openActivation} = require('../dsh-shell/runtime/activation.cjs');

function temporaryInstance(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-activation-'));
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    fs.rmSync(root, {recursive:true,force:true,maxRetries:5});
  });
  return {root, open(options, dir = root) {
    const handle = openActivation(dir, options);
    handles.push(handle);
    return handle;
  }};
}

test('activation serializes writers, rechecks the approved set at boot and rejects stale handles', t => {
  const {open} = temporaryInstance(t);
  const a = open({initialActive:'A', verify:id => id === 'B'});
  assert.throws(() => open(), /ACTIVATION_LOCKED/);
  assert.throws(() => a.stage('C'), /UNVERIFIED/);
  assert.throws(() => a.stage('../B'), /INVALID/);
  assert.throws(() => a.stage('A'), /INVALID/);
  assert.equal(a.stage('B').active, 'A');
  assert.throws(() => a.healthy(), /INVALID_TRANSITION/);
  a.close();
  const b = open({initialActive:'C', verify:() => false});
  assert.throws(() => a.begin(), /CLOSED/);
  assert.equal(b.state.active, 'A');
  assert.throws(() => b.begin(), /UNVERIFIED/);
  assert.equal(b.recover('revoked').failed, 'B');
  assert.equal(b.state.pending, null);
});

test('normal startup never adopts a forged pending ID or an unverified new baseline', t => {
  const {root,open} = temporaryInstance(t);
  const activation = open({initialActive:'A'});
  assert.throws(() => activation.stage('B'), /UNVERIFIED/);
  activation.close();
  const file = path.join(root, 'activation.json');
  const state = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({...state, phase:'trial', pending:'../outside'}));
  assert.throws(() => open(), /INVALID/);
});

test('a moved instance cannot capture another profile through its old location', t => {
  const {root:base,open} = temporaryInstance(t);
  const original = path.join(base,'original');
  const other = path.join(base,'other');
  const activation = open({initialActive:'A', verify:id => id === 'B'}, original);
  activation.stage('B');
  // Windows may prevent renaming any ancestor of an open SQLite file.
  try { fs.renameSync(original,path.join(base,'moved')); }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
    activation.close();
    fs.renameSync(original,path.join(base,'moved'));
  }
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'settings.json'), 'other');
  fs.symlinkSync(other, original, 'junction');
  assert.throws(() => activation.begin(), /UNSAFE|CLOSED/);
  assert.deepEqual(fs.readdirSync(other), ['settings.json']);
  assert.throws(() => open({},original + path.sep), /UNSAFE/);
});

for (const stop of ['snapshot', 'trial', 'before-commit', 'journal', 'restore', 'partial-restore']) {
  test('abrupt exit during ' + stop + ' leaves only a coherent component set and history', t => {
    const {root,open} = temporaryInstance(t);
    const file = path.join(root, 'settings.json');
    fs.writeFileSync(file, '"A"');
    const home = path.join(root, 'dsh-home');
    fs.mkdirSync(home);
    const profile = path.join(home,'cordis.patch.yml');
    fs.writeFileSync(profile, 'A');
    const child = spawnSync(process.execPath, [path.join(__dirname, 'fixtures/activation-crash.cjs'), root, stop], {
      timeout:10000, encoding:'utf8',
    });
    assert.ifError(child.error);
    assert.equal(child.stdout, 'aborting ' + stop, child.stderr);
    assert.notEqual(child.status, 0);
    if (stop === 'partial-restore') {
      assert.equal(JSON.parse(fs.readFileSync(file)), 'A');
      assert.equal(fs.readFileSync(profile,'utf8'), 'B');
    }
    if (stop === 'trial' || stop === 'restore') {
      assert.throws(() => open({canRestore:() => false}), /ACTIVATION_BUSY/);
      assert.equal(JSON.parse(fs.readFileSync(file)), 'B');
    }
    const selected = open();
    const committed = stop === 'journal';
    assert.equal(selected.state.active, committed ? 'B' : 'A');
    assert.equal(selected.state.phase, stop === 'snapshot' ? 'staged' : 'idle');
    assert.equal(JSON.parse(fs.readFileSync(file)), committed ? 'B' : 'A');
    assert.equal(fs.readFileSync(profile,'utf8'), committed ? 'B' : 'A');
    if (!committed && stop !== 'snapshot') {
      assert.equal(selected.state.failed, 'B');
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'activation-snapshots', selected.state.archive, 'settings.json'))), 'B');
      assert.equal(fs.readFileSync(path.join(root, 'activation-snapshots', selected.state.archive, 'dsh-home/cordis.patch.yml'),'utf8'), 'B');
    }
  });
}
