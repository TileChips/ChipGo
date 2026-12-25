const test = require('node:test');
const assert = require('node:assert/strict');

test('ChipGO prompt filters stay local and the DSH operator executes one tool once', async () => {
  const {Context, Service} = await import('@deepseek-ai/cordis');
  const {SystemPrompt} = await import('@deepseek-ai/dsh-system-prompt');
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
  const blank = {get: () => ''};
  const prompt = new SystemPrompt(ctx, {personaPrefix: blank, personaSuffix: blank});
  await prompt[Service.init]();
  const tools = new ToolRuntime(ctx);
  tools.setRoot(new NativeToolRegistry());
  const calls = [];
  for (const name of ['observe', 'mutate']) {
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
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next();
    if (context.readOnly) result.tools = result.tools.filter((tool) => tool.name === 'observe');
    return result;
  });
  const restricted = await prompt.assemble({readOnly: true});
  assert.deepEqual(
    restricted.tools.map((tool) => tool.name),
    ['observe'],
  );
  const normal = await prompt.assemble();
  assert.deepEqual(normal.tools.map((tool) => tool.name).sort(), ['mutate', 'observe']);
  for (const schema of toolSchemas(tools)) {
    assert.deepEqual(Object.keys(schema).sort(), ['description', 'name', 'parameters']);
  }
  const result = await executeTool(tools, {
    name: 'observe',
    arguments: {},
    callId: 'call-1',
    signal: new AbortController().signal,
  });
  assert.equal(result.isError, false);
  assert.deepEqual(calls, ['observe']);
});
