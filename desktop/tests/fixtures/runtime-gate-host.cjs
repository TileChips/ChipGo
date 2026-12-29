'use strict';

// Runs under the real Desktop preload, with an isolated workspace and no
// external services. Emit the Host ready marker after all assertions pass.
const assert = require('node:assert/strict');
const {getHost} = require('../../../plugins/dsh/agent/src/host-services.cjs');

async function exercise() {
  const {createEnvironmentChecks} = await import(
    '../../../plugins/dsh/agent/src/environment-report.mjs'
  );
  const {runtimeFlow} = await import('../../../plugins/dsh/agent/src/preflight.mjs');
  const {registerEdaTools} = await import('../../../plugins/dsh/agent/src/tools.mjs');
  const {SessionStore} = await import('../../../plugins/dsh/agent/src/state.mjs');
  const workspace = process.env.EDA_WORKSPACE;
  const store = new SessionStore({workspace});
  const tools = new Map();
  registerEdaTools({store, ctx: {tools: {register: (tool) => tools.set(tool.name, tool)}}});
  const exec = {
    agent: {
      id: 'test-session',
      session: {header: {cwd: process.env.EDA_STUDIO_TEST_DATA}, snapshotEvents: () => []},
    },
    signal: new AbortController().signal,
    callId: 'runtime-test',
  };
  const {ensureRuntime, runtimeWaitMs} = getHost();
  assert.equal(tools.get('eda_resources').timeoutMs, 60000 + runtimeWaitMs);
  const checks = createEnvironmentChecks({
    workspace,
    collect: async ({flow}) => {
      assert.equal(flow.toolchain.lock.image_id, process.env.CHIPGO_EDA_IMAGE);
      assert.match(flow.version, /^sha256:/);
      return {
        at: new Date().toISOString(),
        checks: [{id: 'docker-runtime', label: 'Docker', status: 'pass'}],
      };
    },
  });
  assert.equal(checks.read(null), null);
  assert.equal((await tools.get('eda_hello').execute({}, exec)).sessionId, 'test-session');
  assert.equal((await runtimeFlow(() => ({runtime: 'ssh'}))).runtime, 'ssh');
  const [report] = await Promise.all([
    checks.run(null),
    assert.rejects(ensureRuntime(), /simulated offline/),
  ]);
  assert.equal(report.status, 'blocked');
  assert.equal(checks.read(null).checks[0].id, 'docker-runtime');
  assert.equal(process.env.CHIPGO_EDA_IMAGE, undefined);
  assert.equal((await checks.run(null)).status, 'ready');
  assert.equal(tools.get('eda_resources').timeoutMs, 60000);
  await ensureRuntime();
  store.dispose();
  console.log('dsh web: http://127.0.0.1:12345');
}

exercise().catch((error) => {
  console.error(error);
  process.exit(1);
});
