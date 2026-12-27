require('../src/agent-host.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (!process.env.CHIPGO_STOCK_PROBE) require('../src/runtime/bindings.cjs').bindRuntime();

function temporaryWorkspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-harness-')));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  return root;
}

test('a capability requires a matching, passing, unskipped test', async (t) => {
  const {probe} = await import('../scripts/probe-clean-harness.mjs');
  const file = path.join(temporaryWorkspace(t), 'capability.cjs');
  fs.writeFileSync(
    file,
    `
    const test = require('node:test');
    const assert = require('node:assert/strict');
    test('available', () => {
      assert.ok(process.env.DSH_HOME);
      assert.equal(process.env.DSH_HOME, require('node:path').join(process.env.HOME, 'dsh-home'));
    });
    test.skip('skipped', () => {});
    test.todo('pending');
    test('broken', () => { throw Error('failed'); });
  `,
  );
  assert.equal(probe(file, 'available'), true);
  for (const name of ['missing', 'skipped', 'pending', 'broken']) {
    assert.equal(probe(file, name), false, name);
  }
});

async function harness() {
  const {Context, Service} = await import('@deepseek-ai/cordis');
  const {SystemPrompt} = await import('@deepseek-ai/dsh-system-prompt');
  const {ToolRuntime, defineTool} = await import('@deepseek-ai/dsh-tools');
  const {NativeToolRegistry} = await import('@deepseek-ai/dsh-tool-registry-native');
  const {SessionStore} = await import('@deepseek-ai/dsh-session-store');
  const {SessionProjectionRegistry} = await import('@deepseek-ai/dsh-session-projection');
  const {FixtureData} = await import('../../plugins/dsh/agent/tests/fixtures/harness.mjs');
  const ctx = new Context();
  new FixtureData(ctx);
  new SessionProjectionRegistry(ctx);
  new SessionStore(ctx);
  const prompt = new SystemPrompt(ctx, SystemPrompt.Config({includeHarnessIdentity: false}));
  await prompt[Service.init]();
  const tools = new ToolRuntime(ctx);
  tools.setRoot(new NativeToolRegistry());
  const calls = [];
  function register(name, parameters = {}) {
    tools.register(
      defineTool({
        name,
        description: name,
        parameters,
        output: {schema: {type: 'json'}, render: () => []},
        execute: (_, exec) => {
          calls.push([exec.agent.id, name]);
          return {ok: true};
        },
      }),
    );
  }
  prompt.section({name: 'tool:project_run', text: 'execute a project command', order: 10});
  return {ctx, tools, calls, prompt, register};
}

test('ChipGO prompt filters stay local and the DSH operator executes one tool once', async (t) => {
  const {renderPrompt} = await import('@deepseek-ai/dsh-system-prompt');
  const {createScope} = await import('@deepseek-ai/dsh-scope');
  const {installConfirmationGuard} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const {toolSchemas, executeTool} = await import('../../plugins/dsh/agent/src/harness-runtime.mjs');
  const {ctx, tools, calls, prompt, register} = await harness();
  register('eda_hello');
  register('project_run');
  prompt.variable('model', () => 'fixture');
  const agent = {id: 'draft', session: {}};
  const scope = createScope(ctx, agent);
  t.after(() => scope.dispose());
  t.after(installConfirmationGuard(ctx, {forExec: () => ({task: () => null})}));
  const restricted = await prompt.assemble({scope: agent});
  assert.deepEqual(
    restricted.tools.map((tool) => tool.name),
    ['eda_hello'],
  );
  assert.match(renderPrompt(restricted), /ChipGO.*fixture/);
  assert.doesNotMatch(renderPrompt(restricted), /execute a project command/);
  const normal = await prompt.assemble();
  assert.deepEqual(normal.tools.map((tool) => tool.name).sort(), ['eda_hello', 'project_run']);
  assert.match(renderPrompt(normal), /execute a project command/);
  for (const schema of toolSchemas(tools)) {
    assert.deepEqual(Object.keys(schema).sort(), ['description', 'name', 'parameters']);
  }
  const result = await executeTool(tools, {
    name: 'eda_hello',
    agent,
    arguments: {},
    callId: 'call-1',
    signal: new AbortController().signal,
  });
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [['draft', 'eda_hello']]);
});

async function liveHarness(t) {
  const {Service} = await import('@deepseek-ai/cordis');
  const {AgentRegistry} = await import('@deepseek-ai/dsh-agent');
  const {AgentLoop} = await import('@deepseek-ai/dsh-agent-loop');
  const {LlmRuntime, LlmAdapter} = await import('@deepseek-ai/dsh-llm');
  const fixture = await harness();
  const {ctx} = fixture;
  const workspace = temporaryWorkspace(t);
  const registry = new AgentRegistry(ctx);
  await registry[Service.init]();
  const requests = new Map();
  class Capture extends LlmAdapter {
    async *stream({model, tools}) {
      requests.set(model, structuredClone(tools));
      yield {type: 'block-start', index: 0, blockType: 'text'};
      yield {type: 'block-end', index: 0, block: {type: 'text', text: 'done'}};
      yield {type: 'finish', reason: {kind: 'stop'}};
    }
  }
  new LlmRuntime(ctx).registerAdapter(['fixture'], new Capture());
  const loop = new AgentLoop(ctx, AgentLoop.Config({maxParallelToolCalls: 1}));
  await loop[Service.init]();
  async function create(id) {
    const handle = await registry.create({
      sessionId: id,
      meta: {cwd: workspace},
      agentOptions: {provider: 'fixture', model: id},
    });
    t.after(() => handle.dispose());
    return handle.agent;
  }
  return {...fixture, workspace, create, requests};
}

function startTurn(agent) {
  agent.steer({
    id: 'user-' + agent.id,
    role: 'user',
    source: {kind: 'user'},
    content: [{type: 'text', text: 'inspect'}],
  });
}

async function guardedHarness(t) {
  const {installConfirmationGuard} = await import('../../plugins/dsh/agent/src/confirmation.mjs');
  const fixture = await liveHarness(t);
  const {ctx, register, create} = fixture;
  register('project_run');
  register('eda_recover', {run: {type: 'string'}, resume: {type: 'boolean'}});
  register('eda_restart', {reason: {type: 'string'}, design: {type: 'json'}});
  const confirmed = {
    requirementsStatus: 'confirmed',
    version: 1,
    definition: {functionalSpec: 'fixture'},
  };
  t.after(
    installConfirmationGuard(ctx, {
      scopedTools: new Set(['project_run', 'eda_recover', 'eda_restart']),
      forExec: ({agent}) => ({
        task: () => (agent.id === 'draft' ? null : confirmed),
        runsDir: path.join(fixture.workspace, agent.id, 'runs'),
      }),
      agentModeOf: (agent) => (agent.id === 'closure' ? 'chipgo-closure' : 'standard'),
    }),
  );
  const [draft, readOnly, approved, closure] = await Promise.all(
    ['draft', 'read-only', 'approved', 'closure'].map(create),
  );
  readOnly.session.append('plan/mode', {active: true});
  return {...fixture, draft, readOnly, approved, closure};
}

test('chipgo prompt isolation', async (t) => {
  const {requests, draft, readOnly, approved, closure} = await guardedHarness(t);
  const agents = [draft, readOnly, approved, closure];
  agents.forEach(startTurn);
  await Promise.all(agents.map((agent) => agent.whenIdle()));
  // Inspect the schemas received by the model adapter, after DSH request admission.
  for (const agent of agents) {
    const tools = requests.get(agent.id);
    assert.ok(tools, 'No model request for ' + agent.id);
    const fields = Object.fromEntries(tools.map((tool) => [tool.name, tool.parameters.properties]));
    if (agent === draft || agent === readOnly) {
      assert.deepEqual(Object.keys(fields), ['eda_recover']);
      assert.deepEqual(Object.keys(fields.eda_recover), ['run']);
    } else {
      assert.ok(fields.project_run);
      assert.ok(fields.eda_recover.resume);
      assert.ok(fields.eda_restart.reason);
      assert.equal(Object.hasOwn(fields.eda_restart, 'design'), agent === approved);
    }
  }
});

test('chipgo execution guard', async (t) => {
  const {executeTool} = await import('../../plugins/dsh/agent/src/harness-runtime.mjs');
  const {tools, calls, draft, readOnly, approved, closure} = await guardedHarness(t);
  const run = (agent, name, args = {}) =>
    executeTool(tools, {
      agent,
      name,
      arguments: args,
      callId: agent.id + '-' + name,
      signal: new AbortController().signal,
    });
  const [unconfirmed, restricted, frozen, allowed] = await Promise.all([
    run(draft, 'project_run'),
    run(readOnly, 'eda_recover', {resume: true}),
    run(closure, 'eda_restart', {design: {}}),
    run(approved, 'project_run'),
  ]);
  for (const [result, reason] of [
    [unconfirmed, /TASK_CONFIRMATION_REQUIRED/],
    [restricted, /READ_ONLY/],
    [frozen, /CHIPGO_MODE_FROZEN_BASELINE/],
  ]) {
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), reason);
  }
  assert.equal(allowed.isError, false);
  assert.deepEqual(calls, [['approved', 'project_run']]);
  assert.equal((await run(approved, 'eda_recover', {resume: true})).isError, false);
  assert.equal((await run(approved, 'eda_restart', {design: {}})).isError, false);
  assert.deepEqual(calls.slice(1), [
    ['approved', 'eda_recover'],
    ['approved', 'eda_restart'],
  ]);
});

test('chipgo workspace stop', async (t) => {
  const {Service} = await import('@deepseek-ai/cordis');
  const {Storage} = await import('@deepseek-ai/dsh-storage');
  const {DomainFacility} = await import('@deepseek-ai/dsh-storage-domain');
  const {JsonStorageBackend} = await import('@deepseek-ai/dsh-storage-json');
  const {WorkspaceRegistry} = await import('@deepseek-ai/dsh-workspace');
  const {installWorkspaceDeletion} = await import('../../plugins/dsh/agent/src/workspace-deletion.mjs');
  const {ctx, create, workspace} = await liveHarness(t);
  const home = path.join(workspace, 'dsh-home');
  const agent = await create('session-stop-fixture');
  const log = path.join(home, 'sessions', 'project', agent.id);
  fs.mkdirSync(log, {recursive: true});
  const storage = new Storage(ctx);
  const backend = new JsonStorageBackend(path.join(home, 'storage'));
  storage.backend.register('json', backend);
  const domains = new DomainFacility(ctx, {backend: 'json'});
  ctx.provide('storageDomain', domains);
  ctx.provide('sessionPersistence', {list: async () => [agent.session]});
  const registry = new WorkspaceRegistry(ctx);
  await registry[Service.init]();
  const [project] = registry.list();
  assert.deepEqual(project.sessionIds, [agent.id]);
  installWorkspaceDeletion(ctx, {workspace, sessions: new Map()}, home);
  const journal = path.join(home, 'eda-agent-api', 'workspace-deletions', project.id + '.json');

  // Keep a real turn in flight after DSH cancels it. Only accelerate the stop deadline.
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  ctx.on('agent/request', async ({signal}, next) => {
    started.resolve(signal);
    await release.promise;
    return next();
  });
  startTurn(agent);
  const signal = await started.promise;
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => (now += 16_000));
  try {
    await assert.rejects(registry.delete(project.id), /Conversation is still stopping/);
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason.kind, 'user');
    assert.equal(agent.status, 'running');
    assert.deepEqual(JSON.parse(fs.readFileSync(journal, 'utf8')), {sessionIds: [agent.id]});
    assert.ok(fs.existsSync(log));
    assert.ok(registry.get(project.id));
  } finally {
    clock.mock.restore();
    release.resolve();
    await agent.whenIdle();
  }
  assert.equal(await registry.delete(project.id), true);
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(registry.get(project.id), undefined);
  await domains.closeAll();
  await backend.close();
});

test('workspace stop awaits each session once and rejects malformed batches before touching agents', async (t) => {
  const {installWorkspaceDeletion} = await import('../../plugins/dsh/agent/src/workspace-deletion.mjs');
  const workspace = temporaryWorkspace(t);
  const events = new Map();
  const flushed = [];
  const ctx = {
    workspaceRegistry: {delete: async () => true},
    agents: {get: (id) => ({session: id})},
    sessions: {
      flush: async (id) => {
        if (id === 'busy') throw Error('session is busy');
        flushed.push(id);
      },
    },
    on: (name, handler) => events.set(name, handler),
    effect: (effect) => t.after(effect()),
  };
  installWorkspaceDeletion(ctx, {workspace}, path.join(workspace, 'home'));
  const stop = events.get('workspace/session-stop');
  await stop({sessionId: 'a'});
  await stop({sessionIds: ['b', 'c', 'b']});
  assert.deepEqual(flushed, ['a', 'b', 'c']);
  for (const bad of [
    {},
    {sessionId: 'a', sessionIds: ['b']},
    {sessionIds: ['unsafe', null]},
    {sessionIds: []},
    {sessionId: ' '},
  ])
    await assert.rejects(stop(bad), /STOP_PAYLOAD/);
  await assert.rejects(stop({sessionIds: ['busy', 'skipped']}), /session is busy/);
  assert.deepEqual(flushed, ['a', 'b', 'c']);
});
