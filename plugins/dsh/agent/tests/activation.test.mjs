import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {apply} from '../host.mjs';
import {createWorkbenchProjection} from '../src/workbench-projection.cjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chipgo-host-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('community activation leaves existing DSH tools, skills and prompts alone', async (t) => {
  const dir = fixture(t);
  process.env.EDA_WORKSPACE = process.env.EDA_STUDIO_TEST_DATA = dir;
  delete process.env.DSH_HOME;
  mkdirSync(path.join(dir, 'desktop/eda'), {recursive: true});
  writeFileSync(path.join(dir, 'desktop/eda/engine.py'), '# marker\n');
  const tools = new Map(),
    hooks = [],
    disposers = [];
  const ctx = {
    tools: {
      register: (d) => tools.set(d.name, d),
      guard: () => {
        hooks.push('guard');
        return () => {};
      },
    },
    workspaceRegistry: {},
    userQuestions: {},
    on: (name) => hooks.push(name),
    effect: (f) => {
      const dispose = f();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
  };
  try {
    await apply(ctx);
    assert.deepEqual(hooks, []);
    const info = await tools.get('eda_host').execute({}, {});
    assert.equal(info.toolCount, tools.size);
    const {toolPolicies} = await import('../../../../engine/runner/tool-policies.mjs');
    const expected = Object.keys(toolPolicies).filter((name) => !toolPolicies[name].desktopOnly);
    assert.deepEqual([...tools.keys()].sort(), expected.sort());
    assert.ok(tools.has('eda_begin'));
    await assert.rejects(
      tools
        .get('project_write')
        .execute(
          {path: 'x', text: 'text'},
          {agent: {id: 'test', session: {header: {cwd: fixture(t)}, snapshotEvents: () => []}}},
        ),
      /TASK_CONFIRMATION_REQUIRED|READ_ONLY|confirmed|conversation/i,
    );
  } finally {
    for (const dispose of disposers.reverse()) await dispose();
  }
});

test('a silent or stalled worker cannot strand queued refreshes', async (t) => {
  for (const [code, pattern] of [
    ['process.exit(0)', /exited/],
    ['setInterval(()=>{},1000)', /timed out/],
  ]) {
    const workerFile = path.join(fixture(t), 'worker.cjs');
    writeFileSync(workerFile, code);
    const client = createWorkbenchProjection({
      workerFile,
      timeoutMs: code.startsWith('process') ? 5000 : 100,
    });
    try {
      await assert.rejects(client.refresh('.', '1'), pattern);
      await assert.rejects(client.refresh('.', '2'), pattern);
    } finally {
      client.close();
    }
  }
});
