const test = require('node:test');
const assert = require('node:assert/strict');

test('ChipGO prompt filters stay local and the DSH operator executes one tool once', async (t) => {
  const {Context, Service} = await import('@deepseek-ai/cordis');
  const {SystemPrompt, renderPrompt} = await import('@deepseek-ai/dsh-system-prompt');
  const {createScope} = await import('@deepseek-ai/dsh-scope');
  const {installConfirmationGuard} = await import('../dsh-shell/eda/confirmation.mjs');
  const {ToolRuntime, defineTool} = await import('@deepseek-ai/dsh-tools');
  const {NativeToolRegistry} = await import('@deepseek-ai/dsh-tool-registry-native');
  const {SessionStore} = await import('@deepseek-ai/dsh-session-store');
  const {SessionProjectionRegistry} = await import('@deepseek-ai/dsh-session-projection');
  const {FixtureData} = await import('./harness-fixture.mjs');
  const {toolSchemas, executeTool} = await import('../dsh-shell/eda/harness-runtime.mjs');
  const ctx = new Context();
  new FixtureData(ctx);
  new SessionProjectionRegistry(ctx);
  new SessionStore(ctx);
  const prompt = new SystemPrompt(ctx, SystemPrompt.Config({includeHarnessIdentity: false}));
  await prompt[Service.init]();
  const tools = new ToolRuntime(ctx);
  tools.setRoot(new NativeToolRegistry());
  const calls = [];
  for (const name of ['eda_hello', 'project_run']) {
    tools.register(
      defineTool({
        name,
        description: name,
        parameters: {},
        output: {schema: {type: 'json'}, render: () => []},
        execute: () => {
          calls.push(name);
          return {ok: true};
        },
      }),
    );
  }
  const agent = {id: 'draft', session: {}};
  const scope = createScope(ctx, agent);
  t.after(() => scope.dispose());
  t.after(installConfirmationGuard(ctx, {forExec: () => ({task: () => null})}));
  prompt.variable('model', () => 'fixture');
  prompt.section({name: 'tool:project_run', text: 'execute a project command', order: 10});
  const restricted = await prompt.assemble({scope: agent});
  assert.deepEqual(restricted.tools.map(tool => tool.name), ['eda_hello']);
  assert.match(renderPrompt(restricted), /ChipGO.*fixture/);
  assert.doesNotMatch(renderPrompt(restricted), /execute a project command/);
  const normal = await prompt.assemble();
  assert.deepEqual(normal.tools.map(tool => tool.name).sort(), ['eda_hello', 'project_run']);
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
  assert.deepEqual(calls, ['eda_hello']);
});
