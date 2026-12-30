const {test} = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../plugins/dsh/workbench/src/update-core.mjs');

/** Minimal localStorage stand-in; the update code must never depend on a real DOM. */
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const HOUR = 60 * 60 * 1000;

const releasePayload = overrides => ({
  tag_name: 'v1.4.0',
  html_url: 'https://github.com/TileChips/ChipGO/releases/tag/v1.4.0',
  body: '## 更新摘要\n- 修复更新检查\n- 新增弹窗',
  draft: false,
  prerelease: false,
  published_at: '2026-01-02T03:04:05Z',
  assets: [
    {name: 'ChipGO-1.4.0.exe', browser_download_url: 'https://example.test/ChipGO-1.4.0.exe', size: 104857600},
    {name: 'ChipGO-1.4.0.exe.blockmap', browser_download_url: 'https://example.test/ChipGO-1.4.0.exe.blockmap', size: 2048},
    {name: 'ChipGO-1.4.0-macOS-arm64.dmg', browser_download_url: 'https://example.test/mac-arm64.dmg', size: 125829120},
    {name: 'ChipGO-1.4.0-macOS-arm64.zip', browser_download_url: 'https://example.test/mac-arm64.zip', size: 120000000},
    {name: 'ChipGO-1.4.0-macOS-x64.dmg', browser_download_url: 'https://example.test/mac-x64.dmg', size: 130000000},
  ],
  ...overrides,
});

test('update notice compares stable release versions without false positives', async () => {
  const {versionParts, isNewerVersion, versionLabel} = await load();
  assert.deepEqual(versionParts('v0.18.4'), [0, 18, 4]);
  assert.deepEqual(versionParts('1.2'), [1, 2, 0]);
  assert.equal(isNewerVersion('v0.18.5', '0.18.4'), true);
  assert.equal(isNewerVersion('0.18.4', 'v0.18.4'), false);
  assert.equal(isNewerVersion('0.18.3', '0.18.4'), false);
  assert.equal(isNewerVersion('preview', '0.18.4'), false);
  assert.equal(isNewerVersion('v1.9.5', '1.9.5-beta.1'), true);
  assert.equal(isNewerVersion('v1.9.5-beta.2', '1.9.5-beta.1'), false);
  assert.equal(versionLabel('v1.4.0'), '1.4.0');
  assert.equal(versionLabel('1.4.0'), '1.4.0');
});

test('release JSON parsing keeps stable releases and rejects unusable payloads', async () => {
  const {parseRelease, DEFAULT_RELEASE_API, normalizeReleaseApi} = await load();
  const release = parseRelease(releasePayload());
  assert.equal(release.tag, 'v1.4.0');
  assert.equal(release.version, '1.4.0');
  assert.equal(release.url, 'https://github.com/TileChips/ChipGO/releases/tag/v1.4.0');
  assert.match(release.notes, /修复更新检查/);
  assert.equal(release.publishedAt, '2026-01-02T03:04:05Z');
  assert.equal(release.assets.hasInstallers, true);
  assert.equal(release.assets.windows.length, 1);
  assert.equal(release.assets.macos.length, 2);

  assert.equal(parseRelease(null), null);
  assert.equal(parseRelease('not-json'), null);
  assert.equal(parseRelease(releasePayload({tag_name: ''})), null);
  assert.equal(parseRelease(releasePayload({tag_name: 'nightly'})), null);
  assert.equal(parseRelease(releasePayload({draft: true})), null);
  assert.equal(parseRelease(releasePayload({prerelease: true})), null);
  // The release page must be a real http(s) URL; the prompt links to it.
  assert.equal(parseRelease(releasePayload({html_url: 'javascript:alert(1)'})), null);

  assert.equal(DEFAULT_RELEASE_API, 'https://api.github.com/repos/TileChips/ChipGO/releases/latest');
  assert.equal(normalizeReleaseApi(undefined), DEFAULT_RELEASE_API);
  assert.equal(normalizeReleaseApi('  '), DEFAULT_RELEASE_API);
  assert.equal(normalizeReleaseApi('ftp://mirror.test/latest'), DEFAULT_RELEASE_API);
  assert.equal(normalizeReleaseApi('https://mirror.test/releases/latest'), 'https://mirror.test/releases/latest');
  assert.equal(normalizeReleaseApi('http://127.0.0.1:8080/latest'), 'http://127.0.0.1:8080/latest');
});

test('release notes excerpt is bounded and normalized', async () => {
  const {releaseNotesExcerpt, NOTES_EXCERPT_LIMIT} = await load();
  assert.equal(releaseNotesExcerpt(''), '');
  assert.equal(releaseNotesExcerpt(null), '');
  assert.equal(releaseNotesExcerpt('a\r\nb'), 'a\nb');
  const long = 'x'.repeat(NOTES_EXCERPT_LIMIT + 50);
  const excerpt = releaseNotesExcerpt(long);
  assert.equal(excerpt.endsWith('…'), true);
  assert.equal(excerpt.length, NOTES_EXCERPT_LIMIT + 1);
  assert.equal(releaseNotesExcerpt(long, 10).length, 11);
  // Markdown markers never leak into the plain-text prompt and the redundant version
  // banner of a GitHub release body is dropped.
  assert.equal(releaseNotesExcerpt('## 更新摘要\n- 修复 A\n- 新增 B'), '更新摘要\n• 修复 A\n• 新增 B');
  assert.equal(releaseNotesExcerpt('## EDA-Agent v0.18.18\n\n- 修复 A'), '• 修复 A');
});

test('bilingual summaries are selected before truncation and exclude metadata and download tables', async () => {
  const {parseRelease,localizedNotes,NOTES_EXCERPT_LIMIT}=await load();
  const body=[
    'Initial release · 首次发布','## English','- **First change** for [the editor](https://example.test).',
    'x'.repeat(2000),'## 中文','- **改进** `RTL` 导入。','- 查看[说明](https://example.test)。',
    '## Downloads / 安装包','| platform | binary |','<!-- chipgo-integrity:YXNkZg== -->',
  ].join('\r\n');
  const release=parseRelease(releasePayload({body}));
  assert.equal(localizedNotes(release,'zh'),'• 改进 RTL 导入。\n• 查看说明。');
  assert.equal(localizedNotes(release,'en').length,NOTES_EXCERPT_LIMIT+1);
  assert.match(release.notesEn,/^• First change for the editor\./);
  assert.equal(localizedNotes(parseRelease(releasePayload({body:'单语言说明'})),'en'),'单语言说明');
  const reverse=parseRelease(releasePayload({body:'## 更新日志（中文）\n修复\n## Changelog (English)\nFix'}));
  assert.equal(reverse.notesEn,'Fix');
  assert.equal(reverse.notesZh,'修复');
});

test('installer selection offers the Windows exe and prefers per-architecture macOS dmg', async () => {
  const {pickReleaseAssets} = await load();
  const assets = releasePayload().assets;
  const picked = pickReleaseAssets(assets);
  assert.equal(picked.hasInstallers, true);
  assert.deepEqual(picked.windows.map(asset => asset.name), ['ChipGO-1.4.0.exe']);
  assert.equal(picked.windows[0].kind, 'exe');
  // Both architecture builds stay visible; dmg wins over the zip for the same arch.
  assert.deepEqual(picked.macos.map(asset => asset.arch), ['arm64', 'x64']);
  assert.deepEqual(picked.macos.map(asset => asset.kind), ['dmg', 'dmg']);
  assert.match(picked.macos[1].url, /mac-x64\.dmg$/);

  // A zip-only architecture falls back to the portable archive.
  const zipOnly = pickReleaseAssets([
    {name: 'ChipGO-1.4.0-macOS-x64.zip', browser_download_url: 'https://example.test/x64.zip', size: 1},
  ]);
  assert.deepEqual(zipOnly.macos.map(asset => asset.kind), ['zip']);
  assert.equal(zipOnly.windows.length, 0);

  // Unsafe or unrelated assets are ignored without failing the check.
  const filtered = pickReleaseAssets([
    {name: 'Other-1.4.0.exe', browser_download_url: 'https://example.test/other.exe', size: 10},
    {name: 'Other-1.4.0-macOS-arm64.dmg', browser_download_url: 'https://example.test/other.dmg', size: 10},
    {name: 'notes.md', browser_download_url: 'https://example.test/notes.md', size: 10},
    {name: 'evil.exe', browser_download_url: 'javascript:alert(1)', size: 10},
  ]);
  assert.deepEqual(filtered, {windows: [], linux: [], macos: [], hasInstallers: false});
});

test('a release without installer assets degrades to the release notes', async () => {
  const {parseRelease, isNewerVersion} = await load();
  const release = parseRelease(releasePayload({assets: []}));
  assert.ok(release);
  assert.equal(isNewerVersion(release.tag, '1.3.9'), true);
  assert.equal(release.assets.hasInstallers, false);
  assert.deepEqual(release.assets.windows, []);
  assert.deepEqual(release.assets.macos, []);
  // Missing assets is not a missing release: the prompt still renders, without
  // download rows, and the notes/link remain the fallback path.
  assert.notEqual(parseRelease(releasePayload({assets: undefined})), null);
});

test('dismissed versions stay quiet for 24 hours and new versions prompt again', async () => {
  const {REMIND_INTERVAL_MS, UPDATE_DISMISS_KEY, readDismissal, shouldPrompt, writeDismissal} = await load();
  assert.equal(REMIND_INTERVAL_MS, 24 * HOUR);

  const now = Date.UTC(2026, 10, 1, 12, 0, 0);
  const storage = memoryStorage();
  assert.equal(readDismissal(storage), null);
  assert.equal(shouldPrompt('v1.4.0', null, now), true);

  const record = writeDismissal(storage, 'v1.4.0', now);
  assert.deepEqual(record, {version: 'v1.4.0', at: now});
  assert.deepEqual(readDismissal(storage), record);
  assert.deepEqual(JSON.parse(storage.values.get(UPDATE_DISMISS_KEY)), record);

  assert.equal(shouldPrompt('v1.4.0', record, now + HOUR), false);
  assert.equal(shouldPrompt('v1.4.0', record, now + REMIND_INTERVAL_MS - 1), false);
  assert.equal(shouldPrompt('v1.4.0', record, now + REMIND_INTERVAL_MS), true);
  // `v1.4.0` and `1.4.0` are the same release, so the dismissal still applies.
  assert.equal(shouldPrompt('1.4.0', {...record, version: 'v1.4.0'}, now + HOUR), false);
  // A newer Release always prompts, even inside the reminder window.
  assert.equal(shouldPrompt('v1.5.0', record, now + HOUR), true);

  // Corrupt, unavailable or partial storage must behave as "never dismissed".
  assert.equal(readDismissal(memoryStorage({'eda-client:update-dismissed': '{oops'})), null);
  assert.equal(readDismissal(memoryStorage({'eda-client:update-dismissed': JSON.stringify({at: now})})), null);
  assert.equal(readDismissal(null), null);
  // Writing without storage still returns the decision record but never throws.
  assert.equal(writeDismissal(null, 'v1.4.0').version, 'v1.4.0');
  assert.equal(writeDismissal(storage, ''), null);
  assert.equal(shouldPrompt('', record, now), false);
});

test('installer sizes are human readable for the download rows', async () => {
  const {formatAssetSize} = await load();
  assert.equal(formatAssetSize(0), '');
  assert.equal(formatAssetSize(undefined), '');
  assert.equal(formatAssetSize(512), '512 B');
  assert.equal(formatAssetSize(2048), '2 KB');
  assert.equal(formatAssetSize(104857600), '100.0 MB');
  assert.equal(formatAssetSize(1024 ** 3), '1.0 GB');
});

test('setup releases show only matching online packages including Ubuntu deb', async () => {
  const {parseRelease} = await load();
  const files = ['1.9.5-linux-x64-online.deb', '1.9.5-windows-x64-online.exe',
    '1.9.5-linux-x64-offline.deb', '1.9.4-linux-x64-online.deb', '1.9.5 unrelated.zip'];
  const assets = files.map(file => ({name:'ChipGO-' + file,
    browser_download_url:'https://example.test/' + encodeURIComponent(file)}));
  const {assets: install} = parseRelease(releasePayload({tag_name:'v1.9.5',assets}));
  assert.deepEqual(install.linux.map(row => row.name), ['ChipGO-1.9.5-linux-x64-online.deb']);
  assert.deepEqual(install.windows.map(row => row.name), ['ChipGO-1.9.5-windows-x64-online.exe']);
  assert.equal(install.macos.length, 0);
  assert.equal(install.hasInstallers, true);
  assert.equal(parseRelease(releasePayload({tag_name:'v1.9.5-beta.2',assets})), null);
});

test('a workbench update downloads no runtime or engine', () => {
  const {changedComponents} = require('../src/runtime/component-feed.cjs');
  const a = {client:{sha256:'a'},runtime:{sha256:'r'},engine:{sha256:'e'}};
  assert.deepEqual(changedComponents(a, {...a,client:{sha256:'b'}}), ['client']);
  assert.deepEqual(changedComponents(a, a), []);
  assert.deepEqual(changedComponents({}, a), ['client', 'engine', 'runtime']);
});

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');

function componentFixture(t) {
  const {componentSetId, digestComponent} = require('../src/runtime/compatibility.cjs');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-feed-')));
  const root = path.join(base, 'instance');
  const active = path.join(root, 'activation.json');
  let before;
  t.after(() => {
    try {
      if (before) assert.equal(fs.readFileSync(active, 'utf8'), before);
    } finally { fs.rmSync(base, {recursive:true, force:true}); }
  });
  const sourceRoot = path.join(base, 'bundle');
  const cache = path.join(root, 'components');
  fs.mkdirSync(cache, {recursive:true});
  fs.mkdirSync(sourceRoot);
  const target = 'linux-x64', channel = 'stable';
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const policy = {target, channel, componentPublicKey:publicKey, now:Date.UTC(2027, 0, 1)};
  const record = {schema:1, target, channel, sequence:2, expiresAt:'2028-01-01T00:00:00.000Z',
    components:{}, protocols:{bridgeApi:1, coreApi:1, runSchema:1, sessionRead:1, sessionWrite:1}};
  const names = {shell:'app.asar', host:'app.asar.unpacked/desktop/src/host.cjs',
    engine:'eda-engine/engine.py', runtime:'dsh-runtime/package.json',
    core:'app.asar.unpacked/node_modules/@chipgo/core/package.json', client:'chipgo-workbench/lib/client.js'};
  const files = {};
  for (const [id, name] of Object.entries(names)) {
    const temp = fs.mkdtempSync(path.join(base, 'payload-'));
    const file = path.join(temp, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, id);
    const {size, sha256} = digestComponent(temp, {target});
    record.components[id] = {version:'1.0.0', size, sha256};
    files[id] = [name];
    // Only the changed component is available at the source.
    fs.renameSync(temp, path.join(id === 'client' ? sourceRoot : cache, sha256));
  }
  const hash = 'a'.repeat(64);
  Object.assign(record.components.runtime, {node:'24.24.0', cli:'0.4.0-alpha.1',
    cordis:'4.0.0', lockSha256:hash, nativeAbi:137, flavor:'adapted'});
  Object.assign(record.components.engine, {supervisorSha256:hash, imageId:'sha256:' + hash,
    pdkSha256:hash, toolchainSha256:hash});
  record.id = componentSetId(record);
  const current = structuredClone(record);
  current.sequence--;
  current.components.client.sha256 = 'b'.repeat(64);
  current.id = componentSetId(current);
  before = JSON.stringify({active:current.id, pending:null, phase:'idle'});
  fs.writeFileSync(active, before);
  const sign = (patch = {}) => {
    const body = {purpose:'chipgo.component-set.v1', record, files, ...patch};
    return {...body, signature:crypto.sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64')};
  };
  const input = {root, sourceRoot, current, envelope:sign(), ...policy};
  const digest = record.components.client.sha256;
  return {input, policy, record, files, sign, cache, file:names.client, source:path.join(sourceRoot, digest),
    destination:path.join(cache, digest), active, before, read:{root, id:record.id, ...policy}};
}

test('component catalog binds purpose, key, platform, protocol, expiry, sequence and target files', t => {
  const {verifyComponentCatalog} = require('../src/runtime/component-feed.cjs');
  const {input, policy, record, files, sign} = componentFixture(t);
  assert.deepEqual(verifyComponentCatalog(input.envelope, policy), record);
  const {installerPublicKey} = require('../src/update-integrity.cjs');
  const componentPublicKey = crypto.createPublicKey(installerPublicKey('0.1.0', 'public'));
  assert.throws(() => verifyComponentCatalog(input.envelope, {...policy, componentPublicKey}), /reuse installer key/);
  for (const patch of [{componentPublicKey:undefined},
    {componentPublicKey:crypto.generateKeyPairSync('ed25519').publicKey},
    {target:'darwin-arm64'}, {channel:'preview'}, {now:Date.parse(record.expiresAt)},
    {minSequence:record.sequence}, {minSequence:record.sequence + 1}, {revoked:[record.id]}]) {
    assert.throws(() => verifyComponentCatalog(input.envelope, {...policy, ...patch}));
  }
  for (const patch of [{purpose:'installer'}, {url:'https://example.test/'},
    {record:{...record, redirect:'file:///other'}},
    {record:{...record, schema:2}}, {record:{...record, protocols:{...record.protocols, sessionRead:2}}},
    {files:{...files, client:[]}}, {files:{...files, client:[...files.client, ...files.client]}}]) {
    assert.throws(() => verifyComponentCatalog(sign(patch), policy));
  }
  for (const name of ['../file', '/file', 'chipgo-workbench/../file', 'chipgo-workbench/CON',
    'chipgo-workbench/file:stream', require('node:path').win32.join('C:', 'file'), 'chipgo-workbench/a\\b', 'app.asar']) {
    assert.throws(() => verifyComponentCatalog(sign({files:{...files, client:[name]}}), policy));
  }
});

test('the offline feed cannot replace the shell, Node runtime or native libraries', t => {
  const {stageComponentSet} = require('../src/runtime/component-feed.cjs');
  const {componentSetId} = require('../src/runtime/compatibility.cjs');
  const {input, record, sign, files} = componentFixture(t);
  for (const id of ['shell', 'runtime']) {
    const candidate = structuredClone(record);
    candidate.components[id].sha256 = 'c'.repeat(64);
    candidate.id = componentSetId(candidate);
    assert.throws(() => stageComponentSet({...input, envelope:sign({record:candidate})}), /full installer/);
  }
  const native = sign({files:{...files, client:['chipgo-workbench/lib/helper.node']}});
  assert.throws(() => stageComponentSet({...input, envelope:native}), /full installer/);
  assert.equal(fs.existsSync(path.join(input.root, 'sets')), false);
});

test('local staging recovers a broken orphan, rechecks unchanged files, and publishes only a signed set', t => {
  const {stageComponentSet, verifyStagedSet} = require('../src/runtime/component-feed.cjs');
  const {input, record, cache, destination, source, file, read} = componentFixture(t);
  fs.cpSync(source, destination, {recursive:true});
  fs.writeFileSync(path.join(destination, file), 'broken');
  assert.deepEqual(stageComponentSet(input), record);
  assert.deepEqual(verifyStagedSet(read), record);
  assert.throws(() => verifyStagedSet({...read, revoked:[record.id]}), /revoked/);
  const engine = record.components.engine.sha256;
  fs.renameSync(path.join(cache, engine), path.join(input.sourceRoot, engine));
  assert.throws(() => verifyStagedSet(read));
  assert.deepEqual(stageComponentSet(input), record);
  fs.writeFileSync(path.join(destination, file), 'broken');
  assert.throws(() => verifyStagedSet(read));
  // Never replace a directory which an existing set may still reference.
  assert.throws(() => stageComponentSet(input));
  assert.equal(fs.readFileSync(path.join(destination, file), 'utf8'), 'broken');
  fs.writeFileSync(path.join(destination, file), 'client');
  const catalog = path.join(input.root, 'sets', record.id, 'catalog.json');
  fs.writeFileSync(catalog, JSON.stringify({...input.envelope, signature:'bad'}));
  assert.throws(() => verifyStagedSet(read));
  assert.throws(() => stageComponentSet(input));
});

test('offline staging refuses redirected, oversized, unlisted and modified payloads before publication', t => {
  const {stageComponentSet} = require('../src/runtime/component-feed.cjs');
  const {input, source, file, record, sign, files, destination} = componentFixture(t);
  const attempt = patch => {
    assert.throws(() => stageComponentSet({...input, ...patch}));
    assert.equal(fs.existsSync(destination), false);
    assert.equal(fs.existsSync(path.join(input.root, 'sets', record.id)), false);
  };
  attempt({sourceRoot:'https://example.test/assets.zip'});
  attempt({current:record});
  attempt({envelope:sign({files:{...files, client:['chipgo-workbench/other.js']}})});
  const other = path.join(source, 'extra');
  fs.writeFileSync(other, '');
  attempt({});
  fs.unlinkSync(other);
  fs.writeFileSync(path.join(source, file), 'size-mismatch');
  attempt({});
  fs.writeFileSync(path.join(source, file), 'broken');
  attempt({});
});

test('component sources, caches and set references reject links', {skip:process.platform === 'win32'}, t => {
  const {stageComponentSet, verifyStagedSet} = require('../src/runtime/component-feed.cjs');
  const {input, source, file, read, destination, record} = componentFixture(t);
  fs.symlinkSync(source, destination);
  assert.throws(() => stageComponentSet(input));
  fs.unlinkSync(destination);
  const external = path.join(input.sourceRoot, 'external');
  fs.renameSync(path.join(source, file), external);
  fs.symlinkSync(external, path.join(source, file));
  assert.throws(() => stageComponentSet(input));
  fs.unlinkSync(path.join(source, file));
  fs.linkSync(external, path.join(source, file));
  assert.throws(() => stageComponentSet(input));
  fs.unlinkSync(external);
  stageComponentSet(input);
  const catalog = path.join(input.root, 'sets', record.id, 'catalog.json');
  fs.renameSync(catalog, external);
  fs.symlinkSync(external, catalog);
  assert.throws(() => verifyStagedSet(read));
  assert.throws(() => verifyStagedSet({...read, id:'../bundle'}));
});

test('disk exhaustion and interrupted reads leave the running combination intact', t => {
  const {stageComponentSet} = require('../src/runtime/component-feed.cjs');
  const {input, record, active, before} = componentFixture(t);
  for (const code of ['ENOSPC', 'ECONNRESET']) {
    const method = code === 'ENOSPC' ? 'writeSync' : 'readSync';
    const fault = t.mock.method(fs, method, () => { throw Object.assign(Error(code), {code}); });
    try { assert.throws(() => stageComponentSet(input), {code}); } finally { fault.mock.restore(); }
    assert.equal(fs.existsSync(path.join(input.root, 'sets', record.id)), false);
    assert.equal(fs.readFileSync(active, 'utf8'), before);
  }
});

test('a killed offline copy can be retried without switching the active set', t => {
  const {stageComponentSet} = require('../src/runtime/component-feed.cjs');
  const {input, record, active, before, destination} = componentFixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), crypto = require('node:crypto');
    const {stageComponentSet} = require(process.argv[1]);
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    input.componentPublicKey = crypto.createPublicKey(input.componentPublicKey);
    const write = fs.writeSync;
    fs.writeSync = (...args) => {
      write(...args);
      write(1, 'copied');
      process.kill(process.pid, 'SIGKILL');
    };
    stageComponentSet(input);
  `, require.resolve('../src/runtime/component-feed.cjs')], {
    input:JSON.stringify({...input, componentPublicKey:input.componentPublicKey.export({type:'spki', format:'pem'})}),
    timeout:10_000,
  });
  assert.equal(child.stdout.toString(), 'copied', child.stderr.toString());
  assert.ok(child.signal === 'SIGKILL' || (process.platform === 'win32' && child.status === 1), child.stderr.toString());
  assert.equal(fs.existsSync(destination), false);
  assert.equal(fs.existsSync(path.join(input.root, 'sets', record.id)), false);
  assert.equal(fs.readFileSync(active, 'utf8'), before);
  assert.deepEqual(stageComponentSet(input), record);
});
