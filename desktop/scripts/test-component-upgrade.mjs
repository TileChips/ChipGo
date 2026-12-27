// Run only with reviewed local builds. Installer trust is checked separately.
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {manifest, releaseSeries} from '../tooling/setup.mjs';
import {verifyInstallerToolchain} from './pack-toolchain.mjs';
import {compatibility, feed} from '../tooling/components.mjs';
import {fetchLocalApi, readConnection} from '../tooling/local.mjs';

const installationName = process.platform === 'darwin' ? 'ChipGO.app' : 'ChipGO';
const target = process.platform + '-' + process.arch;
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function installation(dir) {
  const mac = process.platform === 'darwin';
  const root = fs.realpathSync(dir);
  const resources = path.join(root, mac ? 'Contents/Resources' : 'resources');
  const channel = fs.existsSync(path.join(resources, 'eda-setup/private-collaborators.txt'))
    ? 'preview'
    : 'stable';
  const record = compatibility.verifyBundledSet(resources, {target, channel});
  const binary = mac
    ? 'Contents/MacOS/ChipGO'
    : process.platform === 'win32'
      ? 'ChipGO.exe'
      : 'chipgo';
  return {root, resources, record, binary};
}

// Seed only the signed catalog. Desktop still verifies it and checks its Docker images.
async function seedCatalog(build, profile) {
  const {entry, bytes} = await verifyInstallerToolchain(
    read(path.join(build.resources, 'eda-setup/toolchain-linux-x64.json')),
    {
      appVersion: releaseSeries.toolchainManifestVersion,
      target: 'linux-x64',
      publicKey: manifest.readStableSetupPublicKey(),
    },
  );
  const dir = path.join(
    profile,
    'eda-environment/releases',
    releaseSeries.toolchainVersion,
    'downloads',
  );
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, entry.sha256), bytes, {flag: 'wx'});
}

export function checkPair(before, after, component) {
  assert.ok(
    ['runtime', 'client', 'host', 'engine', 'core'].includes(component),
    'Unexpected component',
  );
  assert.equal(after.channel, before.channel);
  assert.equal(after.target, before.target);
  assert.ok(after.sequence > before.sequence, 'Expected a newer installation');
  assert.deepEqual(after.protocols, before.protocols);
  assert.deepEqual(feed.changedComponents(before.components, after.components), [component]);
}

async function request(profile, route, body) {
  const connection = readConnection(path.join(profile, 'dsh-home/eda-agent-api/connection.json'));
  const response = await fetchLocalApi(connection, route, {
    method: body ? 'POST' : 'GET',
    timeoutMs: 10000,
    headers: {'Content-Type': 'application/json', 'Idempotency-Key': randomUUID()},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw Error(route + ' HTTP ' + response.status);
  const result = await response.json();
  if (route === '/v1/health') assert.equal(result.hostPid, connection.connection.pid);
  return result;
}

// Match an in-place installation. Managed plugin links are bound to the
// installation path and must never follow a second, unapproved application.
function stage(build, root) {
  const dest = path.join(root, installationName);
  if (process.platform === 'darwin') {
    execFileSync('/bin/cp', ['-cR', build.root, dest]);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', dest]);
  } else {
    fs.cpSync(build.root, dest, {recursive: true, verbatimSymlinks: true});
  }
  return dest;
}

async function boot(build, root, sessionId, mode = 'start') {
  const {_electron} = await import('@playwright/test');
  const profile = path.join(root, 'profile');
  const env = {
    ...process.env,
    EDA_STUDIO_TEST_DATA: profile,
    DSH_HOME: path.join(profile, 'dsh-home'),
    CHIPGO_TEST_DISPLAY: 'secondary',
  };
  for (const name of [
    'EDA_WORKSPACE',
    'ELECTRON_RUN_AS_NODE',
    'EDA_TEST_EXE',
    'CHIPGO_COMPONENT_TRIAL',
  ])
    delete env[name];
  const started = performance.now();
  const log = path.join(profile, 'dsh-shell.log');
  const offset = fs.statSync(log, {throwIfNoEntry: false})?.size ?? 0;
  const app = await _electron.launch({
    executablePath: path.join(root, installationName, build.binary),
    cwd: root,
    env,
    args: mode === 'rollback' ? ['--rollback-components'] : [],
    timeout: 120000,
  });
  try {
    const actual = await app.evaluate(({app}) => ({
      packaged: app.isPackaged,
      profile: app.getPath('userData'),
    }));
    assert.ok(actual.packaged);
    assert.equal(fs.realpathSync(actual.profile), profile);
    const page = await app.firstWindow({timeout: 90000});
    let ready = false;
    while (performance.now() - started < 420000) {
      if (fs.existsSync(log) && fs.readFileSync(log).subarray(offset).includes('startup failed:'))
        throw Error('Desktop startup failed in ' + profile);
      const health = await request(profile, '/v1/health').catch(() => null);
      if (
        health?.apiVersion === 1 &&
        !health.componentTrial &&
        (mode === 'start' ||
          fs
            .readFileSync(log)
            .subarray(offset)
            .includes('Component trial healthy ' + build.record.id))
      ) {
        ready = true;
        break;
      }
      await delay(500);
    }
    assert.ok(ready, 'Timed out waiting for verified Host');
    const activation = read(path.join(profile, 'activation.json'));
    assert.equal(activation.active, build.record.id);
    assert.equal(activation.phase, 'idle');
    await page.locator('.eda-hero-brand').first().waitFor({state: 'attached', timeout: 60000});
    if (!sessionId) {
      const created = await request(profile, '/v1/sessions', {cwd: path.join(root, 'project')});
      sessionId = created.id;
      assert.ok(sessionId);
    }
    const history = await request(profile, '/v1/sessions?limit=200');
    assert.equal(history.sessions.filter((row) => row.id === sessionId).length, 1);
    return {id: build.record.id, sessionId, milliseconds: Math.round(performance.now() - started)};
  } finally {
    await app.close();
  }
}

export async function testUpgrade(baseline, candidate, component) {
  const before = installation(baseline);
  const after = candidate && installation(candidate);
  if (after) checkPair(before.record, after.record, component);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-pair-')));
  for (const name of ['project', 'profile']) fs.mkdirSync(path.join(root, name));
  try {
    await seedCatalog(before, path.join(root, 'profile'));
    const installed = stage(before, root);
    const saved = path.join(root, 'previous');
    const first = await boot(before, root);
    if (after) {
      fs.renameSync(installed, saved);
      stage(after, root);
    }
    const restart = await boot(after || before, root, first.sessionId, after ? 'upgrade' : 'start');
    if (after) {
      fs.renameSync(installed, path.join(root, 'candidate'));
      fs.renameSync(saved, installed);
    }
    const restored = after ? await boot(before, root, first.sessionId, 'rollback') : null;
    fs.rmSync(root, {recursive: true, force: true});
    const digests = (record) =>
      Object.fromEntries(
        Object.entries(record.components).map(([key, item]) => [key, item.sha256]),
      );
    return {
      target,
      component: component ?? 'restart',
      before: digests(before.record),
      after: after && digests(after.record),
      first,
      restart,
      restored,
    };
  } catch (error) {
    console.error('Isolated diagnostics in ' + root);
    throw error;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (![1, 3].includes(args.length)) throw Error('Expected baseline [candidate component]');
  console.log(JSON.stringify(await testUpgrade(...args), null, 2));
}
