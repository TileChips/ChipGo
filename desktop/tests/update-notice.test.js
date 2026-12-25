const {test} = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../dsh-shell/eda-client/src/update-core.mjs');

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
