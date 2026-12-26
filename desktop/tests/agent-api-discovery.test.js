const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {writePointer} = require('../dsh-shell/data-dir.cjs');

const run = promisify(execFile);
const cli = path.join(__dirname, '../scripts/agent-api.mjs');

test('global and session checks share the desktop deadline without changing reads or cancellation', async t => {
  const {fetchLocalApi} = require('../dsh-shell/api-connection.cjs');
  const selected = {url: new URL('http://127.0.0.1:8080')};
  t.mock.method(globalThis, 'fetch', async (_, {signal}) => signal);
  t.mock.method(AbortSignal, 'timeout', ms => ms);
  const route = '/v1/ui/environment-check';
  const scoped = route + '?sessionId=active';
  const options = {method: 'POST', timeoutMs: 30_000};
  assert.equal(await fetchLocalApi(selected, route, options), 360_000);
  assert.equal(await fetchLocalApi(selected, scoped, options), 360_000);
  assert.equal(await fetchLocalApi(selected, scoped, {timeoutMs: 10_000}), 10_000);
  assert.equal(await fetchLocalApi(selected, '/v1/health', options), options.timeoutMs);
  const signal = AbortSignal.abort();
  assert.equal(await fetchLocalApi(selected, route, {...options, signal}), signal);
});

test('native clients bind credentials and requests to the discovered local API', async t => {
  const {readConnection, fetchLocalApi} = require('../dsh-shell/api-connection.cjs');
  const root = fixture(t);
  const file = path.join(root, 'connection.json');
  const record = {apiVersion: 1, pid: 1, url: 'https://example.invalid', tokenFile: 'unused'};
  fs.writeFileSync(file, JSON.stringify(record));
  assert.throws(() => readConnection(file), /local API discovery/);
  fs.writeFileSync(path.join(root, 'token'), 'local-test-value');
  record.url = 'http://127.0.0.1:8080';
  fs.writeFileSync(file, JSON.stringify(record));
  const selected = readConnection(file);
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => ({url, options}));
  assert.throws(() => fetchLocalApi(selected, 'https://example.invalid/v1/health'), /local Agent API route/);
  assert.equal(mock.mock.callCount(), 0);
  const {url, options} = await fetchLocalApi(selected, '/v1/health');
  assert.equal(url.origin, record.url);
  assert.equal(options.headers.Authorization, 'Bearer local-test-value');
  assert.equal(options.redirect, 'error');
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-discovery-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

async function host(t, profile, pid, hostPid = pid, acceptToken = true) {
  const server = http.createServer((request, response) => {
    if (!acceptToken || request.headers.authorization !== 'Bearer fixture-token') {
      response.writeHead(401).end();
    } else {
      response.writeHead(200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({apiVersion: 1, hostPid}));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const directory = path.join(profile, 'dsh-home', 'eda-agent-api');
  const file = path.join(directory, 'connection.json');
  fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(path.join(directory, 'token'), 'fixture-token\n');
  fs.writeFileSync(file, JSON.stringify({apiVersion: 1, pid, url: 'http://127.0.0.1:' + server.address().port}));
  return file;
}

test('startup checks its own Host and allows one slow health response without replay', async t => {
  const {checkHostConnection} = require('../dsh-shell/api-connection.cjs');
  const file = await host(t, fixture(t), process.pid);
  const send = globalThis.fetch;
  const probe = t.mock.method(globalThis, 'fetch', async (url, options) => {
    await new Promise(resolve => setTimeout(resolve, 1100));
    return send(url, options);
  });
  assert.equal(await checkHostConnection(file, {pid: process.pid + 1}), null);
  assert.equal(probe.mock.callCount(), 0);
  const selected = await checkHostConnection(file, {pid: process.pid});
  assert.equal(selected.connection.pid, process.pid);
  assert.equal(probe.mock.callCount(), 1);
});

test('discovery checks only the selected data root and its explicit pointer without registered installs', async t => {
  const {discoveryFiles} = await import('../scripts/agent-api-discovery.mjs');
  const root = fixture(t);
  const base = path.join(root, 'default');
  const profile = path.join(root, 'selected');
  writePointer(base, profile);
  const {files} = discoveryFiles({defaultRoot: base, env: {}, installDirectories: []});
  assert.deepEqual(files, [profile, base].map(dir => path.join(dir, 'dsh-home', 'eda-agent-api', 'connection.json')));
});

test('source and installed APIs require an explicit target when both are live', async t => {
  const {discoverConnection} = await import('../scripts/agent-api-discovery.mjs');
  const root = fixture(t);
  const defaultRoot = path.join(root, 'installed');
  const sourceRoot = path.join(root, 'source');
  const options = {defaultRoot, sourceRoot, env: {}, installDirectories: []};
  const source = await host(t, sourceRoot, 301);
  assert.equal((await discoverConnection(options)).connection.pid, 301);
  const installed = await host(t, defaultRoot, 302);
  await assert.rejects(discoverConnection(options), /Multiple ChipGO Hosts/);
  assert.equal((await discoverConnection({...options, connection: source})).connection.pid, 301);
  assert.equal((await discoverConnection({...options, connection: installed})).connection.pid, 302);
});

test('discovers relocated profiles and a registered Windows installation without a pointer', async t => {
  const {discoverConnection, windowsInstallDirectories} = await import('../scripts/agent-api-discovery.mjs');
  const root = fixture(t);
  const base = path.join(root, 'default');
  const profile = path.join(root, 'relocated');
  const install = path.join(root, 'installed');
  const portable = path.join(install, 'user-data');
  const expected = await host(t, profile, 100);
  writePointer(base, profile);
  await host(t, base, 101, 102);
  assert.equal((await discoverConnection({defaultRoot: base, env: {}, installDirectories: []})).file, fs.realpathSync(expected));

  const registered = windowsInstallDirectories((command, args) => {
    assert.equal(path.win32.basename(command), 'powershell.exe');
    const script = Buffer.from(args[3], 'base64').toString('utf16le');
    assert.match(script, /GetValue\('InstallLocation'\)/);
    assert.match(script, /Uninstall\\[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/);
    return JSON.stringify(['Q:\\ChipGO 测试应用', 'relative-dir', 'Q:\\ChipGO 测试应用']);
  }, {SystemRoot: 'Q:\\Windows'});
  assert.deepEqual(registered, ['Q:\\ChipGO 测试应用']);
  const installed = await host(t, portable, 103);
  const fresh = path.join(root, 'fresh');
  assert.equal((await discoverConnection({defaultRoot: fresh, env: {}, installDirectories: [install]})).file, fs.realpathSync(installed));
});

test('ignores dead and unauthorized discovery records and refuses ambiguous healthy instances', async t => {
  const {discoverConnection} = await import('../scripts/agent-api-discovery.mjs');
  const root = fixture(t);
  const defaultRoot = path.join(root, 'default');
  const profile = path.join(root, 'relocated');
  const install = path.join(root, 'installed');
  writePointer(defaultRoot, profile);
  await host(t, defaultRoot, 201, 201, false);
  const options = {defaultRoot, env: {}, installDirectories: [install]};
  await assert.rejects(discoverConnection(options), /No ready ChipGO Host/);
  const first = await host(t, profile, 202);
  const second = await host(t, path.join(install, 'user-data'), 203);
  await assert.rejects(discoverConnection(options), error =>
    /Multiple ChipGO Hosts/.test(error.message) && error.message.includes(first) && error.message.includes(second));
  assert.equal((await discoverConnection({...options, connection: second})).connection.pid, 203);
  assert.equal((await discoverConnection({...options, env: {DSH_HOME: path.join(profile, 'dsh-home')}})).connection.pid, 202);
  const env = {...process.env, EDA_STUDIO_TEST_DATA: profile};
  delete env.DSH_HOME;
  const {stdout} = await run(process.execPath, [cli], {env});
  assert.equal(JSON.parse(stdout).hostPid, 202);
});
