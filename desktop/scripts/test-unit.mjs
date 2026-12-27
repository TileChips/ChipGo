// Keep model, Docker and PDK integration tests separate from the portable
// policy, results and lifecycle checks in default CI.
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {readdirSync, realpathSync, mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const target = process.argv[2] || 'unit';
if (!['unit', 'desktop', 'integration'].includes(target))
  throw new Error(`Unknown desktop test group: ${target}`);

const desktop = new URL('../', import.meta.url);
const integration = target === 'integration';
const files = readdirSync(new URL('tests/', desktop))
  .filter(
    (name) => name.endsWith('.test.js') && name.endsWith('.integration.test.js') === integration,
  )
  .sort()
  .map((name) => 'tests/' + name);
if (!files.length) throw new Error(`No Desktop tests for ${target}`);
if (target === 'unit') {
  for (const dir of [
    '../engine/tests/runner',
    '../plugins/dsh/agent/tests',
    '../plugins/dsh/workbench/tests',
  ]) {
    for (const file of readdirSync(new URL(dir + '/', desktop)).sort()) {
      if (/\.test\.[cm]js$/.test(file)) files.push(dir + '/' + file);
    }
  }
}
mkdirSync(new URL('.runtime/', desktop), {recursive: true});
const temp = realpathSync.native(tmpdir());
// Integration tests must exercise the same host/worker split as Desktop.
// Inspect a running Docker engine only. Never trigger setup or pull an image.
const env = {...process.env, TEMP: temp, TMP: temp, TMPDIR: temp};
if (integration) {
  const {existingDocker} = await import('../tooling/local.mjs');
  try {
    Object.assign(env, await existingDocker(fileURLToPath(new URL('../', desktop))));
  } catch (error) {
    if (env.EDA_STUDIO_REQUIRE_DOCKER_TESTS === '1' || env.CHIPGO_RUNTIME_MANIFEST) throw error;
    console.warn('Docker tests unavailable:', error.message);
  }
}
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: fileURLToPath(desktop),
  stdio: 'inherit',
  env,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
