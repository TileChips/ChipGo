'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {launchWindowsInstaller} = require('../update-launcher.cjs');
const {fetchLocalApi, checkHostConnection} = require('../api-connection.cjs');
const sessionStore = require('../session-store.cjs');
const {readConversationDrafts, restoreConversationDrafts} = require('../conversation-drafts.cjs');
const {isHostUrl} = require('../navigation.cjs');
const releaseSeries = require('../runtime/release-series.json');
const storageDirs = require('../data-dir.cjs');

function registerUpdates({
  handle,
  state,
  apiDiscoveryFile,
  app,
  appVersion,
  beginQuit,
  distribution,
  log,
  releaseApiOverride,
  releaseRepository,
  uiText,
  userData,
}) {
  const updateDraftsFile = path.join(userData, 'dsh-home', 'chipgo-update-drafts.json');
  const updateDraftsLimit = 8 * 1024 * 1024;
  const runFile = promisify(execFile);
  function updateAssetName(value) {
    const name = typeof value === 'string' ? path.basename(value).trim() : '';
    return name && /\.(?:exe|dmg|zip|deb)$/i.test(name) ? name : '';
  }

  function updateAssetUrl(value) {
    try {
      const url = new URL(String(value || ''));
      if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
      if (
        ![
          'github.com',
          'objects.githubusercontent.com',
          'release-assets.githubusercontent.com',
        ].includes(url.hostname.toLowerCase())
      )
        return null;
      return url;
    } catch {
      return null;
    }
  }

  function shellQuote(value) {
    return `'${String(value).replaceAll("'", "'\\''")}'`;
  }

  async function checkpointUpdateDrafts(version) {
    if (
      !state.win ||
      state.win.isDestroyed() ||
      !isHostUrl(state.win.webContents.getURL(), state.host?.url)
    )
      return;
    const drafts = await state.win.webContents.executeJavaScript(
      `(${readConversationDrafts.toString()})(localStorage)`,
    );
    const entries = drafts.filter(([key]) =>
      sessionStore.SESSION_ID_PATTERN.test(key.slice('dsh.conversation.'.length)),
    );
    const snapshot = {version, entries};
    if (Buffer.byteLength(JSON.stringify(snapshot, null, 2), 'utf8') >= updateDraftsLimit) {
      throw Error('Conversation draft checkpoint exceeds the storage limit');
    }
    storageDirs.writeJsonAtomic(updateDraftsFile, snapshot, {mode: 0o600});
  }

  async function restoreUpdateDrafts(contents) {
    const url = contents.getURL();
    if (!isHostUrl(url, state.host?.url)) return false;
    try {
      if (fs.statSync(updateDraftsFile).size > updateDraftsLimit) return false;
      const snapshot = storageDirs.readJsonSafe(updateDraftsFile);
      if (snapshot?.version !== appVersion() || !Array.isArray(snapshot.entries)) return false;
      const entries = snapshot.entries.filter(
        ([key]) =>
          typeof key === 'string' &&
          key.startsWith('dsh.conversation.') &&
          sessionStore.SESSION_ID_PATTERN.test(key.slice('dsh.conversation.'.length)),
      );
      if (entries.length) {
        const origin = new URL(url).origin;
        const restored = await contents.executeJavaScript(
          `location.origin === ${JSON.stringify(origin)} && ((${restoreConversationDrafts.toString()})(localStorage, ${JSON.stringify(entries)}), true)`,
        );
        if (!restored || contents.isDestroyed() || !isHostUrl(contents.getURL(), url)) return false;
      }
      fs.unlinkSync(updateDraftsFile);
      if (!entries.length) return false;
      // The conversation store may already have opened on the new origin.
      // Reload it before the startup overlay reveals the workbench.
      contents.reload();
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') log('update draft restore failed: ' + error.message);
      return false;
    }
  }

  async function downloadUpdateAsset(asset) {
    const {isNewerVersion} = await import('../../../plugins/dsh/workbench/desktop.mjs');
    const {setupInstallerIdentity} = await import(
      '../../../plugins/dsh/shared/setup-release-contract.mjs'
    );
    const target =
      {win32: 'windows', darwin: 'macos', linux: 'linux'}[process.platform] + '-' + process.arch;
    try {
      const integrity = require('../update-integrity.cjs');
      if (asset?.integrity?.schemaVersion === releaseSeries.schemaVersion) {
        const identity = setupInstallerIdentity(
          asset.name,
          asset.version,
          releaseSeries.schemaVersion,
        );
        if (
          identity?.target !== target ||
          asset.url !==
            `https://github.com/${releaseRepository}/releases/download/v${asset.version}/${asset.name}`
        ) {
          throw Error('Setup installer does not match the platform or release source');
        }
        integrity.verifySetupAsset(
          asset,
          integrity.installerPublicKey(asset.version, distribution.channel),
          target,
          distribution.channel,
        );
      } else
        integrity.verifyAsset(
          asset,
          fs.readFileSync(path.join(__dirname, '../release-public-key.pem')),
        );
      if (!isNewerVersion(asset.version, appVersion()))
        throw Error('The installer is not a newer release');
    } catch (error) {
      return {
        ok: false,
        code: 'update-signature-invalid',
        message:
          uiText('更新发布签名校验失败：', 'Release signature verification failed: ') +
          error.message,
      };
    }
    const name = updateAssetName(asset?.name);
    const url = updateAssetUrl(asset?.url);
    if (!name || !url)
      return {
        ok: false,
        code: 'invalid-update-asset',
        message: uiText('更新包地址无效', 'Invalid update package URL'),
      };
    const extension = path.extname(name).toLowerCase();
    const expectedHash =
      typeof asset?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(asset.sha256.trim())
        ? asset.sha256.trim().toLowerCase()
        : '';
    if (!expectedHash)
      return {
        ok: false,
        code: 'update-integrity-metadata-missing',
        message: uiText(
          '更新包缺少 SHA-256 校验值',
          'The update package has no SHA-256 integrity value',
        ),
      };
    const expectedVersion =
      typeof asset?.version === 'string' && /^\d+(?:\.\d+){0,2}$/.test(asset.version.trim())
        ? asset.version.trim()
        : '';
    if (!expectedVersion)
      return {
        ok: false,
        code: 'update-version-metadata-missing',
        message: uiText(
          '更新包缺少有效版本信息',
          'The update package has no valid version metadata',
        ),
      };
    const versionToken = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|[-_])${versionToken}(?:[-_.]|$)`).test(name))
      return {
        ok: false,
        code: 'update-version-mismatch',
        message: uiText(
          '更新包文件名与版本不匹配',
          'The installer filename does not match the release version',
        ),
      };
    if (process.platform === 'win32' && extension !== '.exe')
      return {
        ok: false,
        code: 'wrong-platform',
        message: uiText(
          '该更新包不是 Windows 安装包',
          'This update package is not a Windows installer',
        ),
      };
    if (process.platform === 'darwin' && !['.dmg', '.zip'].includes(extension))
      return {
        ok: false,
        code: 'wrong-platform',
        message: uiText(
          '该更新包不是 macOS 安装包',
          'This update package is not a macOS installer',
        ),
      };
    if (process.platform === 'linux' && extension !== '.deb')
      return {
        ok: false,
        code: 'wrong-platform',
        message: uiText(
          '该更新包不是 Ubuntu 安装包',
          'This update package is not an Ubuntu installer',
        ),
      };
    const directory = await fsp.mkdtemp(path.join(app.getPath('temp'), 'chipgo-update-'));
    const file = path.join(directory, name);
    try {
      const response = await fetch(url, {
        headers: {'User-Agent': 'ChipGO updater', Accept: 'application/octet-stream'},
        signal: AbortSignal.timeout(20 * 60 * 1000),
      });
      if (!response.ok || !response.body)
        throw Error(
          uiText(
            `下载更新包失败（HTTP ${response.status}）`,
            `Failed to download the update package (HTTP ${response.status})`,
          ),
        );
      const finalUrl = new URL(response.url || url);
      if (!updateAssetUrl(finalUrl))
        throw Error(
          uiText(
            '更新包重定向到了不受信任的地址',
            'The update package redirected to an untrusted host',
          ),
        );
      const handle = await fsp.open(file, 'wx', 0o600);
      const hash = crypto.createHash('sha256');
      let total = 0;
      try {
        const reader = response.body.getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const bytes = Buffer.from(chunk.value);
          total += bytes.length;
          if (total > asset.size)
            throw Error(uiText('更新包大小超过签名清单记录', 'The update exceeds the signed size'));
          hash.update(bytes);
          await handle.write(bytes);
        }
      } finally {
        await handle.close();
      }
      const actualHash = hash.digest('hex');
      if (total !== asset.size)
        throw Error(uiText('更新包大小与签名清单不符', 'Update size differs from signed manifest'));
      if (actualHash !== expectedHash)
        throw Error(uiText('更新包 SHA-256 校验失败', 'The update package SHA-256 check failed'));
      return {
        ok: true,
        file,
        directory,
        name,
        extension,
        version: expectedVersion,
        sha256: actualHash,
      };
    } catch (error) {
      try {
        await fsp.rm(directory, {recursive: true, force: true});
      } catch {}
      return {ok: false, code: 'update-download-failed', message: error?.message || String(error)};
    }
  }

  async function launchWindowsUpdate(file) {
    try {
      // The pinned publisher key authenticated version/name/size/hash before this
      // launch. Do not require a commercial OS certificate for our signed releases.
      await launchWindowsInstaller(file);
    } catch (error) {
      const message = error?.message || String(error);
      log(`update installer launch failed: ${message}`);
      return {
        ok: false,
        code: 'update-launch-failed',
        message: uiText(
          `启动更新安装程序失败：${message}`,
          `Failed to launch the update installer: ${message}`,
        ),
      };
    }
    beginQuit();
    setTimeout(() => app.quit(), 250);
    return {ok: true, restarting: true};
  }

  function ubuntuUpdateAvailable() {
    return (
      process.platform === 'linux' &&
      process.arch === 'x64' &&
      fs.existsSync('/usr/bin/pkexec') &&
      fs.existsSync('/usr/bin/apt-get')
    );
  }

  async function launchUbuntuUpdate(file) {
    if (!ubuntuUpdateAvailable()) {
      return {
        ok: false,
        code: 'update-launch-failed',
        message: uiText(
          '当前系统无法从应用内安装更新，请使用 DEB 安装包。',
          'Use the DEB installer to update on this system.',
        ),
      };
    }
    try {
      await runFile('/usr/bin/pkexec', ['/usr/bin/apt-get', 'install', '-y', '--', file], {
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      log('Ubuntu update installer failed: ' + (error.stderr || error.message));
      return {
        ok: false,
        code: 'update-launch-failed',
        message: uiText(
          'Ubuntu 更新未安装。请确认授权并重试。',
          'The Ubuntu update was not installed. Confirm the authorization and try again.',
        ),
      };
    }
    beginQuit();
    app.relaunch();
    setTimeout(() => app.quit(), 250);
    return {ok: true, restarting: true};
  }

  function launchMacUpdate(file, extension, version, directory) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-agent-studio-update-'));
    const mount = path.join(tempRoot, 'mount');
    const unpacked = path.join(tempRoot, 'unpacked');
    const script = path.join(tempRoot, 'install.sh');
    const target = path.resolve(process.execPath, '..', '..', '..');
    const pid = process.pid;
    fs.mkdirSync(mount);
    const source =
      extension === '.dmg'
        ? `hdiutil attach -nobrowse -readonly -mountpoint ${shellQuote(mount)} ${shellQuote(file)} >/dev/null\napp=$(find ${shellQuote(mount)} -maxdepth 2 -name '*.app' -type d -print -quit)`
        : `mkdir -p ${shellQuote(unpacked)}\n/usr/bin/ditto -x -k ${shellQuote(file)} ${shellQuote(unpacked)}\napp=$(find ${shellQuote(unpacked)} -maxdepth 3 -name '*.app' -type d -print -quit)`;
    const detach =
      extension === '.dmg' ? `hdiutil detach ${shellQuote(mount)} >/dev/null 2>&1 || return\n` : '';
    const cleanup = `cleanup() {\n${detach}rm -rf ${shellQuote(directory)} ${shellQuote(tempRoot)}\n}\ntrap cleanup EXIT\n`;
    const backup = target + '.update-backup';
    // The archive is publisher-signed and hashed before extraction. Check bundle
    // identity/version, then retain the old app until the replacement is copied.
    fs.writeFileSync(
      script,
      `#!/bin/sh\nset -eu\n${cleanup}${source}\n[ -n "$app" ]\n[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = ${shellQuote(version)} ]\n[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")" = 'org.agenticeda.studio' ]\nwhile kill -0 ${pid} >/dev/null 2>&1; do sleep 1; done\n[ ! -e ${shellQuote(backup)} ]\nmv ${shellQuote(target)} ${shellQuote(backup)}\nif /usr/bin/ditto "$app" ${shellQuote(target)}; then\n  rm -rf ${shellQuote(backup)}\nelse\n  rm -rf ${shellQuote(target)}\n  mv ${shellQuote(backup)} ${shellQuote(target)}\n  exit 1\nfi\nopen ${shellQuote(target)}\n`,
      {mode: 0o700},
    );
    const child = spawn('/bin/sh', [script], {detached: true, stdio: 'ignore'});
    child.unref();
    beginQuit();
    setTimeout(() => app.quit(), 250);
    return {ok: true, restarting: true};
  }

  handle('eda-desktop:check-update', async () => {
    const {normalizeReleaseApi, parseRelease, isNewerVersion} = await import(
      '../../../plugins/dsh/workbench/desktop.mjs'
    );
    const releaseApi = normalizeReleaseApi(releaseApiOverride());
    const response = await fetch(releaseApi, {
      headers: {Accept: 'application/vnd.github+json'},
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error(`Update check failed (HTTP ${response.status})`);
    const raw = await response.json();
    const release = parseRelease(raw);
    let integrityError = null;
    const {isSetupVersion} = await import('../../../plugins/dsh/shared/setup-release-contract.mjs');
    const setupRelease =
      release &&
      (release.setupSchema === releaseSeries.schemaVersion || isSetupVersion(release.version));
    const fixtureKey =
      !app.isPackaged &&
      process.env.EDA_STUDIO_TEST_DATA &&
      new URL(releaseApi).hostname === '127.0.0.1'
        ? process.env.EDA_TEST_SETUP_RELEASE_KEY
        : null;
    const manifestUrl = (value) => {
      if (fixtureKey && new URL(value).origin === new URL(releaseApi).origin) return value;
      return updateAssetUrl(value);
    };
    if (release) {
      try {
        const integrity = require('../update-integrity.cjs');
        const manifestName = setupRelease ? integrity.SETUP_MANIFEST_NAME : integrity.MANIFEST_NAME;
        const note =
          setupRelease && /<!-- chipgo-integrity:([A-Za-z0-9+/=]+) -->/.exec(raw.body || '');
        let manifest;
        if (note) {
          if (note[1].length > 1024 * 1024) throw Error('Oversized release receipt');
          manifest = JSON.parse(Buffer.from(note[1], 'base64').toString('utf8'));
        } else {
          const entry = raw.assets?.find((asset) => asset.name === manifestName);
          const url = entry && manifestUrl(entry.browser_download_url);
          if (!url) throw Error('Signed manifest is missing');
          const manifestResponse = await fetch(url, {signal: AbortSignal.timeout(10000)});
          if (!manifestResponse.ok || !manifestUrl(manifestResponse.url))
            throw Error('Untrusted manifest response');
          const reader = manifestResponse.body.getReader(),
            chunks = [];
          let total = 0;
          const limit = setupRelease ? 1024 * 1024 : 65536;
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              total += chunk.value.length;
              if (total > limit) throw Error('Release manifest exceeds its size limit');
              chunks.push(Buffer.from(chunk.value));
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
          manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        }
        if (setupRelease) {
          const prefix = `https://github.com/${releaseRepository}/releases/download/v${release.version}/`;
          if (
            Object.values(release.assets)
              .filter(Array.isArray)
              .flat()
              .some((asset) => asset.url !== prefix + asset.name)
          )
            throw Error('Setup installer is outside the public release');
          const keys = require('../setup/toolchain-manifest.cjs');
          const publicKey = fixtureKey
            ? fs.readFileSync(fixtureKey)
            : release.setupSchema === releaseSeries.schemaVersion
              ? integrity.installerPublicKey(release.version, distribution.channel)
              : keys.readSetupPublicKey(release.version);
          integrity.bindSetupRelease(release, manifest, publicKey, distribution.channel);
        } else
          integrity.bindRelease(
            release,
            manifest,
            fs.readFileSync(path.join(__dirname, '../release-public-key.pem')),
          );
      } catch (error) {
        integrityError = error.message;
        if (setupRelease)
          release.assets = {windows: [], linux: [], macos: [], hasInstallers: false};
      }
    }
    return {
      ok: true,
      currentVersion: appVersion(),
      release,
      integrityError,
      newer: release ? isNewerVersion(release.version, appVersion()) : false,
    };
  });
  let installingUpdate = false;
  let updateFreeze;
  handle('eda-desktop:install-update', async (_event, asset = {}) => {
    if (state.quitting || installingUpdate)
      return {
        ok: false,
        code: 'update-in-progress',
        message: uiText('更新已经在进行中', 'An update is already in progress'),
      };
    installingUpdate = true;
    let downloaded, result;
    try {
      downloaded = await downloadUpdateAsset(asset);
      if (!downloaded.ok) return downloaded;
      try {
        await checkpointUpdateDrafts(downloaded.version);
      } catch (error) {
        log('update draft checkpoint failed: ' + error.message);
        return {
          ok: false,
          code: 'update-draft-save-failed',
          message: uiText(
            '无法保存未发送的对话草稿。请保留草稿后重试。',
            'Could not save unsent conversation drafts. Save your drafts and retry.',
          ),
        };
      }
      if (state.componentSet) {
        const busy = {
          ok: false,
          code: 'update-busy',
          message: uiText(
            '请先结束运行中的任务，再安装更新。',
            'Finish active tasks before installing this update.',
          ),
        };
        const current = state.host;
        const pid = current?.proc?.pid;
        if (!pid) return busy;
        updateFreeze = {current, id: crypto.randomUUID()};
        await current.componentControl('component-freeze', 'component-frozen', updateFreeze.id);
        const selected = await checkHostConnection(apiDiscoveryFile(), {pid});
        if (!selected || current !== state.host) return busy;
        const health = await fetchLocalApi(selected, '/v1/health', {timeoutMs: 5000});
        const result = await health.json();
        if (
          !health.ok ||
          result.hostPid !== pid ||
          !result.componentTrial ||
          result.activeOperations !== 0 ||
          !require('../runtime/desktop-components.cjs').canSwitch(userData, pid)
        )
          return busy;
      }
      log(`update downloaded name=${downloaded.name} bytes=${fs.statSync(downloaded.file).size}`);
      if (process.platform === 'win32') result = await launchWindowsUpdate(downloaded.file);
      else if (process.platform === 'darwin') {
        result = launchMacUpdate(
          downloaded.file,
          downloaded.extension,
          downloaded.version,
          downloaded.directory,
        );
      } else {
        result = await launchUbuntuUpdate(downloaded.file);
      }
      return result;
    } finally {
      if (updateFreeze && !result?.ok) {
        const {current, id} = updateFreeze;
        await current
          .componentControl('component-resume', 'component-resumed', id)
          .catch((error) => log('Update resume failed: ' + error.message));
        updateFreeze = undefined;
      }
      installingUpdate = false;
      if (downloaded?.ok && (process.platform === 'linux' || !result?.ok)) {
        await fsp.rm(downloaded.directory, {recursive: true, force: true}).catch(() => {});
      }
    }
  });
  return {restoreUpdateDrafts, ubuntuUpdateAvailable};
}

module.exports = {registerUpdates};
