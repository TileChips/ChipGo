import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import transport from '../../../../engine/runner/environment-command.cjs';
import runtime from '../../../../engine/runner/api/runtime.cjs';
import {inspectCheckpoints, writePreflight} from '../src/preflight.mjs';

test('script preflight and checkpoint probes use registered Docker paths, including spaces', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'script probe-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const sessionDir = path.join(workspace, 'desktop/eda/.runtime/dsh/probe');
  const job = path.join(workspace, 'desktop/eda/.runtime/runs/job');
  const flow = {id: 'probe', runtime: 'docker', adapters: {}, digest: 'probe'};
  const command = transport.environmentCommand;
  const probes = [];
  t.mock.method(transport, 'environmentCommand', (argv, distro, platform, env, options) => {
    assert.equal(options?.registered, true);
    assert.equal(env.EDA_WORKSPACE, workspace);
    const cli = process.execPath;
    const image = 'sha256:' + '1'.repeat(64);
    const result = command(argv, distro, platform, {
      EDA_WORKSPACE: workspace,
      CHIPGO_DOCKER_CLI: cli,
      CHIPGO_EDA_PLATFORM: 'linux/amd64',
      CHIPGO_EDA_IMAGE: image,
    }, options);
    assert.equal(result.executable, cli);
    assert.equal(result.args[0], 'run');
    assert.deepEqual(result.args.slice(result.args.indexOf(image) + 1), argv);
    assert.deepEqual(argv.slice(0, 2), ['python3', runtime.containerPath(path.join(workspace, 'desktop/eda/script_flow.py'))]);
    probes.push(argv.slice(2));
    // Return a local process for the checkpoint response without requiring a daemon.
    return {executable: cli, args: ['-e', 'console.log("[]")']};
  });
  const {record} = await writePreflight({
    workspace, sessionDir, flow,
    exec: async () => {
      const root = path.join(sessionDir, 'adapter-preflight');
      const dir = path.join(root, fs.readdirSync(root)[0]);
      assert.deepEqual(probes[0], ['--preflight', runtime.containerPath(path.join(dir, 'profile.json'))]);
      fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({versions: {probe: '1'}}));
      fs.writeFileSync(path.join(dir, 'admission-probe.json'), '{}');
      return {code: 0};
    },
  });
  assert.equal(record.passed, true, JSON.stringify(record.checks));
  assert.deepEqual(await inspectCheckpoints(workspace, 'Ubuntu', flow, job, 2, 'route'), []);
  assert.deepEqual(probes[1], ['--checkpoints', runtime.containerPath(job), '2', 'route']);
});
