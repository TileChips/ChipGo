// Portable regressions for persisted history, questions and attachment filtering.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {page} = require('../compat/events');
const {validateAnswer} = require('../compat/questions');

test('secondary display keeps automated windows noninteractive through hotplug and resize', () => {
  const {EventEmitter} = require('node:events');
  const {showSecondary} = require('../dsh-shell/test-display.cjs');
  const makeDisplay = (id, x, width) => {
    const bounds = {x, y: 0, width, height: 900};
    return {id, bounds, workArea: bounds};
  };
  const primary = makeDisplay(1, 0, 1600);
  let displays = [primary, makeDisplay(2, -1400, 1400)];
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => primary,
    getAllDisplays: () => displays,
  });
  const bounds = {width: 1000, height: 700};
  const win = Object.assign(new EventEmitter(), {
    getSize: () => [bounds.width, bounds.height],
    getBounds: () => bounds,
    setPosition: (x, y) => Object.assign(bounds, {x, y}),
    setOpacity: (opacity) => {win.opacity = opacity;},
    setFocusable: (value) => {win.focusable = value;},
    setIgnoreMouseEvents: (value) => {win.ignoreMouse = value;},
    isVisible: () => win.visible,
    showInactive: () => {win.visible = true;},
  });
  showSecondary(win, screen);
  assert.equal(win.focusable, false);
  assert.equal(win.ignoreMouse, true);
  assert.equal(win.visible, true);
  assert.equal(win.opacity, 1);
  assert.equal(bounds.x, -1200);
  bounds.width = 1920;
  win.emit('resize');
  assert.equal(bounds.x + bounds.width, 0);
  displays = [primary];
  screen.emit('display-removed');
  assert.equal(win.opacity, 0);
  displays.push(makeDisplay(3, 1600, 1400));
  screen.emit('display-added');
  assert.equal(bounds.x, 1600);
  assert.equal(win.opacity, 1);
  showSecondary(win, screen);
  assert.equal(screen.listenerCount('display-added'), 1);
  win.emit('closed');
  assert.equal(screen.eventNames().length, 0);
});
const {StudioStore} = require('../compat/store');

const temp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = dir => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});

// ---------------------------------------------------------------- events.page
test('events.page skips corrupt trajectory lines, keeps events/positions aligned, advances cursors', () => {
  const dir = temp('eda-traj-'), file = path.join(dir, 'trajectory.jsonl');
  try {
    fs.writeFileSync(file, '{"i":0}\n{"i":1}\nNOT JSON AT ALL\n{"i":2}\ntrailing garbage\n');
    const r = page(file, {});
    assert.deepEqual(r.events, [{i: 0}, {i: 1}, {i: 2}]);
    assert.equal(r.cursor, fs.statSync(file).size, 'byte cursor advances past corrupt lines');
    assert.equal(r.moreBefore, false);
    assert.equal(r.moreAfter, false);

    // Paging across corrupted lines: >limit valid events with corrupt lines mixed in.
    const valid = Array.from({length: 700}, (_, i) => ({i}));
    const lines = [];
    for (const e of valid) {
      lines.push(JSON.stringify(e));
      if (e.i % 37 === 0) lines.push('{"i":' + e.i + ',"broken":'); // corrupt, no closing brace
      if (e.i % 91 === 0) lines.push('');
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const first = page(file, {});
    assert.equal(first.events.length, 500, 'initial page returns the newest 500 valid events');
    assert.equal(first.moreBefore, true);
    const collected = [...first.events];
    let begin = first.begin, moreBefore = first.moreBefore, guard = 0;
    while (moreBefore) {
      if (++guard > 100) throw Error('backwards pagination loop');
      const older = page(file, {before: begin});
      assert.ok(older.begin < begin, 'load-earlier moves the begin byte offset back');
      collected.unshift(...older.events);
      begin = older.begin; moreBefore = older.moreBefore;
    }
    assert.deepEqual(collected, valid, 'backwards pagination returns every valid event exactly once');
    // A cursor page from the end is empty but still valid.
    const after = page(file, {cursor: first.cursor});
    assert.deepEqual(after.events, []);
    assert.equal(after.cursor, first.cursor);
  } finally { rm(dir); }
});

// --------------------------------------------------------------- questions.js
test('validateAnswer rejects null/malformed answer items with a localized Error (no TypeError)', () => {
  const pending = {state: 'pending', questions: [{id: 'reset', options: [{label: '同步'}, {label: '异步'}]}]};
  for (const item of [null, undefined, 'x', 42, [], {selected: ['同步']}, {id: null, selected: []}]) {
    let error;
    try { validateAnswer(pending, [item]); } catch (e) { error = e; }
    assert.ok(error, `input ${JSON.stringify(item)} must be rejected`);
    assert.equal(error.constructor, Error, `input ${JSON.stringify(item)} should throw a localized Error, not ${error.constructor.name}`);
    assert.match(error.message, /Invalid response format/);
  }
  // Valid answers keep working.
  assert.deepEqual(validateAnswer(pending, [{id: 'reset', selected: ['异步']}]).answers, [{id: 'reset', selected: ['异步']}]);
});

// ------------------------------------------------------------------- store.js
test('addProject reopens a deleted project without resurrecting deleted-with-project sessions, and reattaches detached ones', () => {
  const dir = temp('eda-store-reopen-');
  try {
    const store = new StudioStore(dir);

    // Case A: project deleted keeping conversations -> they are reattached on re-add.
    const folderA = path.join(dir, 'project-a'); fs.mkdirSync(folderA);
    const pA = store.addProject(folderA), kept = store.createSession(pA.id);
    store.deleteProject(pA.id, false);
    assert.equal(store.session(kept.id).projectId, null);
    assert.equal(store.addProject(folderA).id, pA.id);
    assert.equal(store.session(kept.id).projectId, pA.id, 'detached (removedProjectId) conversation is reattached');

    // Case B: conversations deleted together with the project must stay deleted.
    const folderB = path.join(dir, 'project-b'); fs.mkdirSync(folderB);
    const pB = store.addProject(folderB), gone = store.createSession(pB.id, {title: 'deleted together'});
    store.appendMessage(gone.id, {role: 'user', content: 'private'});
    store.deleteProject(pB.id, true);
    assert.equal(store.snapshot().sessions.filter(s => s.projectId === pB.id).length, 0);
    assert.equal(store.addProject(folderB).id, pB.id, 'folder re-add reopens the same project');
    assert.equal(store.snapshot().sessions.filter(s => s.projectId === pB.id).length, 0, 'deleted-with-project conversation must not be resurrected');
    assert.ok(!store.snapshot().sessions.some(s => s.id === gone.id), 'deleted conversation stays out of the visible list');
    assert.ok(store.deleted().sessions.some(s => s.id === gone.id), 'conversation remains in recently deleted');
    // It can still be restored explicitly, into the reopened project.
    store.restoreSession(gone.id);
    assert.equal(store.session(gone.id).projectId, pB.id);
    assert.equal(store.messages(gone.id)[0].content, 'private');

    // Existing behaviour kept: restoring the project from recently deleted restores its sessions.
    const folderC = path.join(dir, 'project-c'); fs.mkdirSync(folderC);
    const pC = store.addProject(folderC), together = store.createSession(pC.id);
    store.deleteProject(pC.id, true);
    store.restoreProject(pC.id);
    assert.equal(store.session(together.id).projectId, pC.id);
  } finally { rm(dir); }
});

test('addAttachments rejects the unified credential-name pattern and still accepts normal inputs', () => {
  const dir = temp('eda-store-cred-');
  try {
    const store = new StudioStore(path.join(dir, 'store'));
    const folder = path.join(dir, 'project'); fs.mkdirSync(folder);
    const project = store.addProject(folder), session = store.createSession(project.id);
    for (const name of ['.npmrc', '.netrc', 'id_rsa', 'id_ed25519.pub', 'credentials', '.git-credentials', 'server.pem', '.aws']) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'secret');
      assert.throws(() => store.addAttachments(session.id, [file]), /Credential files cannot be attached/, `${name} must be rejected`);
    }
    const ok = path.join(dir, 'design.v'); fs.writeFileSync(ok, 'module design; endmodule\n');
    const items = store.addAttachments(session.id, [ok]);
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'design.v');
  } finally { rm(dir); }
});
