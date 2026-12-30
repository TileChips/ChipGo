'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {spawnSync} = require('node:child_process');
const {latestRelease} = require('../src/update-release.cjs');
const {updateReceiptStore} = require('../src/update-receipt.cjs');
const {launchMacInstaller} = require('../src/update-launcher.cjs');
const repository = 'TileChips/ChipGO';
const base = 'https://github.com/' + repository + '/releases';
const api = 'https://api.github.com/repos/' + repository + '/releases/latest';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-test-updates-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 4}));
  return dir;
}

function attachUrl(response, url) {
  return Object.defineProperty(response, 'url', {value: url});
}

function releaseFixture(t, version = '0.1.1') {
  const bytes = Buffer.from('Synthetic signed package for download verification');
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  const integrity = require('../src/update-integrity.cjs');
  t.mock.method(integrity, 'installerPublicKey', () => publicKey);
  const suffixes = {
    'windows-x64': 'windows-x64-online.exe',
    'linux-x64': 'linux-x64-online.deb',
    'macos-arm64': 'macOS-arm64.dmg',
  };
  const assets = Object.values(suffixes).map((suffix) => ({
    name: 'ChipGO-' + version + '-' + suffix,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }));
  const payload = {
    version,
    channel: 'public',
    schemaVersion: 3,
    targets: Object.keys(suffixes),
    modes: ['online'],
    assets,
  };
  const signature = crypto
    .sign(null, Buffer.from(JSON.stringify(payload)), privateKey)
    .toString('base64');
  const manifest = Buffer.from(JSON.stringify({...payload, signature}));
  const tag = 'v' + version;
  const notes = '## English\nA faster start.\n## 中文\n启动更快。';
  const raw = {
    html_url: base + '/tag/' + tag,
    tag_name: tag,
    body:
      notes +
      '\n<!-- chipgo-release-schema:3 -->\n<!-- chipgo-integrity:' +
      manifest.toString('base64') +
      ' -->',
    assets: assets.map((asset) => ({
      ...asset,
      browser_download_url: base + '/download/' + tag + '/' + asset.name,
    })),
  };
  const html =
    '<div data-test-selector="body-content"><h2>English</h2><p>A faster start.</p><h2>中文</h2>' +
    '<p>启动更快。</p><a href="?chipgo-receipt=' +
    manifest.toString('base64url') +
    '#verify-downloads">Verify</a></div>';
  return {raw, html, bytes, version};
}

function register(dir, version, overrides = {}) {
  const handlers = {};
  const {registerUpdates} = require('../src/ipc/updates.cjs');
  registerUpdates({
    app: {isPackaged: true, getPath: () => dir},
    appVersion: () => version,
    userData: dir,
    handle: (key, action) => {
      handlers[key.replace('eda-desktop:', '')] = action;
    },
    releaseApiOverride: () => undefined,
    releaseRepository: repository,
    distribution: {channel: 'public'},
    state: {},
    uiText: (_, en) => en,
    log: () => {},
    ...overrides,
  });
  return handlers;
}

test('rate-limited public release checks preserve signed assets and localized notes', async (t) => {
  const {raw, html} = releaseFixture(t);
  const calls = [];
  let page = html;
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return url === api
      ? new Response('rate limit', {status: 403})
      : attachUrl(new Response(page), raw.html_url);
  });
  const handlers = register(fixture(t), '0.1.0');
  const result = await handlers['check-update']();
  assert.deepEqual(calls, [api, base + '/latest']);
  assert.equal(result.integrityError, null);
  assert.equal(result.newer, true);
  assert.match(result.release.notesZh, /启动更快/);
  assert.match(result.release.notesEn, /A faster start/);
  for (const platform of ['windows', 'linux', 'macos'])
    assert.ok(result.release.assets[platform][0].integrity);
  const encoded = /chipgo-receipt=([\w-]+)/.exec(page)[1];
  const forged = JSON.parse(Buffer.from(encoded, 'base64url'));
  forged.assets[0].size++;
  page = page.replace(encoded, Buffer.from(JSON.stringify(forged)).toString('base64url'));
  const rejected = await handlers['check-update']();
  assert.match(rejected.integrityError, /signature/i);
  assert.equal(rejected.release.assets.hasInstallers, false);
});

test('private repositories and custom mirrors never fall back to the public release', async () => {
  for (const [url, channel] of [
    [api, 'private'],
    ['http://127.0.0.1:8100/latest', 'public'],
  ]) {
    let count = 0;
    await assert.rejects(
      latestRelease(url, repository, channel, async () => {
        count++;
        return new Response('', {status: 429});
      }),
      /429/,
    );
    assert.equal(count, 1);
  }
  await assert.rejects(
    latestRelease(api, repository, 'public', async (url) =>
      url === api
        ? new Response('', {status: 403})
        : attachUrl(new Response(''), base + '/tag/v0.3.0-rc'),
    ),
    /Unexpected/,
  );
});

test('a completed update survives offline reload and shows once, never on rollback or failed installation', async (t) => {
  const dir = fixture(t);
  const store = updateReceiptStore(dir, repository, () => '0.1.0');
  store.save('0.1.1', {
    version: '0.1.1',
    notes: 'Hello',
    notesZh: '更新摘要',
    notesEn: 'New features',
    secret: 'ignored',
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('receipts must work offline'));
  const read = (version) => register(dir, version)['update-receipt']();
  assert.equal((await read('0.1.0')).receipt, null);
  assert.equal((await read('0.1.2')).receipt, null);
  assert.deepEqual((await read('0.1.1')).receipt, {
    version: '0.1.1',
    previousVersion: '0.1.0',
    notes: 'Hello',
    notesZh: '更新摘要',
    notesEn: 'New features',
    url: base + '/tag/v0.1.1',
  });
  const ack = register(dir, '0.1.1')['acknowledge-update'];
  assert.equal(ack(null, '0.1.0').ok, false);
  assert.equal((await read('0.1.1')).receipt.notes, 'Hello');
  assert.equal(ack(null, '0.1.1').ok, true);
  assert.equal((await read('0.1.1')).receipt, null);
  store.save('0.1.0');
  assert.equal((await read('0.1.0')).receipt, null);
  store.save('0.0.9');
  assert.equal((await read('0.0.9')).receipt, null);
});

test('Windows cleanup removes only the exact downloaded installer, never unrelated files', async (t) => {
  const dir = fixture(t);
  const download = fs.mkdtempSync(path.join(dir, 'chipgo-update-'));
  const exe = path.join(download, 'ChipGO-0.1.1-windows-x64-online.exe');
  const data = path.join(download, 'user.txt');
  fs.writeFileSync(exe, 'installer');
  fs.writeFileSync(data, 'keep');
  let version = '0.1.0';
  const store = updateReceiptStore(dir, repository, () => version);
  store.save('0.1.1', null, download);
  version = '0.1.1';
  await assert.rejects(store.removeInstaller(dir, version), /ENOTEMPTY|EEXIST|EPERM/);
  assert.equal(fs.existsSync(exe), false);
  assert.equal(fs.readFileSync(data, 'utf8'), 'keep');
  fs.unlinkSync(data);
  await store.removeInstaller(dir, version);
  assert.equal(fs.existsSync(download), false);
});

test(
  'Mac preflight stages a verified bundle and restores the original on Launch Services failure',
  {skip: process.platform === 'win32'},
  async (t) => {
    const root = fixture(t);
    const target = path.join(root, "ChipGO user's copy.app");
    const executable = path.join(target, 'Contents', 'MacOS', 'ChipGO');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'version'), 'old');
    for (const failure of ['signature', 'open', null]) {
      const directory = fs.mkdtempSync(path.join(root, 'download-'));
      let script;
      const run = async (command, args) => {
        if (command.endsWith('/hdiutil') && args[0] === 'attach')
          fs.mkdirSync(path.join(directory, 'image', 'ChipGO.app'));
        if (command.endsWith('/PlistBuddy'))
          return {stdout: args[1].endsWith('Identifier') ? 'org.agenticeda.studio' : '0.1.1'};
        if (command.endsWith('/ditto')) {
          fs.mkdirSync(args[1]);
          fs.writeFileSync(path.join(args[1], 'version'), 'new');
        }
        if (command.endsWith('/codesign') && failure === 'signature') throw Error('signature');
      };
      const spawnImpl = (file, args) => {
        assert.equal(file, '/bin/sh');
        script = args;
        const child = new EventEmitter();
        child.unref = () => {};
        queueMicrotask(() => child.emit('spawn'));
        return child;
      };
      const launch = launchMacInstaller(
        {file: path.join(directory, 'ChipGO.dmg'), extension: '.dmg', version: '0.1.1', directory},
        {executable, run, spawnImpl},
      );
      if (failure === 'signature') {
        await assert.rejects(launch, /signature/);
        assert.equal(script, undefined);
      } else {
        await launch;
        assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), 'old');
        // Exercise the actual swap script without launching any desktop app.
        script[1] = script[1].replaceAll(
          '/usr/bin/open',
          failure ? '/usr/bin/false' : '/usr/bin/true',
        );
        script[script.length - 1] = '2147483647';
        const result = spawnSync('/bin/sh', script, {timeout: 5000});
        assert.equal(result.status, failure ? 1 : 0, result.stderr.toString());
      }
      assert.equal(fs.readFileSync(path.join(target, 'version'), 'utf8'), failure ? 'old' : 'new');
      assert.equal(
        fs.readdirSync(root).some((name) => name.startsWith('.chipgo-update-')),
        false,
      );
    }
  },
);

test('real signed download, integrity failure, retry, launch handoff, restart and offline acknowledgement', async (t) => {
  const platform = {win32: 'windows', darwin: 'macos', linux: 'linux'}[process.platform];
  const {raw, bytes, version} = releaseFixture(t);
  const dir = fixture(t);
  const url = 'http://127.0.0.1:8200/';
  const state = {
    host: {url},
    win: {
      isDestroyed: () => false,
      webContents: {
        getURL: () => url,
        isDestroyed: () => false,
        executeJavaScript: async () => [],
        send: (event, payload) => {
          assert.equal(event, 'eda-desktop:update-progress');
          progress.push(payload);
        },
      },
    },
  };
  const progress = [];
  const previousTestDir = process.env.EDA_STUDIO_TEST_DATA;
  delete process.env.EDA_STUDIO_TEST_DATA;
  t.after(() => {
    if (previousTestDir !== undefined) process.env.EDA_STUDIO_TEST_DATA = previousTestDir;
  });
  let launched = 0,
    quitting = false,
    badHash = true,
    failLaunch = true;
  const cdn = 'https://release-assets.githubusercontent.com/asset';
  let redirect = 'https://untrusted.invalid/installer';
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (String(input) === api) return Response.json(raw);
    if (String(input).startsWith(base + '/download/v' + version + '/')) {
      assert.equal(options.redirect, 'manual');
      return Response.redirect(redirect);
    }
    assert.equal(String(input), cdn);
    const contents = Buffer.from(bytes);
    if (badHash) contents[0] = 0;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(contents.subarray(0, 10));
        controller.enqueue(contents.subarray(10));
        controller.close();
      },
    });
    return attachUrl(new Response(stream), String(input));
  });
  // Only replace the final OS handoff. The signed manifest, network stream,
  // writing, progress, size/hash checks and version gate are production code.
  t.mock.method(require('../src/update-launcher.cjs'), 'launchInstaller', async (download) => {
    launched++;
    assert.deepEqual(fs.readFileSync(download.file), bytes);
    if (failLaunch) throw Error('installer unavailable');
  });
  const handlers = register(dir, '0.1.0', {
    state,
    beginQuit: () => {
      quitting = true;
    },
    app: {isPackaged: true, getPath: () => dir, quit: () => {}},
  });
  const checked = await handlers['check-update']();
  const asset = {...checked.release.assets[platform][0], version};
  if (asset.arch !== process.arch) return t.skip('No corresponding release target');
  const install = (value) => handlers['install-update'](null, value);
  state.maintenance = 'uninstall';
  assert.equal((await install(asset)).code, 'update-in-progress');
  assert.equal(state.maintenance, 'uninstall');
  state.maintenance = null;
  assert.match((await install(asset)).message, /untrusted host/);
  redirect = cdn;
  const first = install(asset);
  assert.equal((await install(asset)).code, 'update-in-progress');
  assert.equal((await first).code, 'update-download-failed');
  assert.equal(launched, 0);
  assert.equal(quitting, false);
  badHash = false;
  state.componentSet = {};
  assert.equal((await install(asset)).code, 'update-busy');
  assert.equal(launched, 0);
  state.componentSet = null;
  assert.equal((await install(asset)).code, 'update-install-failed');
  assert.equal(fs.existsSync(path.join(dir, 'dsh-home', 'chipgo-update-drafts.json')), false);
  assert.equal(quitting, false);
  assert.equal((await register(dir, version)['update-receipt']()).receipt, null);
  failLaunch = false;
  progress.length = 0;
  assert.deepEqual(await install(asset), {ok: true, restarting: true});
  assert.equal(launched, 2);
  assert.equal(quitting, true);
  assert.deepEqual(
    [...new Set(progress.map((p) => p.phase))],
    ['downloading', 'verifying', 'installing', 'restarting'],
  );
  assert.equal(progress[0].received, 0);
  assert.equal(progress.at(-1).received, bytes.length);
  assert.ok(progress.every((p) => p.total === bytes.length && p.version === version));
  const updated = register(dir, version);
  const receipt = (await updated['update-receipt']()).receipt;
  assert.match(receipt.notesZh, /启动更快/);
  assert.equal(updated['acknowledge-update'](null, version).ok, true);
  assert.equal((await updated['update-receipt']()).receipt, null);
});

test('the shared maintenance gate refuses live jobs or a changed Host and resumes the original Host', async (t) => {
  const {freezeHost, resumeHost} = require('../src/runtime/maintenance.cjs');
  const userData = fixture(t);
  const file = path.join(userData, 'connection.json');
  fs.writeFileSync(
    file,
    JSON.stringify({apiVersion: 1, pid: process.pid, url: 'http://127.0.0.1:8501/'}),
  );
  fs.writeFileSync(path.join(userData, 'token'), 'local-fixture-token');
  const messages = [];
  const host = {
    proc: {pid: process.pid},
    componentControl: async (...args) => {
      messages.push(args);
    },
  };
  const state = {host};
  const ctx = {state, apiDiscoveryFile: () => file, userData};
  const freeze = {host, id: crypto.randomUUID()};
  let active = 1;
  t.mock.method(globalThis, 'fetch', async () => {
    if (active === -1) state.host = {};
    return Response.json({
      apiVersion: 1,
      hostPid: process.pid,
      activeOperations: Math.max(active, 0),
      componentTrial: true,
    });
  });
  for (const jobs of [1, 0, -1]) {
    active = jobs;
    assert.equal(await freezeHost(ctx, freeze), jobs === 0);
    await resumeHost(freeze, assert.fail);
    assert.deepEqual(messages.splice(0), [
      ['component-freeze', 'component-frozen', freeze.id],
      ['component-resume', 'component-resumed', freeze.id],
    ]);
  }
});
