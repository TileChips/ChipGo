const {test} = require('node:test');
const assert = require('node:assert/strict');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('default workspace applies to new sessions and respects explicit targets and a cleared override', async () => {
  const {installDefaultWorkspace} = await import('../../plugins/dsh/workbench/src/default-workspace.mjs');
  const calls = [], created = [], events = new EventTarget();
  let controller;
  const original = function(...args) { calls.push(args); controller?.abort(); };
  const ctx = {
    uiWorkspace: {startSession: original},
    layout: {beginNavigation() {controller?.abort(); controller = new AbortController(); return controller.signal;}},
    workspaces: {async create(input) {created.push(input.path); return {workspaceId: 'design'};}},
  };
  const settings = {defaultWorkspace: '/design', defaultConversationDirectory: '/profile/workspaces/default-workspace'};
  const dispose = installDefaultWorkspace(ctx, async () => ({ok:true,settings}), events);
  // Navigation can call the installed handler after the injecting context changes.
  Object.defineProperty(ctx,'layout',{get(){throw Error('inactive context');}});
  const options = {prompt: 'keep this draft'};
  ctx.uiWorkspace.startSession(undefined, options);
  await tick();
  assert.deepEqual(calls, [['design', options]]);
  ctx.uiWorkspace.startSession('explicit');
  assert.equal(calls.at(-1)[0], 'explicit');
  assert.deepEqual(created, ['/design']);
  settings.defaultWorkspace = '';
  ctx.uiWorkspace.startSession();
  await tick();
  assert.equal(calls.at(-1)[0], 'design');
  assert.equal(created.at(-1), '/profile/workspaces/default-workspace');
  dispose();
  assert.equal(ctx.uiWorkspace.startSession, original);
});

test('slow directory creation cannot replace a later navigation; failures do not use another directory', async () => {
  const {installDefaultWorkspace} = await import('../../plugins/dsh/workbench/src/default-workspace.mjs');
  const calls = [], errors = [], events = new EventTarget();
  let controller, resolve;
  const ctx = {
    uiWorkspace: {startSession(id) {calls.push(id); controller?.abort();}},
    layout: {beginNavigation() {controller?.abort(); controller = new AbortController(); return controller.signal;}},
    workspaces: {create: () => new Promise(done => {resolve = done;})},
  };
  events.addEventListener('eda-default-workspace-error', event => errors.push(event.detail));
  const dispose = installDefaultWorkspace(ctx, async () => ({ok: true, settings: {defaultWorkspace: '/design'}}), events);
  ctx.uiWorkspace.startSession();
  await tick();
  ctx.uiWorkspace.startSession('chosen');
  resolve({workspaceId: 'late'});
  await tick();
  assert.deepEqual(calls, ['chosen']);
  ctx.workspaces.create = async () => {throw Error('directory missing');};
  ctx.uiWorkspace.startSession();
  await tick();
  assert.deepEqual(errors, ['directory missing']);
  assert.deepEqual(calls, ['chosen']);
  dispose();
});
