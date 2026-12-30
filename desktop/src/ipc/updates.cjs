'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const installer = require('../update-launcher.cjs');
const {freezeHost, resumeHost} = require('../runtime/maintenance.cjs');
const sessionStore = require('../session-store.cjs');
const {readConversationDrafts, restoreConversationDrafts} = require('../conversation-drafts.cjs');
const {isHostUrl} = require('../navigation.cjs');
const releaseSeries = require('../runtime/release-series.json');
const storageDirs = require('../data-dir.cjs');
const {latestRelease} = require('../update-release.cjs');
const {updateReceiptStore} = require('../update-receipt.cjs');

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

  const receipt = updateReceiptStore(userData, releaseRepository, appVersion);
  let checkedRelease;

  // The component qualification pass blocks these IPCs, then reloads the UI.
  // Failed or rolled-back versions must never show a success dialog.
  handle('eda-desktop:update-receipt', async () => {
    const item = receipt.current();
    if (item) {
      const {isNewerVersion} = await import('../../../plugins/dsh/workbench/desktop.mjs');
      if (isNewerVersion(item.version, item.previousVersion)) {
        if (process.platform === 'win32')
          void receipt
            .removeInstaller(app.getPath('temp'), item.version)
            .catch((error) => log('Update installer cleanup failed: ' + error.message));
        return {ok: true, receipt: item};
      }
    }
    return {ok: true, receipt: null};
  });
  handle('eda-desktop:acknowledge-update', (_event, version) => {
    if (typeof version !== 'string' || receipt.current()?.version !== version) return {ok: false};
    receipt.clear();
    return {ok: true};
  });

  function progressFor(asset) {
    let last = 0;
    return (phase, received = asset.size) => {
      const now = Date.now();
      if (phase === 'downloading' && received > 0 && received < asset.size && now - last < 100)
        return;
      last = now;
      const contents = state.win?.webContents;
      if (!contents || contents.isDestroyed() || !isHostUrl(contents.getURL(), state.host?.url))
        return;
      try {
        contents.send('eda-desktop:update-progress', {
          phase,
          received,
          total: asset.size,
          version: asset.version,
        });
      } catch (error) {
        if (!contents.isDestroyed()) log('Update progress unavailable: ' + error.message);
      }
    };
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
    return true;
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

  async function fetchInstaller(url) {
    const signal = AbortSignal.timeout(20 * 60 * 1000);
    for (let hop = 0; hop < 5; hop++) {
      const response = await fetch(url, {
        headers: {'User-Agent': 'ChipGO updater', Accept: 'application/octet-stream'},
        redirect: 'manual',
        signal,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const next = response.headers.get('location');
      await response.body?.cancel();
      url = next && updateAssetUrl(new URL(next, url));
      if (!url)
        throw Error(
          uiText(
            '更新包重定向到了不受信任的地址',
            'The update package redirected to an untrusted host',
          ),
        );
    }
    throw Error(uiText('更新包重定向次数过多', 'Too many update redirects'));
  }

  async function downloadUpdateAsset(asset, progress) {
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
      progress('downloading', 0);
      const response = await fetchInstaller(url);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error(
          uiText(
            `下载更新包失败（HTTP ${response.status}）`,
            `Failed to download the update package (HTTP ${response.status})`,
          ),
        );
      }
      const handle = await fsp.open(file, 'wx', 0o600);
      const hash = crypto.createHash('sha256');
      let total = 0;
      try {
        for await (const bytes of response.body) {
          total += bytes.length;
          if (total > asset.size)
            throw Error(uiText('更新包大小超过签名清单记录', 'The update exceeds the signed size'));
          hash.update(bytes);
          await handle.writeFile(bytes);
          progress('downloading', total);
        }
      } finally {
        await handle.close();
      }
      progress('verifying');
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

  handle('eda-desktop:check-update', async () => {
    const {normalizeReleaseApi, parseRelease, isNewerVersion} = await import(
      '../../../plugins/dsh/workbench/desktop.mjs'
    );
    const releaseApi = normalizeReleaseApi(releaseApiOverride());
    const raw = await latestRelease(releaseApi, releaseRepository, distribution.channel);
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
    if (release && !integrityError) checkedRelease = release;
    return {
      ok: true,
      currentVersion: appVersion(),
      release,
      integrityError,
      newer: release ? isNewerVersion(release.version, appVersion()) : false,
    };
  });
  handle('eda-desktop:install-update', async (_event, asset = {}) => {
    if (state.quitting || state.maintenance)
      return {
        ok: false,
        code: 'update-in-progress',
        message: uiText(
          '正在更新或卸载，请稍后重试。',
          'An update or uninstall is in progress. Please try again later.',
        ),
      };
    // Development builds share Electron.framework with the source checkout.
    // Never overwrite it or an installed application from a test profile.
    if (!app.isPackaged || process.env.EDA_STUDIO_TEST_DATA)
      return {
        ok: false,
        code: 'source-build',
        message: uiText(
          '请在正式版中安装更新。',
          'Install updates from an installed copy of ChipGO.',
        ),
      };
    state.maintenance = 'update';
    let updateFreeze,
      downloaded,
      result,
      savedReceipt = false,
      savedDrafts = false;
    const progress = progressFor(asset);
    const release = checkedRelease;
    try {
      downloaded = await downloadUpdateAsset(asset, progress);
      if (!downloaded.ok) return downloaded;
      if (state.componentSet) {
        const busy = {
          ok: false,
          code: 'update-busy',
          message: uiText(
            '请先结束运行中的任务，再安装更新。',
            'Finish active tasks before installing this update.',
          ),
        };
        updateFreeze = {host: state.host, id: crypto.randomUUID()};
        if (!(await freezeHost({state, apiDiscoveryFile, userData}, updateFreeze))) return busy;
      }
      try {
        savedDrafts = await checkpointUpdateDrafts(downloaded.version);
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
      log(`update downloaded name=${downloaded.name} bytes=${fs.statSync(downloaded.file).size}`);
      receipt.save(
        downloaded.version,
        release,
        process.platform === 'win32' ? downloaded.directory : undefined,
      );
      savedReceipt = true;
      progress('installing');
      await installer.launchInstaller(downloaded, app);
      result = {ok: true, restarting: true};
      progress('restarting');
      beginQuit();
      setTimeout(() => app.quit(), 250);
      return result;
    } catch (error) {
      log('Update failed: ' + error.message);
      const message =
        process.platform === 'linux'
          ? uiText(
              '无法安装更新，请确认系统授权后重试。',
              'Confirm system authorization and retry the update.',
            )
          : uiText(
              '无法完成更新，请检查可用空间和安装权限后重试。',
              'Check disk space and installation permissions, then retry the update.',
            );
      return {ok: false, code: 'update-install-failed', message};
    } finally {
      if (savedDrafts && !result?.ok) {
        await fsp
          .rm(updateDraftsFile, {force: true})
          .catch((error) => log('Update draft cleanup failed: ' + error.message));
      }
      if (savedReceipt && !result?.ok) {
        try {
          receipt.clear();
        } catch (error) {
          log('Update receipt cleanup failed: ' + error.message);
        }
      }
      if (!result?.ok) await resumeHost(updateFreeze, log);
      state.maintenance = null;
      if (downloaded?.ok && (process.platform !== 'win32' || !result?.ok)) {
        await fsp.rm(downloaded.directory, {recursive: true, force: true}).catch(() => {});
      }
    }
  });
  return {restoreUpdateDrafts, ubuntuUpdateAvailable: installer.ubuntuUpdateAvailable};
}

module.exports = {registerUpdates};
