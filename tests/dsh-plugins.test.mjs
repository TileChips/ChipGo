import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {build} from 'esbuild';

test('all products use one canonical conversation identity', async () => {
  const {sessionIdentity, sameSessionId} = await import('../plugins/dsh/shared/session-id.cjs');
  assert.equal(sessionIdentity(' SESSION-AbCd1234 '), 'abcd1234');
  assert.equal(sessionIdentity(1234), '');
  assert.equal(sameSessionId('', ''), false);
  assert.equal(sameSessionId('session-AbCd1234', 'abcd1234'), true);
});

const root = resolve(import.meta.dirname, '..');
const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

test('Agent and Workbench import no Desktop implementation or assets', async () => {
  const entryPoints = ['agent/src', 'workbench/src', 'shared'].flatMap((dir) => {
    const base = 'plugins/dsh/' + dir;
    return readdirSync(resolve(root, base), {recursive: true})
      .filter((file) => /\.[mc]?jsx?$/.test(file))
      .map((file) => base + '/' + file);
  });
  const {metafile} = await build({
    absWorkingDir: root,
    entryPoints,
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'out',
    entryNames: '[dir]/[name]-[hash]',
    platform: 'node',
    format: 'esm',
    packages: 'external',
    loader: {'.css': 'text', '.svg': 'dataurl'},
    logLevel: 'silent',
  });
  for (const file of Object.keys(metafile.inputs)) {
    assert.doesNotMatch(file, /^desktop\//);
    if (file.startsWith('plugins/')) {
      assert.doesNotMatch(
        readFileSync(resolve(root, file), 'utf8'),
        /(?:\.\.\/desktop\/|desktop\/(?:src|assets|builtin-skills|harness)\/)/,
        file,
      );
    }
  }
});

test('Workbench public release data stays consistent with the managed build', () => {
  const shared = read('plugins/dsh/shared/release.json');
  assert.equal(shared.publicRelease, read('desktop/harness/repositories.json').publicRelease);
  assert.equal(shared.schemaVersion, read('desktop/src/runtime/release-series.json').schemaVersion);
});

test('community Host starts without native privileges and rejects unknown contract versions', async () => {
  const {default: services} = await import('../plugins/dsh/agent/src/host-services.cjs');
  const host = services.getHost();
  assert.equal(host.kind, 'community');
  assert.equal(host.bootstrap, undefined);
  assert.equal(host.sessionStore, undefined);
  assert.equal(host.startApi, undefined);
  assert.throws(() => services.installHost({api: 0}), /Host API/);
  assert.throws(() => services.installHost({api: 1, kind: 'desktop'}), /incomplete/i);
  assert.equal(services.getHost(), host);
});

test('community gate requires the declared CLI version before loading Host modules', async () => {
  const {checkCompatibility} = await import('../plugins/dsh/check-compatibility.mjs');
  const {dsh} = read('plugins/dsh/compatibility.json');
  assert.equal(
    checkCompatibility(() => ({version: dsh})),
    dsh,
  );
  assert.throws(() => checkCompatibility(() => ({version: '0.0.0'})), /0\.0\.0/);
  assert.throws(
    () =>
      checkCompatibility(() => {
        throw Error('not installed');
      }),
    /@deepseek-ai\/dsh/,
  );
});
