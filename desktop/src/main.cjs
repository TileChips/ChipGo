// Electron entry for the official DeepSeek Harness Web UI and ChipGO plugins.

const {app, BrowserWindow, dialog, ipcMain, session, shell, nativeTheme, desktopCapturer, screen} = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {promisify} = require('node:util');
const {launchWindowsInstaller} = require('./update-launcher.cjs');
const runFile = promisify(execFile);
const {readConnection, fetchLocalApi, postLocalApiJson, checkHostConnection} = require('./api-connection.cjs');
const {DshHost} = require('./host.cjs');
require('./runtime/bindings.cjs').bindRuntime();
const {resolveLaunch, packagedNode, sourceNode, checkRuntimePackages} = require('./runtime/launch.cjs');
const sourcePath = process.env.PATH;
const profile = require('./profile.cjs');
const workspaceDetect = require('./workspace-detect.cjs');
const workbenchEvidence = require('./workbench-evidence.cjs');
const projectFiles = require('./project-files.cjs');
const {readFileWithin} = require('../../engine/runner/file-bytes.cjs');
const {autoExternalRow} = require('./project-evidence.cjs');
const sessionStore = require('./session-store.cjs');
const {readConversationDrafts, restoreConversationDrafts} = require('./conversation-drafts.cjs');
const sessionExport = require('./session-export.cjs');
const {isHostUrl, assertDesktopSender, canUseWorkbenchPermission} = require('./navigation.cjs');
const startupAt = performance.now();
const apiOnly = process.argv.includes('--api-only');
const releaseSeries = require('./runtime/release-series.json');
const distribution = require('./distribution.cjs').distribution(app.isPackaged && process.resourcesPath);
if (app.isPackaged && distribution.channel !== releaseSeries.channel) throw Error('Package distribution marker mismatch');
const privateCollaborators = distribution.channel === 'private';
const releaseRepository = distribution.updates;
const releaseApiOverride = () => (!app.isPackaged && process.env.EDA_RELEASE_API) ||
  (privateCollaborators ? 'https://api.github.com/repos/'+releaseRepository+'/releases/latest' : undefined);
if (privateCollaborators) process.env.CHIPGO_TEST_TOOLCHAIN = '1';
else if (app.isPackaged) delete process.env.CHIPGO_TEST_TOOLCHAIN;
const nativeExportPaths = new Set();
const desktopAppId = app.isPackaged ? 'org.agenticeda.studio' : 'org.agenticeda.studio.source';
const appIcon = path.join(__dirname, '../assets', {win32:'icon.ico', darwin:'icon-macos.png'}[process.platform] || 'icon.png');
if (process.platform === 'win32') app.setAppUserModelId(desktopAppId);
if (process.platform === 'darwin') {
  // Finder launches do not inherit the user's shell PATH (Homebrew/Docker CLIs).
  process.env.PATH = [...new Set(['/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH || '').split(path.delimiter)])].join(path.delimiter);
}

const sourceProfile = !app.isPackaged && process.argv.find(arg=>arg.startsWith('--eda-profile='))?.slice('--eda-profile='.length);
if (sourceProfile && path.isAbsolute(sourceProfile)) process.env.EDA_STUDIO_TEST_DATA = sourceProfile;
const secondaryTest = process.platform === 'darwin' && process.env.EDA_STUDIO_TEST_DATA &&
  process.env.CHIPGO_TEST_DISPLAY === 'secondary';
if (secondaryTest) app.setActivationPolicy('accessory');
const storageDirs = require('./data-dir.cjs');
const storageName = !app.isPackaged ? storageDirs.SOURCE_STORAGE_NAME :
  process.platform === 'darwin' ? storageDirs.MAC_STORAGE_NAME : require('../package.json').name;
if (process.env.EDA_STUDIO_TEST_DATA) {
  app.setPath('userData', process.env.EDA_STUDIO_TEST_DATA);
} else if (!app.isPackaged) {
  // Select a separate lock, profile and workspace registry before reading any migration pointer.
  app.setPath('userData', storageDirs.sourceDataRoot(app.getPath('appData')));
} else if (process.platform === 'darwin') {
  app.setPath('userData', storageDirs.macDataRoot(app.getPath('appData')));
} else {
  // Match the package-based profile used by the Agent API discovery client.
  app.setPath('userData', path.join(app.getPath('appData'), storageName));
}
const baseUserData = app.getPath('userData');
// Data directory bootstrap: a pointer file in Electron's default userData records the
// chosen profile location. Packaged Windows installs keep their portable profile
// convention. The macOS and Linux defaults keep data outside application files.
// Lock the stable base before reading a pending request. A second launch
// must never snapshot a profile while the first Host is still writing it.
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();
let storageMigrationError = null;
if (ownsInstance && !process.env.EDA_STUDIO_TEST_DATA) {
  // Recover the portable Windows directory before considering any pending
  // profile move. Never start a fresh Host over an unresolved backup.
  try {
    storageDirs.restoreInstallerProfile(app);
  } catch (error) {
    dialog.showErrorBox('ChipGO 数据恢复失败 / Profile recovery failed', error.message);
    app.exit(1);
    return;
  }
  const pointed = storageDirs.readPointer(baseUserData);
  const current = pointed || baseUserData;
  try {
    fs.mkdirSync(current, {recursive:true,mode:0o700});
    if (pointed) app.setPath('userData',current);
    const automatic = !pointed && storageDirs.defaultDataDir(app);
    const migrated = storageDirs.applyMigration(baseUserData,current,automatic);
    if (migrated) app.setPath('userData', migrated.to);
  } catch (error) {
    storageMigrationError = error.message;
  }
}
const userData = app.getPath('userData');
let componentSet = null;
let checkingComponents = false;
if (!app.isPackaged) app.setPath('sessionData', userData);
const updateDraftsFile = path.join(userData, 'dsh-home', 'chipgo-update-drafts.json');
const updateDraftsLimit = 8 * 1024 * 1024;
function resolveDefaultConversationDirectory() {
  let base = userData;
  // Test profiles can live inside the checkout. Host tools must still see a
  // design directory outside the protected application source.
  const realUserData = fs.existsSync(userData) ? fs.realpathSync(userData) : userData;
  if (!app.isPackaged && pathInside(realUserData,fs.realpathSync(path.resolve(__dirname,'../..')))) {
    const id = require('node:crypto').createHash('sha256').update(path.resolve(userData)).digest('hex').slice(0,16);
    base = path.join(app.getPath('appData'),storageName,'development-workspaces',id);
  }
  return path.join(base,'workspaces','default-workspace');
}
const defaultConversationDirectory = resolveDefaultConversationDirectory();
const manualLibrary = require('./manual-library.cjs');
const manualPaths = {
  bundle:app.isPackaged ? manualLibrary.installedBundle(userData,appVersion()) :
    path.resolve(__dirname,'../../toolchain',manualLibrary.asset),
  userDir:path.join(userData,'manual-library','imports'),
};
const manuals = manualLibrary.createLibrary(manualPaths);
app.setName('ChipGO');
const logFile = path.join(userData, 'dsh-shell.log');
if (storageMigrationError) {
  log('storage migration failed: ' + storageMigrationError);
  dialog.showErrorBox('数据迁移失败 / Data migration failed', storageMigrationError);
}
let win = null;
let host = null;
let hostInfo = null;
let quitting = false;
let hostStopFinished = false;
const nativeHandlers = new Map();
const presentationApi=require('./renderer-api.cjs').createRendererApi({ipcMain,getWindow:()=>win,assertSender:event=>assertDesktopSender(event,win,host?.url)});
let nativeApi;

function log(line) {
  try {
    fs.mkdirSync(userData, {recursive: true});
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

/** Use the workbench preference for native dialogs and documents, including during startup. */
let workbenchLanguage;
ipcMain.on('eda:workbench-language', (event, language) => {
  if ((language === 'zh' || language === 'en') && event.sender === win?.webContents &&
      event.senderFrame === event.sender.mainFrame && isHostUrl(event.senderFrame?.url, host?.url)) {
    workbenchLanguage = language;
  }
});
function uiLanguage() {
  if (workbenchLanguage) return workbenchLanguage;
  try {
    const patch = path.join(userData, 'dsh-home', 'profiles', profile.PROFILE_ID, 'cordis.patch.yml');
    if (fs.lstatSync(patch, {throwIfNoEntry:false})?.isFile()) {
      const rows = require('yaml').parse(fs.readFileSync(patch, 'utf8'));
      const locale = rows?.findLast(row => row?.id === 'locale' && row.config?.preference)?.config.preference;
      if (locale === 'zh' || locale === 'en') return locale;
    }
  } catch { /* A fresh or recovering profile can use the system language. */ }
  try {
    return String(app.getLocale() || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  } catch {
    return 'en';
  }
}

/** Pick user-facing dialog/error copy in Chinese or English from the application locale. */
function uiText(zh, en) {
  return uiLanguage() === 'zh' ? zh : en;
}

function apiDiscoveryFile() {
  const dshHome = hostInfo?.paths?.dshHome;
  return dshHome ? path.join(dshHome, 'eda-agent-api', 'connection.json') : null;
}

function removeApiDiscovery() {
  const file = apiDiscoveryFile();
  if (!file) return;
  try { fs.rmSync(file, {force: true}); } catch {}
}

async function waitForApi(pid) {
  if (process.env.EDA_STUDIO_API === '0') return {disabled: true};
  const deadline = Date.now() + 12_000;
  const file = apiDiscoveryFile();
  while (pid && host?.proc?.pid === pid && Date.now() < deadline) {
    const selected = await checkHostConnection(file, {pid});
    if (selected) return {connection:selected.connection};
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return {error: uiText(
    `本地 Agent API 未就绪：${file}`,
    `Local Agent API was not ready at ${file}`,
  )};
}

function pathInside(target, root) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function nativePathAllowed(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || !fs.existsSync(target)) return false;
  let canonical;
  try { canonical = fs.realpathSync(target); } catch { return false; }
  const prefs = profile.loadPrefs(userData);
  const roots = [
    workbenchWorkspace(),
    prefs.workspace,
    prefs.defaultWorkspace,
    defaultConversationDirectory,
    hostInfo?.paths?.dshHome,
    userData,
    app.getPath('documents'),
    app.getPath('downloads'),
  ].filter(value => typeof value === 'string' && value !== '');
  try {
    const registry = workspaceDetect.workspaceRegistryFile(hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home'));
    for (const row of workspaceDetect.readWorkspaceRegistry(registry)) roots.push(row.project);
  } catch {}
  if ([...nativeExportPaths].some(value => path.resolve(value) === path.resolve(canonical))) return true;
  return roots.some(root => {
    try { return pathInside(canonical, fs.realpathSync(root)) || path.resolve(canonical) === path.resolve(root); } catch { return false; }
  });
}

function updateAssetName(value) {
  const name = typeof value === 'string' ? path.basename(value).trim() : '';
  return name && /\.(?:exe|dmg|zip|deb)$/i.test(name) ? name : '';
}

function updateAssetUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    if (!['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(url.hostname.toLowerCase())) return null;
    return url;
  } catch {
    return null;
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function checkpointUpdateDrafts(version) {
  if (!win || win.isDestroyed() || !isHostUrl(win.webContents.getURL(), host?.url)) return;
  const drafts = await win.webContents.executeJavaScript(`(${readConversationDrafts.toString()})(localStorage)`);
  const entries = drafts.filter(([key]) => sessionStore.SESSION_ID_PATTERN.test(key.slice('dsh.conversation.'.length)));
  const snapshot = {version, entries};
  if (Buffer.byteLength(JSON.stringify(snapshot, null, 2), 'utf8') >= updateDraftsLimit) {
    throw Error('Conversation draft checkpoint exceeds the storage limit');
  }
  storageDirs.writeJsonAtomic(updateDraftsFile, snapshot, {mode:0o600});
}

async function restoreUpdateDrafts(contents) {
  const url = contents.getURL();
  if (!isHostUrl(url, host?.url)) return false;
  try {
    if (fs.statSync(updateDraftsFile).size > updateDraftsLimit) return false;
    const snapshot = storageDirs.readJsonSafe(updateDraftsFile);
    if (snapshot?.version !== appVersion() || !Array.isArray(snapshot.entries)) return false;
    const entries = snapshot.entries.filter(([key]) => typeof key === 'string' &&
      key.startsWith('dsh.conversation.') && sessionStore.SESSION_ID_PATTERN.test(key.slice('dsh.conversation.'.length)));
    if (entries.length) {
      const origin = new URL(url).origin;
      const restored = await contents.executeJavaScript(
        `location.origin === ${JSON.stringify(origin)} && ((${restoreConversationDrafts.toString()})(localStorage, ${JSON.stringify(entries)}), true)`);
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
  const {isNewerVersion} = await import('../../plugins/dsh/workbench/src/update-core.mjs');
  const {setupInstallerIdentity} = await import('./runtime/setup-release-contract.mjs');
  const target = {win32:'windows',darwin:'macos',linux:'linux'}[process.platform] + '-' + process.arch;
  try {
    const integrity = require('./update-integrity.cjs');
    if (asset?.integrity?.schemaVersion === releaseSeries.schemaVersion) {
      const identity = setupInstallerIdentity(asset.name,asset.version,releaseSeries.schemaVersion);
      if (identity?.target !== target || asset.url !== `https://github.com/${releaseRepository}/releases/download/v${asset.version}/${asset.name}`) {
        throw Error('Setup installer does not match the platform or release source');
      }
      integrity.verifySetupAsset(asset,integrity.installerPublicKey(asset.version,distribution.channel),target,distribution.channel);
    } else integrity.verifyAsset(asset,fs.readFileSync(path.join(__dirname,'release-public-key.pem')));
    if (!isNewerVersion(asset.version,appVersion())) throw Error('The installer is not a newer release');
  } catch (error) {
    return {ok:false,code:'update-signature-invalid',message:uiText('更新发布签名校验失败：','Release signature verification failed: ')+error.message};
  }
  const name = updateAssetName(asset?.name);
  const url = updateAssetUrl(asset?.url);
  if (!name || !url) return {ok: false, code: 'invalid-update-asset', message: uiText('更新包地址无效', 'Invalid update package URL')};
  const extension = path.extname(name).toLowerCase();
  const expectedHash = typeof asset?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(asset.sha256.trim()) ? asset.sha256.trim().toLowerCase() : '';
  if (!expectedHash) return {ok: false, code: 'update-integrity-metadata-missing', message: uiText('更新包缺少 SHA-256 校验值', 'The update package has no SHA-256 integrity value')};
  const expectedVersion = typeof asset?.version === 'string' && /^\d+(?:\.\d+){0,2}$/.test(asset.version.trim()) ? asset.version.trim() : '';
  if (!expectedVersion) return {ok: false, code: 'update-version-metadata-missing', message: uiText('更新包缺少有效版本信息', 'The update package has no valid version metadata')};
  const versionToken = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`(?:^|[-_])${versionToken}(?:[-_.]|$)`).test(name)) return {ok: false, code: 'update-version-mismatch', message: uiText('更新包文件名与版本不匹配', 'The installer filename does not match the release version')};
  if (process.platform === 'win32' && extension !== '.exe') return {ok: false, code: 'wrong-platform', message: uiText('该更新包不是 Windows 安装包', 'This update package is not a Windows installer')};
  if (process.platform === 'darwin' && !['.dmg', '.zip'].includes(extension)) return {ok: false, code: 'wrong-platform', message: uiText('该更新包不是 macOS 安装包', 'This update package is not a macOS installer')};
  if (process.platform === 'linux' && extension !== '.deb') return {ok:false,code:'wrong-platform',message:uiText('该更新包不是 Ubuntu 安装包', 'This update package is not an Ubuntu installer')};
  const directory = await fsp.mkdtemp(path.join(app.getPath('temp'), 'chipgo-update-'));
  const file = path.join(directory,name);
  try {
    const response = await fetch(url, {headers:{'User-Agent':'ChipGO updater', Accept:'application/octet-stream'},
      signal:AbortSignal.timeout(20 * 60 * 1000)});
    if (!response.ok || !response.body) throw Error(uiText(`下载更新包失败（HTTP ${response.status}）`, `Failed to download the update package (HTTP ${response.status})`));
    const finalUrl = new URL(response.url || url);
    if (!updateAssetUrl(finalUrl)) throw Error(uiText('更新包重定向到了不受信任的地址', 'The update package redirected to an untrusted host'));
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
        if (total > asset.size) throw Error(uiText('更新包大小超过签名清单记录', 'The update exceeds the signed size'));
        hash.update(bytes);
        await handle.write(bytes);
      }
    } finally {
      await handle.close();
    }
    const actualHash = hash.digest('hex');
    if (total !== asset.size) throw Error(uiText('更新包大小与签名清单不符','Update size differs from signed manifest'));
    if (actualHash !== expectedHash) throw Error(uiText('更新包 SHA-256 校验失败', 'The update package SHA-256 check failed'));
    return {ok: true, file, directory, name, extension, version: expectedVersion, sha256: actualHash};
  } catch (error) {
    try { await fsp.rm(directory, {recursive:true,force:true}); } catch {}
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
    return {ok: false, code: 'update-launch-failed', message: uiText(`启动更新安装程序失败：${message}`, `Failed to launch the update installer: ${message}`)};
  }
  quitting = true;
  setTimeout(() => app.quit(), 250);
  return {ok: true, restarting: true};
}

function ubuntuUpdateAvailable() {
  return process.platform === 'linux' && process.arch === 'x64' &&
    fs.existsSync('/usr/bin/pkexec') && fs.existsSync('/usr/bin/apt-get');
}

async function launchUbuntuUpdate(file) {
  if (!ubuntuUpdateAvailable()) {
    return {ok:false,code:'update-launch-failed',message:uiText('当前系统无法从应用内安装更新，请使用 DEB 安装包。','Use the DEB installer to update on this system.')};
  }
  try {
    await runFile('/usr/bin/pkexec',['/usr/bin/apt-get','install','-y','--',file],{maxBuffer:1024 * 1024});
  } catch (error) {
    log('Ubuntu update installer failed: ' + (error.stderr || error.message));
    return {ok:false,code:'update-launch-failed',message:uiText('Ubuntu 更新未安装。请确认授权并重试。','The Ubuntu update was not installed. Confirm the authorization and try again.')};
  }
  quitting = true;
  app.relaunch();
  setTimeout(() => app.quit(), 250);
  return {ok:true,restarting:true};
}

function launchMacUpdate(file, extension, version, directory) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-agent-studio-update-'));
  const mount = path.join(tempRoot, 'mount');
  const unpacked = path.join(tempRoot, 'unpacked');
  const script = path.join(tempRoot, 'install.sh');
  const target = path.resolve(process.execPath, '..', '..', '..');
  const pid = process.pid;
  fs.mkdirSync(mount);
  const source = extension === '.dmg'
    ? `hdiutil attach -nobrowse -readonly -mountpoint ${shellQuote(mount)} ${shellQuote(file)} >/dev/null\napp=$(find ${shellQuote(mount)} -maxdepth 2 -name '*.app' -type d -print -quit)`
    : `mkdir -p ${shellQuote(unpacked)}\n/usr/bin/ditto -x -k ${shellQuote(file)} ${shellQuote(unpacked)}\napp=$(find ${shellQuote(unpacked)} -maxdepth 3 -name '*.app' -type d -print -quit)`;
  const detach = extension === '.dmg' ? `hdiutil detach ${shellQuote(mount)} >/dev/null 2>&1 || return\n` : '';
  const cleanup = `cleanup() {\n${detach}rm -rf ${shellQuote(directory)} ${shellQuote(tempRoot)}\n}\ntrap cleanup EXIT\n`;
  const backup=target+'.update-backup';
  // The archive is publisher-signed and hashed before extraction. Check bundle
  // identity/version, then retain the old app until the replacement is copied.
  fs.writeFileSync(script, `#!/bin/sh\nset -eu\n${cleanup}${source}\n[ -n "$app" ]\n[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = ${shellQuote(version)} ]\n[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")" = 'org.agenticeda.studio' ]\nwhile kill -0 ${pid} >/dev/null 2>&1; do sleep 1; done\n[ ! -e ${shellQuote(backup)} ]\nmv ${shellQuote(target)} ${shellQuote(backup)}\nif /usr/bin/ditto "$app" ${shellQuote(target)}; then\n  rm -rf ${shellQuote(backup)}\nelse\n  rm -rf ${shellQuote(target)}\n  mv ${shellQuote(backup)} ${shellQuote(target)}\n  exit 1\nfi\nopen ${shellQuote(target)}\n`, {mode: 0o700});
  const child = spawn('/bin/sh', [script], {detached: true, stdio: 'ignore'});
  child.unref();
  quitting = true;
  setTimeout(() => app.quit(), 250);
  return {ok: true, restarting: true};
}

function runtimeSelection(prefs, {discover = !process.env.EDA_STUDIO_TEST_DATA} = {}) {
  let binding = null;
  const configured = profile.resolveWorkspace(prefs, app, value => { binding = value; });
  if (configured || binding || !discover || app.isPackaged) return {workspace:configured, binding};

  const registryFile = workspaceDetect.workspaceRegistryFile(path.join(userData, 'dsh-home'));
  const options = {prefs, registryFile};
  const candidates = workspaceDetect.detectWorkspaceCandidates(options);
  const detected = workspaceDetect.autoBindWorkspace(options, candidates);
  if (detected) return {workspace:detected.workspace, binding:detected.binding ?? null, detected};
  if (candidates.length > 1) {
    binding = {workspace:null, reason:'ambiguous-detected', candidates:candidates.map(({workspace}) => workspace)};
  }
  return {workspace:null, binding};
}

function workbenchWorkspace() {
  return hostInfo?.workspace ?? null;
}

function managedInstance(workspace) {
  return !!workspace && workspace===require('../../engine/runner/engine-release.cjs').instanceWorkspace(fs.realpathSync(userData));
}

function workbenchEvidenceRoots() {
  const workspace = workbenchWorkspace();
  if (!workspace) return [];
  if (managedInstance(workspace)) return workbenchEvidence.evidenceRoots([workspace,...hostInfo.historyWorkspaces]);
  const registryFile = workspaceDetect.workspaceRegistryFile(hostInfo.paths.dshHome);
  return workbenchEvidence.evidenceRoots([
    workspace,
    ...hostInfo.historyWorkspaces,
    ...workbenchEvidence.readHistoryRoots(path.join(userData, 'workbench-evidence-roots.json')),
    ...workspaceDetect.readWorkspaceRegistry(registryFile).map(row => row.project),
  ]);
}

function workbenchTarget(incoming, {allowDirectory = false} = {}) {
  const workspace = workbenchEvidenceRoots().find(root =>
    typeof incoming?.path === 'string' && pathInside(path.resolve(incoming.path), path.join(root, 'desktop/eda/.runtime'))) || workbenchWorkspace();
  if (!workspace || !incoming || typeof incoming.path !== 'string' || !path.isAbsolute(incoming.path)) {
    throw Object.assign(Error(uiText('工作台路径无效', 'Invalid workbench path')), {code: 'invalid-workbench-path'});
  }
  const target = path.resolve(incoming.path);
  const runtimeRoot = path.join(workspace, 'desktop/eda/.runtime');
  if (!pathInside(target, runtimeRoot)) {
    throw Object.assign(Error(uiText('工作台路径超出 EDA runtime', 'Workbench path is outside the EDA runtime')), {code: 'workbench-path-outside-runtime'});
  }
  if (!fs.existsSync(target)) {
    throw Object.assign(Error(uiText('工作台文件不存在', 'Workbench file does not exist')), {code: 'workbench-file-not-found'});
  }
  // The lexical check above prevents traversal, while realpath closes the
  // reparse-point/symlink escape on both Windows and POSIX.  The workbench is
  // read-only, but it still must never disclose an arbitrary local file.
  let canonicalRoot;
  let canonicalTarget;
  try {
    canonicalRoot = fs.realpathSync(runtimeRoot);
    canonicalTarget = fs.realpathSync(target);
  } catch {
    throw Object.assign(Error(uiText('工作台路径无法解析', 'Workbench path cannot be resolved')), {code: 'workbench-path-unresolvable'});
  }
  if (!pathInside(canonicalTarget, canonicalRoot)) {
    throw Object.assign(Error(uiText('工作台路径超出 EDA runtime', 'Workbench path is outside the EDA runtime')), {code: 'workbench-path-outside-runtime'});
  }
  if (allowDirectory && !fs.statSync(canonicalTarget).isDirectory()) {
    throw Object.assign(Error(uiText('工作台目标不是目录', 'Workbench target is not a directory')), {code: 'workbench-not-directory'});
  }
  return {workspace, target: canonicalTarget};
}

const workbenchProjection = require('../../plugins/dsh/agent/src/workbench-projection.cjs').createWorkbenchProjection({
  workerFile: path.resolve(profile.runtimeRoot(app), '../plugins/dsh/agent/src/workbench-projection-worker.mjs'),
});
async function localWorkbenchSummary(sessionId, cwd = '', detailRunId, progressOnly = false) {
  // The web catalog uses bare UUIDs while older EDA host state uses the same
  // id with a `session-` prefix. Reject traversal, but accept both identities.
  if (typeof sessionId !== 'string' || !/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(sessionId)) {
    return {ok: false, code: 'invalid-session-id', message: uiText('对话 ID 无效', 'Invalid conversation ID')};
  }
  const workspace = workbenchEvidence.sessionEvidenceWorkspace({
    workspace: workbenchWorkspace(), candidates: workbenchEvidenceRoots(), sessionId, cwd, detailRunId,
  });
  if (!workspace) return {ok: false, code: 'workspace-unbound', message: uiText('未绑定 EDA 工作区', 'No EDA workspace bound')};
  try {
    const model = await workbenchProjection.read(workspace, {sessionId, cwd, detailRunId, progressOnly: progressOnly === true});
    const identity = value => String(value || '').replace(/^session-/i, '').toLowerCase();
    const requestedIdentity = identity(sessionId);
    // The workbench is project-scoped. A project can be opened from any
    // conversation, so collect every run whose session points at the same
    // checkout instead of treating the conversation as the data boundary.
    const requestedSession = model.sessions.find(row => identity(row?.id) === requestedIdentity);
    if (cwd && requestedSession?.cwd && path.relative(path.resolve(requestedSession.cwd), path.resolve(cwd))) {
      return {ok: false, code: 'session-project-mismatch', message: uiText('项目路径与会话记录不匹配', 'Project path does not match the conversation')};
    }
    const projectRoot = typeof cwd === 'string' && cwd !== '' ? cwd : (requestedSession?.cwd || '');
    const projectKey = value => {
      if (!value) return '';
      const absolute=path.resolve(String(value));
      return process.platform==='win32'?absolute.toLowerCase():absolute;
    };
    const targetProject = projectKey(projectRoot);
    const projectSessionIds = new Set(model.sessions
      .filter(row => targetProject !== '' && projectKey(row?.cwd) === targetProject)
      .map(row => identity(row?.id)));
    if (requestedSession?.id) projectSessionIds.add(identity(requestedSession.id));
    let rows = model.runs
      .filter(row => projectSessionIds.has(identity(row?.sessionId)) || (targetProject !== '' && projectKey(row?.cwd) === targetProject))
      .map(row => ({...row, sessionId: row.sessionId || sessionId}));
    let discoveredSession = null;
    if (rows.length === 0 && !progressOnly) {
      const discovered = autoExternalRow({sessionId, cwd: projectRoot});
      if (discovered) {
        rows = [discovered];
        discoveredSession = {id: sessionId, key: sessionId, cwd, currentRunId: discovered.id, taskVersion: null, requirementsStatus: null};
      }
    }
    return {
      ok: true,
      workspace,
      projectCwd: projectRoot || null,
      summary: {
        status: 'ok',
        indexPath: path.join(workspace, 'desktop/eda/.runtime/desktop-index.json'),
        runsDir: path.join(workspace, 'desktop/eda/.runtime/runs'),
        indexed: rows.length,
        total: model.totals?.runs ?? rows.length,
        rows,
        sessions: discoveredSession ? [...model.sessions.filter(row => identity(row?.id) !== requestedIdentity), discoveredSession] : model.sessions,
        readModel: {available: true, updatedAt: model.updatedAt, totals: model.totals || null},
        error: null,
        dirsError: null,
      },
    };
  } catch (error) {
    return {ok: false, code: 'workbench-summary-failed', message: error?.message || String(error)};
  }
}

async function ownedOptimizationAttempt({sessionId,cwd,runId,attempt}) {
  const result = await localWorkbenchSummary(sessionId,cwd,runId);
  if (!result.ok) throw Error(result.message);
  const identity = value => String(value || '').replace(/^session-/i,'').toLowerCase();
  const run = result.summary.rows.find(row => row.id === runId && identity(row.sessionId) === identity(sessionId));
  if (!run || !run.attemptRows?.some(row => row.n === attempt) || !run.evidenceDir) {
    throw Error(uiText('这次尝试不属于当前会话，或没有证据目录','This attempt does not belong to the conversation or has no evidence directory'));
  }
  const {target:root} = workbenchTarget({path:path.resolve(result.workspace,run.evidenceDir)},{allowDirectory:true});
  return {run,root,workspace:result.workspace,folder:`attempt-${String(attempt).padStart(2,'0')}`};
}

function showWindow(window, focus = true, raise = false) {
  if (secondaryTest) return require('./test-display.cjs').showSecondary(window, screen);
  window.show();
  if (raise) window.moveTop();
  if (focus) window.focus();
}

app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  showWindow(win);
});

/**
 * Installed application version for diagnostics and the update check.
 *
 * Packaged builds report the electron-builder stamped version through Electron. A
 * development launch of a bare main script (`electron src/main.cjs`) makes
 * `app.getVersion()` return Electron's own runtime version, so read the checkout
 * manifest instead; that is the same version a packaged build would carry.
 */
function appVersion() {
  if (app.isPackaged) return app.getVersion();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (typeof manifest.version === 'string' && manifest.version !== '') return manifest.version;
  } catch {}
  return app.getVersion();
}

const starterProject = require('../examples/starter.json').project;
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(starterProject)) throw Error('Invalid starter project name');

function prepareStarterProject() {
  const dshHome = path.join(userData, 'dsh-home');
  const pending = path.join(dshHome, 'pico-example.pending');
  if (fs.existsSync(path.join(dshHome, 'pico-example.initialized'))) return null;

  const folder = path.dirname(defaultConversationDirectory);
  const project = path.join(folder, starterProject);
  const workspaceFile = workspaceDetect.workspaceRegistryFile(dshHome);
  if (!fs.existsSync(pending) && fs.existsSync(workspaceFile)) {
    // A reinstall can reuse a profile that only has the generated default workspace.
    // Older builds left the example folder on disk when the user removed its project.
    if (fs.existsSync(project)) return null;
    const tables = storageDirs.readJsonSafe(workspaceFile)?.tables;
    const rows = Object.values(tables?.workspaces ?? {});
    if (rows.length !== 1) return null;
    const existing = workspaceDetect.storedProject(tables, rows[0])?.project;
    if (!existing) return null;
    const generatedDirectories = [defaultConversationDirectory, path.join(folder, 'ChipGO')];
    // The registry stores canonical paths, including macOS /private/var aliases.
    const matchesDefault = generatedDirectories.some(directory => {
      if (path.relative(directory, existing) === '') return true;
      return fs.existsSync(directory) && !fs.lstatSync(directory).isSymbolicLink() &&
        path.relative(fs.realpathSync(directory), existing) === '';
    });
    if (!matchesDefault) return null;
  }

  const firstProfile = !fs.existsSync(workspaceFile);
  const source = app.isPackaged
    ? path.join(process.resourcesPath, 'example-projects', starterProject)
    : path.join(__dirname, '../examples/projects', starterProject);
  fs.mkdirSync(dshHome, {recursive:true});
  // Keep the first-launch intent until the Host registers the project.
  fs.closeSync(fs.openSync(pending, 'a'));
  fs.mkdirSync(folder, {recursive:true});
  if (!fs.existsSync(project)) {
    const staged = fs.mkdtempSync(path.join(folder, '.pico-example-'));
    try {
      fs.cpSync(source, staged, {recursive:true});
      fs.renameSync(staged, project);
    } finally {
      fs.rmSync(staged, {recursive:true, force:true});
    }
  }
  if (firstProfile && !fs.existsSync(picoTutorialFile)) {
    profile.writeJsonAtomic(picoTutorialFile, {offered:true});
  }
  return fs.realpathSync(project);
}

const picoTutorialFile = path.join(userData, 'pico-tutorial.json');
function picoTutorialPending() {
  if (process.env.EDA_STUDIO_TEST_DATA && process.env.EDA_STUDIO_PICO_TUTORIAL !== '1') return false;
  const state = storageDirs.readJsonSafe(picoTutorialFile);
  return state?.offered === true && !state.dismissed && !['skipped','finished'].includes(state.status);
}

function picoTutorialState() {
  const dshHome = path.join(userData, 'dsh-home');
  const candidate = path.join(path.dirname(defaultConversationDirectory), starterProject);
  let project = null;
  try {
    if (fs.existsSync(path.join(dshHome, 'pico-example.initialized')) && fs.existsSync(path.join(candidate, 'orfs.json')))
      project = fs.realpathSync(candidate);
  } catch {}
  return {project, pending:!!project && picoTutorialPending()};
}

function autoWorkbenchLanding() {
  return !picoTutorialPending() && (process.env.EDA_STUDIO_AUTO_LANDING === '1' || !process.env.EDA_STUDIO_TEST_DATA);
}

async function startHost({recoverApi = true} = {}) {
  profile.assertProfileRoots(userData);
  let starterProject;
  try {
    starterProject = prepareStarterProject();
  } catch (error) {
    log('Could not prepare the starter project: ' + error.message);
  }
  // Repair BOM/corrupt profile JSON before the Host opens its storage units; otherwise
  // the workspace registry fails to load and the workspace/session/EDA plugin chain stays
  // unactivated (no workspace selection, no directory picker, no composer model controls).
  const repaired = profile.repairStorage(userData);
  if (repaired.settingsReset || repaired.workspaceReset) {
    log(`profile storage repaired settings=${repaired.settingsReset} workspace=${repaired.workspaceReset}`);
  }
  const prefs = profile.loadPrefs(userData);
  const {workspace, binding, detected} = runtimeSelection(prefs);
  const {managedHistoryWorkspaces} = require('./setup/managed-runtime.cjs');
  const historyWorkspaces = managedHistoryWorkspaces(userData,workspace);
  // The instance workspace retains history across engine switches. Keep
  // pre-component records in their verified original locations for viewing.
  if (historyWorkspaces.length && !managedInstance(workspace)) {
    const {restoreManagedHistory} = require('./restore-workbench-session.cjs');
    try {
      await restoreManagedHistory(workspace,historyWorkspaces,path.join(userData,'dsh-home'),
        (id,error)=>log(`History migration ${id}: ${error.message}`));
    } catch (error) { log('History migration unavailable: '+error.message); }
  }
  if (detected) {
    const saved = profile.saveSettings(userData, prefs, {workspace});
    if (Object.keys(saved.errors).length) log('EDA workspace auto-binding could not be saved');
    else log(`EDA workspace auto-bound ${workspace} source=${detected.source} project=${detected.project}`);
  }
  if (binding?.reason === 'shared-runtime-owner') {
    log(`EDA workspace bound to runtime owner ${workspace}; linked directory: ${binding.requested}`);
  } else if (!workspace) {
    log(`EDA workspace unbound: ${binding?.reason ?? 'no runtime checkout detected'}`);
  }
  if (apiOnly && !workspace) {
    throw Error(uiText('必须配置有效的 EDA 工具根目录', 'Configure a valid EDA engine root') +
      ` (${binding?.reason ?? 'no workspace'})`);
  }
  // A fresh installation must still expose Settings so the user can select the
  // checkout. The EDA host plugin stays inactive until a valid workspace is set.
  const root = path.join(profile.componentRoot(app), 'dsh-runtime');
  checkRuntimePackages(root);
  const node = app.isPackaged ? await packagedNode(process.resourcesPath) :
    sourceNode({npm_node_execpath:process.env.npm_node_execpath, PATH:sourcePath});
  let paths;
  try {
    paths = profile.ensureProfile(app, userData, prefs);
  } catch (error) {
    if (error.code !== 'UNAPPROVED_PLUGIN' || apiOnly || process.env.EDA_STUDIO_TEST_DATA) throw error;
    const choice = await dialog.showMessageBox({
      type:'warning',
      message:uiText('检测到未经核准的工作台插件配置', 'Unapproved workbench plugin configuration'),
      detail:uiText('仅备份并重置插件配置，保留会话和偏好设置。', 'Back up and reset plugin configuration only. Sessions and preferences will be kept.') + '\n' + error.message,
      buttons:[uiText('取消','Cancel'), uiText('重置插件配置','Reset plugin configuration')],
      defaultId:0, cancelId:0,
    });
    if (choice.response !== 1) throw error;
    profile.resetPluginConfiguration(userData);
    paths = profile.ensureProfile(app, userData, prefs);
  }
  profile.ensureEdaEnvironment(app, userData, workspace);
  const key = profile.providerKey(prefs, workspace);
  const launch = resolveLaunch({
    root, node, shellRoot: profile.runtimeRoot(app),
    dshHome:paths.dshHome,
    profile:profile.PROFILE_ID,
    patch:paths.patch,
    bootstrap:path.join(profile.pluginRoot(app), 'host-bootstrap.cjs'),
  });
  const env = profile.isolatedDshEnv({dshHome:launch.dshHome, workspace, key, customProvider:paths.customProvider});
  fs.mkdirSync(defaultConversationDirectory,{recursive:true});
  env.CHIPGO_DEFAULT_CONVERSATION_DIR = prefs.defaultWorkspace || defaultConversationDirectory;
  env.CHIPGO_STARTER_PROJECT = starterProject || '';
  env.EDA_STUDIO_PARSER_ROOT = app.isPackaged ? path.join(process.resourcesPath, 'attachment-parsers') :
    path.join(profile.runtimeRoot(app), '.runtime', 'parser-deps');
  env.DSH_BUNDLED_SKILL_DIR = path.join(profile.runtimeRoot(app), 'builtin-skills');
  env.CHIPGO_MANUAL_BUNDLE = manualPaths.bundle;
  env.CHIPGO_USER_MANUALS = manualPaths.userDir;
  env.EDA_STUDIO_VERSION = appVersion();
  if (checkingComponents) env.CHIPGO_COMPONENT_TRIAL = componentSet.id;
  // Node's versioned bytecode cache avoids recompiling the Host dependency graph
  // on every launch. Node invalidates entries when source or V8 changes.
  env.CHIPGO_TOOLCHAIN_REGISTRY = process.env.CHIPGO_TOOLCHAIN_REGISTRY || path.join(userData,'eda-environment','toolchains.json');
  env.CHIPGO_FLOW_REGISTRY_DEFAULT = path.join(userData, 'eda-environment', 'flow-registry.json');
  env.CHIPGO_EXECUTION_TARGET_FILE = path.join(userData, 'eda-environment', 'execution-target.json');
  env.NODE_COMPILE_CACHE = path.join(userData, 'host-compile-cache');
  hostInfo = {workspace, historyWorkspaces, binding, prefs, paths, bin:launch.bin, env, provider: paths.customProvider ? 'eda-gateway' : 'deepseek-official', model: prefs.model};
  removeApiDiscovery();
  host = new DshHost({
    uiText,
    ...launch,
    env,
    logFile: path.join(userData, 'dsh-host.log'),
    onNativeRequest: nativeApi,
    onExit: info => {
      if (quitting) return;
      log(`host exited unexpectedly code=${info.code} signal=${info.signal}`);
      if (!checkingComponents) void handleHostFailure(info);
    },
  });
  const starting = host;
  const url = await starting.start();
  log(`host ready ms=${Math.round(performance.now() - startupAt)} ${url.replace(/token=[^&]+/, 'token=<redacted>')}`);
  // The settings-only/unbound screen intentionally has no EDA plugin or API;
  // only enforce the health check once a workspace is actually selected.
  const api = workspace || apiOnly ? await waitForApi(starting.proc?.pid) : {disabled: true};
  if (quitting || host !== starting) return url;
  if (api.error) {
    log(`[api] ${api.error}`);
    if (recoverApi) {
      log('[api] restarting Host once to recover a stale or missing local API');
      await host.stop();
      host = null;
      hostInfo = null;
      return startHost({recoverApi: false});
    }
    await starting.stop();
    host = null;
    hostInfo = null;
    throw Error(api.error);
  } else if (!api.disabled) {
    log(`[api] ready ${api.connection.url}`);
  }
  return url;
}

async function handleHostFailure(info) {
  if (apiOnly) { app.exit(1); return; }
  if (!win || win.isDestroyed()) return;
  const exitCode = info.code ?? uiText('未知', 'unknown');
  const signal = info.signal ? uiText(`（${info.signal}）`, ` (${info.signal})`) : '';
  const hostLog = path.join(userData, 'dsh-host.log');
  const detail = [
    uiText(`退出码：${exitCode}${signal}`, `Exit code: ${exitCode}${signal}`),
    info.stderr ? uiText('错误输出：\n', 'stderr:\n') + info.stderr.slice(-1800) : uiText('没有额外错误输出。', 'No additional error output.'),
    uiText(`完整日志：${hostLog}`, `Full log: ${hostLog}`),
  ].join('\n\n');
  const choice = await dialog.showMessageBox(win, {
    type: 'error',
    title: uiText('ChipGO 运行服务已退出', 'ChipGO service stopped'),
    message: uiText('工作台运行服务意外退出。可以重启服务以重新打开工作台。', 'The workbench service stopped unexpectedly. Restart the service to reopen the workbench.'),
    detail,
    buttons: uiLanguage() === 'zh' ? ['重启服务', '退出'] : ['Restart service', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (choice.response === 0) {
    try {
      await startHost();
      if (win.isDestroyed()) return;
      await win.loadURL(host.url);
    } catch (error) {
      dialog.showErrorBox(uiText('无法重启工作台服务', 'Could not restart the workbench service'), error.message);
    }
  } else {
    app.quit();
  }
}

function errorPage(message) {
  const escaped = String(message).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const title = uiText('ChipGO 无法启动', 'ChipGO failed to start');
  const intro = uiText('工作台未能加载。请查看下方诊断信息。', 'The workbench could not load. See the diagnostic details below.');
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="${uiLanguage()}"><meta charset="utf-8"><style>body{font:14px/1.7 system-ui,sans-serif;padding:48px;color:#222}h1{font-size:20px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f5f5;padding:16px;border-radius:8px;max-height:50vh;overflow:auto}</style><h1>${title}</h1><p>${intro}</p><pre>${escaped}</pre>`)}`;
}

// Startup experience: the EDA splash owns the whole boot. It shows a progress bar while
// the Host starts, and a brand overlay covers the official UI until the EDA client plugin
// is active, so the official Harness loading screen never appears.
const startupOverlay = (() => {
  try {
    return require('./startup-overlay.cjs');
  } catch {
    return null;
  }
})();
// Every Host document owns its own overlay and readiness lifetime.
let bootDocument = 0;
let officialLoadingCssKey = null;
// This progress belongs to the whole launch, not either of its two documents.
const {stages:startupStages, toolchainFilePercent} = require('./startup-stages.cjs');
let bootProgress = 0;
let bootStage = 'launch';

async function startupProgress(stage, percent = startupStages[stage].percent) {
  if (percent < bootProgress || (stage === bootStage && percent === bootProgress)) return;
  bootProgress = percent;
  bootStage = stage;
  if (!win || win.isDestroyed() || !startupOverlay) return;
  try {
    await win.webContents.executeJavaScript(startupOverlay.startupProgressScript(bootProgress, bootStage));
  } catch {}
}

async function injectBootOverlay() {
  if (!win || win.isDestroyed() || !startupOverlay) return;
  try {
    if (officialLoadingCssKey === null && typeof win.webContents.insertCSS === 'function') {
      officialLoadingCssKey = await win.webContents.insertCSS(startupOverlay.HIDE_OFFICIAL_LOADING_CSS);
    }
    await win.webContents.executeJavaScript(startupOverlay.bootOverlayScript(bootAppearance()));
    await startupProgress('interface', 90);
  } catch {}
}

/** Keep the branded overlay until the EDA client plugin reports active, then reveal the UI. */
async function waitForUiReadyAndReveal() {
  if (!win || win.isDestroyed() || !startupOverlay) return;
  const wc = win.webContents;
  const documentId = bootDocument;
  const deadline = Date.now() + 90000;
  const autoLanding = autoWorkbenchLanding();
  let ready = false;
  while (Date.now() < deadline && !quitting) {
    if (documentId !== bootDocument || wc.isDestroyed()) return;
    let active = false;
    try {
      active = await wc.executeJavaScript(`Boolean(globalThis.__EDA_DSH_CLIENT__?.bridge && (
        document.querySelector('[data-eda-workbench-status=ready], [data-eda-workbench-status=error]') ||
        (!document.querySelector('[data-eda-workbench]') && document.querySelector('[contenteditable=true]') &&
         !(${autoLanding} && document.querySelector('[class*="_headline"]')))
      ))`);
    } catch {
      return;
    }
    if (active) { ready = true; break; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  if (!ready) {
    await win.loadURL(errorPage(uiText('工作台加载超时，请重启应用。', 'Workbench loading timed out. Please restart the application.')));
    return;
  }
  try {
    await startupProgress('finishing');
    await wc.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  } catch { return; }
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  await startupProgress('ready');
  // Let the fill actually reach its endpoint before revealing the usable page.
  await new Promise(resolve => setTimeout(resolve, 380));
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  try {
    await wc.executeJavaScript(startupOverlay.removeOverlayScript());
  } catch {}
  // Keep the upstream splash suppression stylesheet installed for the lifetime
  // of this document. Removing it lets the native Harness loader flash during
  // late route changes.
  log(`ui ready ms=${Math.round(performance.now() - startupAt)}`);
}

/**
 * Drop auth cookies left behind by earlier launches.
 *
 * The official Host binds its token to the random port it picks and writes a fresh
 * `dsh-auth-<token>` cookie for 127.0.0.1 on every start; old cookies are never reused and
 * the Host never removes them. After enough launches they exceed the Host's request-header
 * limit, so every page request fails with HTTP 431 and the window stays blank (observed
 * after about 70 launches). Prune them before the UI loads; this launch sets a fresh one.
 */
async function pruneStaleAuthCookies() {
  try {
    const jar = session.defaultSession.cookies;
    const cookies = await jar.get({url: 'http://127.0.0.1'});
    let removed = 0;
    for (const cookie of cookies) {
      if (!/^dsh-auth-/.test(String(cookie.name || ''))) continue;
      const host = String(cookie.domain || '').replace(/^\./, '');
      if (!host) continue;
      const origin = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
      try {
        await jar.remove(origin, cookie.name);
        removed += 1;
      } catch {}
    }
    if (removed > 0) log(`pruned ${removed} stale host auth cookies`);
  } catch (error) {
    log('cookie prune failed: ' + (error?.message || error));
  }
}

function applyBrandIcon(window) {
  const source = appIcon;
  const bytes = fs.readFileSync(source);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  let icon = source;
  if (process.platform === 'win32') {
    // Explorer caches icon paths. Content-addressed copies invalidate only our
    // brand image; never reset the user's global icon cache or restart Explorer.
    const directory = path.join(userData, 'brand-icons');
    fs.mkdirSync(directory, {recursive:true});
    icon = path.join(directory, `chipgo-${digest.slice(0,16)}.ico`);
    if (!fs.existsSync(icon)) fs.writeFileSync(icon, bytes);
    const quote = value => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
    const args = app.isPackaged ? [process.execPath] : [process.execPath, __filename, '--eda-profile=' + userData];
    window.setAppDetails({appId:desktopAppId, appIconPath:icon, appIconIndex:0,
      relaunchCommand:args.map(quote).join(' '), relaunchDisplayName:app.isPackaged ? 'ChipGO' : uiText('ChipGO（源码测试版）', 'ChipGO (Source test build)')});
  }
  window.setIcon(icon);
  app.dock?.setIcon(source);
  return {ok:true, icon, sha256:digest, taskbar:process.platform === 'win32'};
}

const useWindowCaption = ['win32', 'linux'].includes(process.platform);
function captionColors() {
  return {color:'#00000000', symbolColor:bootAppearance().dark ? '#e4ebf3' : '#233649', height:36};
}
function updateCaptionColors() {
  if (useWindowCaption && win && !win.isDestroyed()) win.setTitleBarOverlay(captionColors());
}

async function createWindow(url) {
  const windowTitle = app.isPackaged
    ? uiText('ChipGO（芯片设计工作台）', 'ChipGO (Chip Design Workbench)')
    : uiText('ChipGO（源码测试版）', 'ChipGO (Source Build)');
  const icon = appIcon;
  app.dock?.setIcon(icon);
  win = new BrowserWindow({
    width: 1460,
    height: 940,
    minWidth: 840,
    minHeight: 640,
    show: false,
    backgroundColor: bootAppearance().dark ? '#111b22' : '#eef3f6',
    title: windowTitle,
    ...(useWindowCaption ? {titleBarStyle:'hidden', titleBarOverlay:captionColors()} : {}),
    icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.bundle.cjs'),
      backgroundThrottling:false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (useWindowCaption) {
    const window = win;
    const notify = () => window.webContents.send('chipgo:caption-fullscreen',window.isFullScreen());
    window.on('enter-full-screen',notify);
    window.on('leave-full-screen',notify);
  }
  applyBrandIcon(win);
  win.removeMenu();
  // The official frontend owns document.title for its own branding; this desktop
  // is the EDA product, so keep the native window title stable.
  win.webContents.on('before-input-event', event => {if (checkingComponents) event.preventDefault();});
  win.on('page-title-updated', event => {
    event.preventDefault();
    win.setTitle(windowTitle);
  });
  win.webContents.setWindowOpenHandler(({url: target}) => {
    if (/^https?:/i.test(target)) void shell.openExternal(target);
    return {action: 'deny'};
  });
  const guardNavigation = (event, target) => {
    if (!isHostUrl(target, host?.url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.on('will-redirect', guardNavigation);
  win.webContents.on('preload-error', (_event, file, error) => log(`preload error ${file}: ${error.message}`));
  win.once('ready-to-show', () => {showWindow(win, false); log(`window ready ms=${Math.round(performance.now() - startupAt)}`);});
  // Cover the official UI as soon as the Host page is ready; the overlay is idempotent and
  // is removed once the EDA client plugin activates.
  win.webContents.on('dom-ready', () => {
    const contents = win.webContents;
    if (!isHostUrl(contents.getURL(), host?.url)) return;
    void injectBootOverlay().then(async () => {
      if (!checkingComponents && !contents.isDestroyed() && !await restoreUpdateDrafts(contents)) await waitForUiReadyAndReveal();
    });
  });
  // Inserted CSS is scoped to the current document. Re-arm it after every Host
  // navigation so a restart cannot expose the upstream Harness splash.
  win.webContents.on('did-start-loading', () => {
    officialLoadingCssKey = null;
    bootDocument += 1;
    // A later reload is a new cycle; the splash → Host handoff is not.
    if (bootProgress === 100) {
      bootProgress = 0;
      bootStage = 'launch';
    }
  });
  win.on('closed', () => {win = null;});
  if (process.env.EDA_STUDIO_DSH_DEVTOOLS === '1') win.webContents.openDevTools({mode: 'detach'});
  if (url) await win.loadURL(url);
  else {
    await win.loadFile(path.join(__dirname, 'startup.html'));
    // The startup splash ships bilingual copy switched by `html[lang]`; adopt the
    // application locale before the first paint of the loading state.
    try {
      await win.webContents.executeJavaScript(`document.documentElement.lang = ${JSON.stringify(uiLanguage() === 'zh' ? 'zh-CN' : 'en')};`);
    } catch {}
  }
}

function bootAppearance() {
  const prefs = profile.loadPrefs(userData);
  return {appearanceTheme:prefs.appearanceTheme, reduceTransparency:prefs.reduceTransparency,
    progress:bootProgress, stage:bootStage,
    dark:prefs.appearanceColorScheme === 'dark' || (prefs.appearanceColorScheme !== 'light' && nativeTheme.shouldUseDarkColors)};
}
// Read-only startup snapshot: accessible only to our own main-frame preload.
ipcMain.on('eda:boot-appearance', (event) => {
  const url = event.senderFrame?.url || '';
  const startupUrl = require('node:url').pathToFileURL(path.join(__dirname, 'startup.html')).href;
  event.returnValue = event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame &&
    (url === startupUrl || isHostUrl(url, host?.url)) ? {...bootAppearance(), fullScreen:win.isFullScreen(), locale:uiLanguage() === 'zh' ? 'zh-CN' : 'en', sessionIds:sessionStore.startupSessionIds(hostInfo?.paths?.dshHome || path.join(userData,'dsh-home'))} : {};
});
async function qualifyDesktop() {
  const current=host;
  const pid=current?.proc?.pid;
  const selected=await checkHostConnection(apiDiscoveryFile(),{pid});
  if (!selected || !pid) throw Error('TRIAL_HOST_IDENTITY');
  const deadline=Date.now()+60000;
  while(true) {
    if (quitting || !win || win.isDestroyed() || host!==current || current.proc?.pid!==pid)
      throw Error('TRIAL_INTERRUPTED');
    let timer;
    const ready=await Promise.race([
      win.webContents.executeJavaScript(
        'Boolean(window.__EDA_DSH_CLIENT__?.active && window.__EDA_DSH_CLIENT__?.bridge?.bridgeApi===1)'),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('TRIAL_BRIDGE')),Math.max(1,deadline-Date.now()));}),
    ]).finally(()=>clearTimeout(timer));
    if (ready) break;
    if (Date.now()>deadline) throw Error('TRIAL_BRIDGE');
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  const {probeTrial}=require('./runtime/desktop-components.cjs');
  await probeTrial(async (route,payload)=>{
    const options=payload ? {method:'POST',body:JSON.stringify(payload),headers:{
      'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID(),
    }} : {};
    if (route==='/v1/ui/environment-check') {
      options.headers['X-EDA-Operator-Token']=fs.readFileSync(path.join(path.dirname(selected.file),'operator-token'),'utf8').trim();
    }
    const response=await fetchLocalApi(selected,route,{...options,timeoutMs:15000});
    return {status:response.status,body:await response.json()};
  },pid,componentSet.expectedSessions);
  if (quitting || !win || win.isDestroyed() || current.proc?.pid!==pid || current!==host)
    throw Error('TRIAL_INTERRUPTED');
  componentSet.commit();
  await current.openTrial(componentSet.id);
  checkingComponents=false;
  log('Component trial healthy '+componentSet.id);
  // Refresh capability menus and the session list after lifting the write guard.
  win.webContents.reload();
}

app.on('will-quit',()=>componentSet?.close());

app.whenReady().then(async () => {
  if (!ownsInstance) return;
  try {
    profile.assertProfileRoots(userData);
  } catch (error) {
    if (!apiOnly && !process.env.EDA_STUDIO_TEST_DATA) dialog.showErrorBox('ChipGO', error.message);
    console.error(error.message);
    app.exit(1);
    return;
  }
  nativeApi = require('./native-api.cjs').createNativeApi({
    directory:path.join(userData, 'dsh-home/eda-agent-api/desktop-jobs'), handlers:nativeHandlers,
  });
  nativeTheme.on('updated',updateCaptionColors);
  await pruneStaleAuthCookies();
  // Native file access is restricted to this window's current Host main frame.
  const trialReads = new Set(['bootstrap','settings','workspace','workbench-health','read-workbench-summary','storage-info','appearance']);
  const handle = (channel, action) => {
    const handler = (...args) => {
      if (checkingComponents && !trialReads.has(channel.replace('eda-desktop:','')))
        throw Error('COMPONENT_TRIAL');
      return action(...args);
    };
    nativeHandlers.set(channel, handler);
    ipcMain.handle(channel, async (event, ...args) => {
      assertDesktopSender(event, win, host?.url);
      try {return await handler(event, ...args);}
      catch(error){
        if(['eda-desktop:read-workbench-file','eda-desktop:read-workbench-bytes','eda-desktop:list-workbench-files'].includes(channel) && error?.code)return {ok:false,code:error.code,message:error.message};
        throw error;
      }
    });
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(canUseWorkbenchPermission(wc, win, host?.url, permission, details.requestingUrl, details.isMainFrame));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin, details) =>
    canUseWorkbenchPermission(wc, win, host?.url, permission, origin, details.isMainFrame));
  handle('eda-desktop:bootstrap', () => ({
    bridgeApi: 1,
    productName:'ChipGO',
    mode: 'dsh',
    version: appVersion(),
    platform: process.platform,
    arch: process.arch,
    canInstallUpdate: process.platform === 'win32' || process.platform === 'darwin' || ubuntuUpdateAvailable(),
    // Public release endpoint override for mirrors and local fixtures. The renderer
    // validates it and silently falls back to the official GitHub API when unusable;
    // an invalid value must never affect startup or the update prompt.
    releaseApi: (() => {
      const value = releaseApiOverride();
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    })(),
    workspace: hostInfo?.workspace || null,
    workspaceBinding: hostInfo?.binding || null,
    picoTutorial: picoTutorialState(),
    deletedSessionIds: (() => {
      const directory = path.join(hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home'), 'eda-agent-api', 'deleted-sessions');
      try {
        // Session ids are normally UUIDs, but imported and legacy sessions may use
        // another validated DSH id. Keep every tombstone visible to the renderer so
        // a deleted row cannot return just because its id is not UUID-shaped.
        return fs.readdirSync(directory).filter(name => /^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}\.json$/i.test(name)).map(name => name.slice(0, -5));
      } catch {
        return [];
      }
    })(),
    archivedSessionIds: (() => {
      const file = path.join(hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home'), 'storages', 'workspace.json');
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(value?.global?.archivedSessionIds) ? value.global.archivedSessionIds.filter(id => typeof id === 'string') : [];
      } catch {
        return [];
      }
    })(),
    hostMode: 'official-web',
    provider: hostInfo?.provider || null,
    model: hostInfo?.model || null,
    // Production boot lands on the EDA workbench; automated runs keep the plain
    // official landing so UI specs can drive the conversation surface deterministically.
    autoLanding: autoWorkbenchLanding(),
    hostLog: path.join(userData, 'dsh-host.log'),
    shellLog: logFile,
    environmentManifest: path.join(userData, 'eda-environment', 'environment.json'),
  }));
  handle('eda-desktop:save-pico-tutorial', (_event, status) => {
    if (!['skipped','finished'].includes(status)) throw Error('Invalid example tutorial status');
    const saved = storageDirs.readJsonSafe(picoTutorialFile);
    if (!saved?.offered) return false;
    profile.writeJsonAtomic(picoTutorialFile, {offered:true, status});
    return true;
  });
  for(const method of require('../../plugins/dsh/agent/src/desktop-contract.cjs').presentationMethods)handle('eda-desktop:'+method,(_event,args)=>presentationApi(method,args));
  handle('eda-desktop:clear-cache', async () => {
    const browserSession = session.defaultSession;
    const bytesBefore = await browserSession.getCacheSize();
    await browserSession.clearCache();
    await browserSession.clearCodeCaches({urls: []});
    return {ok: true, bytesBefore, bytesAfter: await browserSession.getCacheSize()};
  });
  const currentWindow=()=>{
    if(!win || win.isDestroyed())throw Object.assign(Error('No application window; launch without --api-only'),{code:'WINDOW_UNAVAILABLE'});
    return win;
  };
  const showLayoutWindow = require('./layout-window.cjs').createLayoutWindow({
    viewerFile: path.join(profile.componentRoot(app), 'chipgo-workbench/layout-window.html'),
    showWindow,
    getParent: currentWindow, appearance: bootAppearance, text: uiText,
    resolveEvidence: (path, allowDirectory=false) => workbenchTarget({path},{allowDirectory}).target,
    icon: appIcon,
  });
  handle('eda-desktop:layout-window', (_event, ...args) => showLayoutWindow(...args));
  const windowState=()=>({ok:true,contentBounds:currentWindow().getContentBounds(),zoomFactor:currentWindow().webContents.getZoomFactor(),title:currentWindow().getTitle(),maximized:currentWindow().isMaximized(),minimized:currentWindow().isMinimized(),fullScreen:currentWindow().isFullScreen(),visible:currentWindow().isVisible(),focused:currentWindow().isFocused()});
  handle('eda-desktop:window-state',windowState);
  handle('eda-desktop:caption-menu',(_event,args={})=>{
    const {menus,commands}=require('./window-caption-menu.cjs');
    const {action,command,menu}=args;
    if(action==='run'){
      if(!commands.includes(command))throw Error('Unknown caption menu command');
      const contents=currentWindow().webContents;
      const edit={undo:'undo',redo:'redo',cut:'cut',copy:'copy',paste:'paste','select-all':'selectAll'};
      if(Object.hasOwn(edit,command)){contents[edit[command]]();return {ok:true};}
      if(['zoom-in','zoom-out','zoom-reset'].includes(command)){
        const level=command==='zoom-reset'?0:contents.getZoomLevel()+(command==='zoom-in'?1:-1);
        contents.setZoomFactor(Math.min(2,Math.max(.5,1.2**level)));
        return {zoomFactor:contents.getZoomFactor()};
      }
    }else if(action==='open'){
      if(!Object.hasOwn(menus,menu))throw Error('Unknown caption menu');
    }else if(action!=='state' && action!=='close')throw Error('Unknown caption menu action');
    return presentationApi('caption-menu',args);
  });
  handle('eda-desktop:set-window',async(_event,args={})=>{
    if(!args || typeof args!=='object' || Array.isArray(args))throw Error('Expected an arguments object');
    if(args.state!==undefined && !['normal','maximized','minimized','fullscreen'].includes(args.state))throw Error('Unknown window state');
    if(args.focus!==undefined && typeof args.focus!=='boolean')throw Error('focus must be a boolean');
    for(const [key,min,max] of [['width',840,3840],['height',640,2160],['zoomFactor',0.5,2]]){
      if(args[key]!==undefined && (!Number.isFinite(args[key]) || args[key]<min || args[key]>max))throw Error(`${key} must be between ${min} and ${max}`);
    }
    if(args.focus===true && (!win || win.isDestroyed()) && host?.url)await createWindow(host.url);
    const window=currentWindow(),[width,height]=window.getContentSize();
    if(args.width!==undefined || args.height!==undefined || args.state==='normal'){
      window.setFullScreen(false);
      if(window.isMinimized())window.restore();
      if(window.isMaximized())window.unmaximize();
    }
    if(args.width!==undefined || args.height!==undefined){
      if(secondaryTest)window.setOpacity(0);
      window.setContentSize(Math.round(args.width??width),Math.round(args.height??height));
      if(secondaryTest)showWindow(window, false);
    }
    if(args.zoomFactor!==undefined)window.webContents.setZoomFactor(args.zoomFactor);
    if(args.state==='maximized')window.maximize();
    if(args.state==='minimized')window.minimize();
    if(args.state==='fullscreen')window.setFullScreen(true);
    if(args.focus===true){
      if(window.isMinimized())window.restore();
      if (!secondaryTest) window.setSkipTaskbar(false);
      showWindow(window, true, true);
    }
    return windowState();
  });
  handle('eda-desktop:refresh-brand-icon', () => applyBrandIcon(currentWindow()));
  handle('eda-desktop:capture-taskbar', async () => {
    if (process.platform !== 'win32') return {ok:false, code:'unsupported-platform'};
    const display = screen.getDisplayMatching(currentWindow().getBounds());
    const b = display.bounds, w = display.workArea;
    const gaps = [
      {x:0,y:0,width:b.width,height:w.y-b.y},
      {x:0,y:w.y+w.height-b.y,width:b.width,height:b.y+b.height-w.y-w.height},
      {x:0,y:0,width:w.x-b.x,height:b.height},
      {x:w.x+w.width-b.x,y:0,width:b.x+b.width-w.x-w.width,height:b.height},
    ].filter(r=>r.width>0 && r.height>0).sort((a,b)=>b.width*b.height-a.width*a.height);
    if (!gaps.length) return {ok:false, code:'taskbar-not-visible'};
    const sources = await desktopCapturer.getSources({types:['screen'], thumbnailSize:{width:Math.round(b.width*display.scaleFactor),height:Math.round(b.height*display.scaleFactor)}});
    const source = sources.find(item=>item.display_id===String(display.id));
    if (!source || source.thumbnail.isEmpty()) return {ok:false, code:'capture-unavailable'};
    const size=source.thumbnail.getSize(), r=gaps[0], sx=size.width/b.width, sy=size.height/b.height;
    const crop=source.thumbnail.crop({x:Math.round(r.x*sx),y:Math.round(r.y*sy),width:Math.round(r.width*sx),height:Math.round(r.height*sy)});
    return {ok:true,mediaType:'image/png',...crop.getSize(),data:crop.toPNG().toString('base64')};
  });
  handle('eda-desktop:capture',async(event,args={})=>{
    const window=currentWindow();
    if(!isHostUrl(window.webContents.getURL(),host?.url))throw Error('Host page is not ready');
    if(event.api && args.target==='layout')return showLayoutWindow('capture');
    const snapshot=await window.webContents.capturePage();
    return {ok:true,mediaType:'image/png',width:snapshot.getSize().width,height:snapshot.getSize().height,data:snapshot.toPNG().toString('base64')};
  });
  handle('eda-desktop:loading-preview', async (_event, args = {}) => {
    const window = currentWindow();
    await window.webContents.executeJavaScript(startupOverlay.removeOverlayScript());
    if (args.visible) {
      const stage = args.stage ?? 'images';
      const progress = args.stage ? startupStages[stage].percent : 65;
      await window.webContents.executeJavaScript(startupOverlay.bootOverlayScript({...bootAppearance(), stage, progress}));
    }
    return {ok:true, visible:args.visible, preview:true};
  });
  handle('eda-desktop:reload-ui', () => {
    const window = currentWindow();
    if (!isHostUrl(window.webContents.getURL(), host?.url)) throw Error('Host page is not ready');
    setTimeout(() => {if (!window.isDestroyed()) window.webContents.reload();}, 250);
    return {ok:true, hostRetained:true};
  });
  handle('eda-desktop:settings', () => {
    const prefs = profile.loadPrefs(userData);
    const {workspace, binding} = runtimeSelection(prefs);
    return {ok: true, settings: {...profile.publicSettings(prefs, workspace), componentSet:componentSet?.status(), defaultConversationDirectory, workspaceBinding: binding}};
  });
  handle('eda-desktop:save-settings', (_event, incoming = {}) => {
    const current = profile.loadPrefs(userData);
    const result = profile.saveSettings(userData, current, incoming);
    const {workspace, binding} = runtimeSelection(result.prefs);
    const settings = {...profile.publicSettings(result.prefs, workspace), componentSet:componentSet?.status(), defaultConversationDirectory, workspaceBinding: binding};
    if (Object.keys(result.errors).length === 0) {
      if (incoming.appearanceColorScheme !== undefined) updateCaptionColors();
      log(`settings saved provider=${settings.providerMode} model=${settings.model} workspace=${workspace || '<none>'}`);
    }
    return {ok: Object.keys(result.errors).length === 0, errors: result.errors, settings};
  });
  // Detect the EDA runtime checkout from the recent project list so Settings can offer a
  // one-click binding instead of requiring the user to browse the filesystem.
  handle('eda-desktop:detect-edaworkspace', () => {
    const prefs = profile.loadPrefs(userData);
    const {workspace: current, binding} = runtimeSelection(prefs);
    const registryFile = workspaceDetect.workspaceRegistryFile(hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home'));
    const candidates = workspaceDetect.detectWorkspaceCandidates({prefs, registryFile});
    log(`workspace detection requested current=${current || '<none>'} candidates=${candidates.length}`);
    return {ok: true, current: current || null, binding, candidates};
  });
  handle('eda-desktop:pick-directory', async (_event, options = {}) => {
    const defaultPath = profile.loadPrefs(userData).defaultWorkspace || defaultConversationDirectory;
    const result = await dialog.showOpenDialog(win, {title: options.title || uiText('选择目录', 'Choose a directory'), defaultPath, properties: ['openDirectory']});
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  handle('eda-desktop:pick-files', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(win, {title: options.title || uiText('选择文件', 'Choose files'), properties: ['openFile', 'multiSelections']});
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  // Conversation/data directory: the profile (settings, sessions, attachments) can live
  // outside AppData. A packaged install defaults to <install dir>/user-data; changing the
  // directory copies the profile and asks for a restart.
  handle('eda-desktop:storage-info', () => ({
    ok: true,
    dataDir: app.getPath('userData'),
    baseDir: baseUserData,
    distribution,
    defaultDir: storageDirs.defaultDataDir(app),
    installDir: app.isPackaged ? path.dirname(app.getPath('exe')) : null,
    relocated: path.resolve(app.getPath('userData')) !== path.resolve(baseUserData),
    canRelocate: !process.env.EDA_STUDIO_TEST_DATA,
    pointerFile: path.join(baseUserData, storageDirs.POINTER_FILE),
  }));
  handle('eda-desktop:storage-choose', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: uiText('选择对话与数据的存放目录', 'Choose the conversation data directory'),
      defaultPath: app.getPath('userData'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  handle('eda-desktop:storage-set', (_event, incoming = {}) => {
    if (process.env.EDA_STUDIO_TEST_DATA) {
      return {ok: false, code: 'test-profile', message: uiText('测试配置下不能修改数据目录', 'The data directory cannot be changed in a test profile')};
    }
    const target = typeof incoming.dir === 'string' && path.isAbsolute(incoming.dir.trim()) ? path.resolve(incoming.dir.trim()) : '';
    if (!target || !path.isAbsolute(target)) {
      return {ok: false, code: 'invalid-dir', message: uiText('请选择有效的绝对路径', 'Choose a valid absolute directory')};
    }
    try {
      const current = app.getPath('userData');
      storageDirs.scheduleMigration(baseUserData,current,target);
      return {ok:true, dir:target, restartRequired:path.resolve(current) !== target};
    } catch (error) {
      return {ok: false, code: 'storage-failed', message: error?.message || String(error)};
    }
  });
  handle('eda-desktop:relaunch', () => {
    app.relaunch();
    app.quit();
    return {ok: true};
  });
  // Project spec file and design-input listing. The renderer only supplies a
  // project directory (never a file path); project-files.cjs owns the file
  // naming, containment checks and bounded validation. Logs stay path-only.
  const projectPayload = incoming => (incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : null);
  const logProjectPath = value => {
    try { return String(JSON.stringify(value)).slice(0, 512); } catch { return '<unprintable>'; }
  };
  handle('eda-desktop:read-spec', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('read-spec rejected invalid payload');
      return {ok: false, error: {code: 'invalid-payload', message: uiText('无效的规格读取请求', 'Invalid spec read request')}};
    }
    try {
      const result = projectFiles.readSpecFile({cwd: payload.cwd});
      log(`read-spec ok=${result.ok === true} cwd=${logProjectPath(payload.cwd)}${result.ok ? ` bytes=${result.bytes}` : ` code=${result.code}`}`);
      return result;
    } catch (error) {
      log(`read-spec internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`);
      return {ok: false, error: {code: 'internal', message: uiText('读取规格文件时发生内部错误', 'Internal error while reading the spec file')}};
    }
  });
  handle('eda-desktop:resolve-spec-sources', (event, incoming = {}) => {
    if(event?.api && !nativePathAllowed(incoming.cwd))throw Error(uiText('项目目录不可用','Project folder is unavailable'));
    try { return projectFiles.resolveSpecSources(projectPayload(incoming) || {}); }
    catch { return {ok:false,code:'unreadable',entries:[]}; }
  });
  handle('eda-desktop:write-spec', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('write-spec rejected invalid payload');
      return {ok: false, error: {code: 'invalid-payload', message: uiText('无效的规格写入请求', 'Invalid spec write request')}};
    }
    try {
      const result = projectFiles.writeSpecFile({cwd: payload.cwd, spec: payload.spec});
      if (result.ok) log(`write-spec ok cwd=${logProjectPath(payload.cwd)} bytes=${result.bytes} backup=${result.backupPath ? 'yes' : 'no'}`);
      else if (result.errors) log(`write-spec rejected cwd=${logProjectPath(payload.cwd)} fields=${Object.keys(result.errors).join('|')}`);
      else log(`write-spec failed cwd=${logProjectPath(payload.cwd)} code=${result.code}`);
      return result;
    } catch (error) {
      log(`write-spec internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`);
      return {ok: false, error: {code: 'internal', message: uiText('写入规格文件时发生内部错误', 'Internal error while writing the spec file')}};
    }
  });
  handle('eda-desktop:list-design-inputs', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('list-design-inputs rejected invalid payload');
      return {ok: false, error: {code: 'invalid-payload', message: uiText('无效的设计输入列表请求', 'Invalid design input list request')}};
    }
    try {
      const result = projectFiles.listProjectDesignInputs({cwd:payload.cwd,sessionId:payload.sessionId,workspace:workbenchWorkspace()});
      log(`list-design-inputs ok=${result.ok === true} cwd=${logProjectPath(payload.cwd)}${result.ok ? ` entries=${result.entries.length}` : ` code=${result.code}`}`);
      return result;
    } catch (error) {
      log(`list-design-inputs internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`);
      return {ok: false, error: {code: 'internal', message: uiText('读取设计输入列表时发生内部错误', 'Internal error while listing design inputs')}};
    }
  });
  handle('eda-desktop:read-design-input', async (_event, incoming = {}) => {
    const result = await projectFiles.readProjectDesignInput({...incoming,workspace:workbenchWorkspace()});
    return result.ok ? result : {...result, message:uiText('无法预览此设计输入，请检查文件是否存在且为项目内的文本文件。', 'Cannot preview this design input. Check that it exists and is a text file inside the project.')};
  });
  handle('eda-desktop:project-file-tree', async (_event,incoming={})=>{
    if(!nativePathAllowed(incoming.cwd))throw Error(uiText('项目目录不可用','Project folder is unavailable'));
    try{return await projectFiles.projectFileTree(incoming);}
    catch(error){
      if(incoming.mode==='list'&&error?.code==='ENOENT')return {ok:false,code:'project-tree-folder-missing',message:uiText('项目目录不存在','Project folder does not exist')};
      throw Error(uiText('无法读取此项目文件或目录','Cannot read this project file or folder'));
    }
  });
  handle('eda-desktop:read-workbench-summary', async (_event, incoming = {}) => localWorkbenchSummary(incoming?.sessionId, incoming?.cwd, incoming?.detailRunId, incoming?.progressOnly));
  handle('eda-desktop:restore-workbench-session', async (_event, incoming = {}) => {
    const sourceWorkspace = workbenchEvidenceRoots().find(root => root === path.resolve(incoming.sourceWorkspace || ''));
    if (!sourceWorkspace) throw Error('Source must be a registered EDA workspace');
    const {restoreWorkbenchSession} = require('./restore-workbench-session.cjs');
    return restoreWorkbenchSession({...incoming, sourceWorkspace, workspace:workbenchWorkspace()});
  });
  handle('eda-desktop:compare-runs',async(_event,incoming={})=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('compare-runs',incoming);
    const summary=await localWorkbenchSummary(incoming.sessionId,incoming.cwd);
    if(!summary.ok)return summary;
    const rows=summary.summary?.rows||[];
    const normalize=value=>String(value||'').replace(/^session-/,'').toLowerCase();
    const find=id=>rows.find(row=>row.id===id && normalize(row.sessionId)===normalize(incoming.sessionId));
    const baseline=find(incoming.baselineRunId),candidate=find(incoming.candidateRunId);
    if(!baseline || !candidate)throw Error('Both runs must belong to the selected session');
    const {compareRuns}=await import('../../plugins/dsh/workbench/src/run-comparison.mjs');
    const comparison = compareRuns(baseline,candidate,incoming);
    if (!comparison.baseline || !comparison.candidate || baseline.id === candidate.id && comparison.baseline.n === comparison.candidate.n) throw Error('Select two distinct attempts');
    return {ok:true,baselineRunId:baseline.id,candidateRunId:candidate.id,comparison};
  });
  handle('eda-desktop:optimization-stage', async (_event,incoming={})=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('optimization-stage',incoming);
    const {root,folder} = await ownedOptimizationAttempt(incoming);
    const {optimizationStageFiles,optimizationStageDirectories,optimizationCommands} = await import('../../plugins/dsh/agent/src/optimization-evidence.mjs');
    const files = optimizationStageFiles(root,folder,incoming.stage);
    return {ok:true,files,directories:optimizationStageDirectories(root,folder,incoming.stage),commands:optimizationCommands(root,files.find(file=>file.kind==='command')?.path)};
  });
  handle('eda-desktop:optimization-plan', async (_event,incoming={})=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('optimization-plan',incoming);
    const {root,workspace} = await ownedOptimizationAttempt(incoming);
    const {optimizationSessionDir,optimizationCatalog,previewOptimization,saveOptimizationRequest} = await import('../../plugins/dsh/agent/src/optimization-plan.mjs');
    const sessionDir = optimizationSessionDir(workspace,incoming.sessionId);
    const scope = {...incoming,root,workspace,sessionDir};
    if (incoming.action === 'catalog') {
      const {availability,parameters,mode} = optimizationCatalog(scope);
      return {ok:true,availability,parameters,mode};
    }
    if (path.relative(fs.realpathSync(workspace),fs.realpathSync(workbenchWorkspace()))) throw Error(uiText('历史工作区仅可查看','Archived workspaces are read-only'));
    const direct = incoming.action === 'run' || incoming.direct === true;
    const reason = incoming.reason?.trim() || (direct ? uiText('手动调整实现参数','Manual implementation parameter experiment') : '');
    const plan = incoming.action === 'status' ? null : previewOptimization(scope,incoming.changes,reason,{direct,startStage:incoming.startStage});
    if (incoming.action === 'preview') return {ok:true,plan};
    if (plan && (plan.revision !== incoming.revision || !plan.reason)) throw Error(uiText('请重新预览优化方案','Refresh the optimization preview'));
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('Host 未就绪','Host is not ready'));
    const selected = readConnection(discovery);
    const operator = fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim();
    const headers={'X-EDA-Operator-Token':operator,'Content-Type':'application/json'};
    if (incoming.action === 'status') {
      if (!/^[a-f0-9]{64}$/.test(incoming.operationId||'')) throw Error('Invalid operation ID');
      const response=await fetchLocalApi(selected,`/v1/operations/${incoming.operationId}`,{headers,signal:AbortSignal.timeout(12000)});
      const operation=await response.json();
      const normalize=id=>String(id||'').replace(/^session-/i,'').toLowerCase();
      if (!response.ok || normalize(operation.sessionId)!==normalize(incoming.sessionId) || operation.tool!=='eda_apply_optimization')
        throw Error(uiText('找不到此会话的重跑操作','Restart operation was not found in this conversation'));
      const result=operation.result?.value;
      return {ok:true,status:operation.status,runId:result?.runId??null,passed:result?.passed??null,
        error:operation.error?.message??(result?.blocked?result.failure_category??result.reason:null)};
    }
    const requestId = saveOptimizationRequest(sessionDir,plan);
    if (incoming.action === 'run') {
      const response=await fetchLocalApi(selected,`/v1/sessions/${encodeURIComponent(incoming.sessionId)}/tools`,{
        method:'POST',headers:{...headers,'Idempotency-Key':requestId},signal:AbortSignal.timeout(12000),
        body:JSON.stringify({name:'eda_apply_optimization',arguments:{request_id:requestId,direct:true}}),
      });
      const operation=await response.json();
      if (!response.ok || !operation.id) throw Error(operation.error?.message || uiText('无法启动重跑','Restart could not be started'));
      return {ok:true,operationId:operation.id,requestId};
    }
    const text = `Approved optimization request ${requestId}. Read the structured parameters with eda_optimization_request, then use eda_apply_optimization to apply the approved plan. Preserve the acceptance contract and follow the normal stage reviews.`;
    const response = await fetchLocalApi(selected,'/v1/ui/call',{
      method:'POST',headers:{...headers,'Idempotency-Key':requestId},
      body:JSON.stringify({endpoint:'session/prompt',args:{request:{sessionId:incoming.sessionId,requestId,mode:'queue',content:[{type:'text',text}]}}}),
      signal:AbortSignal.timeout(12000),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true) throw Error(result.error?.message || uiText('优化请求提交失败','Optimization request could not be submitted'));
    return {ok:true,submitted:true,requestId};
  });
  handle('eda-desktop:file-review',async (_event,incoming={})=>{
    if(!/^[A-Za-z0-9_-]{1,120}$/.test(incoming.sessionId??'')||!['inspect','accept','reject'].includes(incoming.operation))throw Error('Invalid file review request');
    const discovery=apiDiscoveryFile();
    if(!discovery)throw Error(uiText('Host 未就绪','Host is not ready'));
    const selected = readConnection(discovery);
    const route=`/v1/sessions/${encodeURIComponent(incoming.sessionId)}/file-review`;
    const response=await fetchLocalApi(selected,route,{method:'POST',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json',
      'X-EDA-Operator-Token':fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim()},
      body:JSON.stringify(incoming)});
    const result=await response.json();
    if(result.error?.code==='SESSION_ACTIVE')throw Error(uiText('请等当前对话和 EDA 运行结束后再审阅修改','Wait for the conversation and EDA run to finish before reviewing changes'));
    if(!response.ok)throw Error(result.error?.message??uiText('无法读取文件审阅','File review is unavailable'));
    return {ok:true,value:result};
  });
  handle('eda-desktop:tool-catalog',async (_event,sessionId)=>{
    const discovery=apiDiscoveryFile();
    if(!discovery)throw Error(uiText('后台服务未就绪','The backend service is not ready'));
    return require('./tool-catalog.cjs').readToolCatalog(discovery,sessionId);
  });
  handle('eda-desktop:manual-library', async (_event,args)=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('manual-library',args);
    if(args.action==='import-pdf'){
      const worker=path.join(profile.pluginRoot(app),'manual-pdf-worker.mjs');
      const pages=await require('./manual-pdf.cjs').extractPdf(args.encoded,worker);
      return manuals.add({name:args.name,pages},Buffer.from(args.encoded,'base64'));
    }
    return manuals[args.action](args);
  });
  handle('eda-desktop:ssh-evidence', async (_event,incoming={})=>{
    const contract=require('../../plugins/dsh/agent/src/desktop-contract.cjs');
    contract.validate('ssh-evidence',incoming);
    const discovery=apiDiscoveryFile();
    if(!discovery)throw Error(uiText('后台服务未就绪','The backend service is not ready'));
    const selected=readConnection(discovery);
    const response=await postLocalApiJson(selected,'/v1/ui/ssh-evidence',{
      signal:AbortSignal.timeout(incoming.action==='download'?contract.sshEvidenceTimeoutMs+10000:
        incoming.action==='checkpoint-view'?contract.sshLayoutTimeoutMs+10000:150000),
      body:JSON.stringify(incoming),
      headers:{'Content-Type':'application/json',
        'X-EDA-Operator-Token':fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim()},
    });
    const result=response.value;
    if(!response.ok)throw Error(result.error?.message || uiText('无法读取远端证据','SSH evidence is unavailable'));
    return {ok:true,...result};
  });
  handle('eda-desktop:execution-target', async (_event,incoming={})=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('execution-target',incoming);
    const discovery=apiDiscoveryFile();
    if(!discovery)throw Error(uiText('后台服务未就绪','The backend service is not ready'));
    const selected=readConnection(discovery);
    const read=incoming.action==='read';
    const response=await fetchLocalApi(selected,'/v1/ui/execution-target',{
      method:read?'GET':'POST', signal:AbortSignal.timeout(read?10000:360000),
      headers:{'Content-Type':'application/json',
        'X-EDA-Operator-Token':fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim()},
      ...(read?{}:{body:JSON.stringify(incoming)}),
    });
    const value=await response.json();
    if(!response.ok)throw Error(value.error?.message || uiText('无法读取执行位置','Execution location is unavailable'));
    return {ok:true,...value};
  });
  handle('eda-desktop:environment-check', async (event,incoming={})=>{
    require('../../plugins/dsh/agent/src/desktop-contract.cjs').validate('environment-check',incoming);
    const discovery=apiDiscoveryFile();
    const unavailable = () => ({ok:false,code:'local-api-unavailable',
      message:uiText('后台服务未就绪。服务恢复后可重新运行自检。','The local service is unavailable. Run the environment check again once it is ready.')});
    let selected, operatorToken;
    try {
      if (!discovery) return unavailable();
      selected = readConnection(discovery);
      operatorToken = fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim();
    } catch { return unavailable(); }
    const url=new URL('/v1/ui/environment-check',selected.url);
    if(incoming.sessionId)url.searchParams.set('sessionId',incoming.sessionId);
    const run=incoming.action==='run';
    let response;
    try {
      response=await fetchLocalApi(selected,url,{method:run?'POST':'GET',timeoutMs:10000,
        headers:{'X-EDA-Operator-Token':operatorToken}});
    } catch (error) {
      if (error?.name==='TimeoutError') return {ok:false,code:'environment-check-timeout',
        message:uiText('环境自检超时。','The environment check timed out.')};
      return unavailable();
    }
    const value=await response.json();
    if(!response.ok)throw Error(value.error?.message || uiText('无法读取环境自检','Environment check is unavailable'));
    const report=value.report ? {...value.report,appVersion:appVersion()} : null;
    if(incoming.action!=='export')return {ok:true,report};
    if(!report)throw Error(uiText('请先运行自检','Run the environment check first'));
    const content=JSON.stringify(report,null,2)+'\n';
    const name=`ChipGO-environment-${report.checkedAt.slice(0,10)}.json`;
    if(event.api)return {ok:true,name,content,bytes:Buffer.byteLength(content)};
    const save=await dialog.showSaveDialog(win,{title:uiText('导出环境自检报告','Export environment check report'),
      defaultPath:path.join(app.getPath('documents'),name),filters:[{name:'JSON',extensions:['json']}]});
    if(save.canceled || !save.filePath)return {ok:true,cancelled:true};
    await fs.promises.writeFile(save.filePath,content,'utf8');
    return {ok:true,path:save.filePath,bytes:Buffer.byteLength(content)};
  });
  handle('eda-desktop:workbench-health', async () => {
    try {
      const file = apiDiscoveryFile();
      if (!file) return {ok:false, checkedAt:new Date().toISOString()};
      const selected = readConnection(file);
      const result = await fetchLocalApi(selected,'/v1/health',{signal:AbortSignal.timeout(1500)});
      return {ok:result.ok,checkedAt:new Date().toISOString()};
    } catch { return {ok:false,checkedAt:new Date().toISOString()}; }
  });
  handle('eda-desktop:stop-workbench-run', async (_event, incoming = {}) => {
    const summary=await localWorkbenchSummary(incoming.sessionId,incoming.cwd);
    const identity=value=>String(value || '').replace(/^session-/i,'').toLowerCase();
    const row=summary.summary?.rows?.find(row=>row.id===incoming.runId && identity(row.sessionId)===identity(incoming.sessionId));
    if (!row || row.source!=='dsh-durable' || !/^run-[A-Za-z0-9-]{1,80}$/.test(row.id)) throw Error(uiText('运行不属于所选会话或不支持直接停止','Run is not owned by this session or does not support direct stop'));
    const dir=workbenchTarget({path:path.join(summary.workspace,row.sessionStateDir,'runs',row.id)},{allowDirectory:true}).target;
    const {cancelRun}=await import('../../plugins/dsh/agent/src/runs.mjs');
    const result=await cancelRun({workspace:summary.workspace,runDir:id=>{if(id!==row.id)throw Error('Invalid run');return dir;},log},row.id,
      {source:_event?.sender?'user':'external-api'});
    return {ok:true,run:result};
  });
  handle('eda-desktop:read-workbench-file', async (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming);
    if (incoming.reportWindow && typeof incoming.reportWindow==='object') {
      const value=await require('./report-window.cjs').readReportWindow(target,incoming.reportWindow);
      return {ok:true,value};
    }
    if (incoming.preview !== undefined && typeof incoming.preview !== 'boolean') throw Error('preview must be boolean');
    if (incoming.preview === true) {
      if (incoming.offset !== undefined && incoming.offset !== 1) throw Error('Preview starts at the beginning of the file');
      const value = require('./text-preview.cjs').readTextPreview(target);
      return {ok:true,value:{...value,absolutePath:target}};
    }
    const maxBytes = 2 * 1024 * 1024;
    const raw = readFileWithin(target, maxBytes);
    if (!raw) throw Object.assign(Error(uiText('工作台文件超过读取上限', 'Workbench file exceeds the read limit')), {code: 'workbench-file-too-large'});
    const offset = Math.max(1, Number.isInteger(incoming.offset) ? incoming.offset : 1);
    const limit = Math.min(4000, Math.max(1, Number.isInteger(incoming.limit) ? incoming.limit : 4000));
    const lines = raw.toString('utf8').split(/\r?\n/);
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    return {ok: true, value: {text: selected.join('\n'), eof: offset - 1 + selected.length >= lines.length, absolutePath: target}};
  });
  handle('eda-desktop:list-workbench-files', (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming, {allowDirectory: true});
    if(incoming.scopeRoot){
      const {target:root}=workbenchTarget({path:incoming.scopeRoot},{allowDirectory:true});
      if(target!==root&&!pathInside(target,root))throw Error(uiText('目录不属于当前运行','Folder is outside the current run'));
    }
    const offset=incoming.scopeRoot&&Number.isSafeInteger(incoming.offset)&&incoming.offset>=0?incoming.offset:0;
    const listing=fs.readdirSync(target, {withFileTypes: true}).filter(entry=>!incoming.scopeRoot||entry.isFile()||entry.isDirectory());
    if(incoming.scopeRoot)listing.sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name,undefined,{numeric:true}));
    const entries=listing.slice(offset,offset+500).map(entry => {
      const child = path.join(target, entry.name);
      let size = null;
      try { size = entry.isFile() ? fs.statSync(child).size : null; } catch {}
      return {name: entry.name, type: entry.isDirectory() ? 'directory' : 'file', size};
    });
    return {ok: true, value: {entries, absolutePath: target,
      ...(incoming.scopeRoot?{nextOffset:offset+500<listing.length?offset+500:null}:{})}};
  });
  handle('eda-desktop:read-workbench-bytes', async (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming);
    if(incoming.scopeRoot && !pathInside(target,workbenchTarget({path:incoming.scopeRoot},{allowDirectory:true}).target))
      throw Error(uiText('文件超出运行证据目录','File is outside the run evidence directory'));
    if (incoming.layoutOffset !== undefined) {
      const value = await require('./layout-bytes.cjs').readLayoutSlice(target,incoming.layoutOffset);
      return {ok:true,value};
    }
    const raw = readFileWithin(target, 16 * 1024 * 1024);
    if (!raw) throw Object.assign(Error(uiText('工作台二进制文件超过读取上限', 'Workbench binary file exceeds the read limit')), {code: 'workbench-file-too-large'});
    return {ok: true, value: {data: incoming.binary === true ? new Uint8Array(raw) : raw.toString('base64'), bytes: raw.length, absolutePath: target}};
  });
  handle('eda-desktop:open-path', async (_event, target, options) => {
    if (!nativePathAllowed(target)) throw Error(uiText('只能打开受信任工作区中的路径', 'Only paths inside trusted workspaces may be opened'));
    if(['preferred','vscode'].includes(options?.editor)){
      if(!/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|svh|md|csv|lyrdb|lef|def|tcl|out|err)$/i.test(target)||!fs.statSync(target).isFile())
        throw Error(uiText('只能在编辑器中打开文本报告','Only text reports can be opened in the editor'));
      const editor=options.editor==='vscode'?'VS Code':profile.publicSettings(profile.loadPrefs(userData),'').externalEditor;
      if(editor==='system'){
        const error=await shell.openPath(target);
        if(error)throw Error(error);
        return {ok:true};
      }
      const line=Number.isSafeInteger(options.line)&&options.line>0?options.line:1;
      const missingEditor=()=>Error(uiText(`找不到 ${editor}。请将其命令加入 PATH。`,`${editor} was not found. Add its command to PATH.`));
      const executable=editor==='GVim'?'gvim':editor==='Emacs'?'emacs':process.platform==='win32'
        ? await require('./editor-launcher.cjs').windowsVSCode() : 'code';
      if(!executable)throw missingEditor();
      const args=editor==='VS Code'?['--goto',`${target}:${line}`]:[`+${line}`,target];
      await new Promise((resolve,reject)=>{
        const child=spawn(executable,args,{detached:true,stdio:'ignore',windowsHide:true});
        child.once('error',error=>reject(error.code==='ENOENT'?missingEditor():error));
        child.once('spawn',()=>{child.unref();resolve();});
      });
      return {ok:true};
    }
    if(options?.editor === true && process.platform==='win32'){
      if(!/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|md|csv|lyrdb|lef|def|tcl)$/i.test(target) || !fs.statSync(target).isFile())
        throw Error(uiText('只能在编辑器中打开文本报告','Only text reports can be opened in the editor'));
      const windowsRoot = process.env.SystemRoot;
      if (!windowsRoot || !path.isAbsolute(windowsRoot))
        throw Error(uiText('无法定位 Windows 系统目录','Could not locate the Windows system directory'));
      const {spawn}=require('node:child_process');
      await new Promise((resolve,reject)=>{
        const child=spawn(path.join(windowsRoot,'System32','notepad.exe'),[target],{detached:true,stdio:'ignore'});
        child.once('error',reject);
        child.once('spawn',()=>{child.unref();resolve();});
      });
      return {ok:true};
    }
    if (fs.statSync(target).isFile() && !/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|md|png|gds|gdsii|oas|lef|def|odb|csv|html|pdf)$/i.test(target)) throw Error(uiText('不允许打开该文件类型', 'This file type cannot be opened'));
    const error = await shell.openPath(target);
    if (error) throw Error(error);
    return {ok: true};
  });
  handle('eda-desktop:reveal-path', (_event, target) => {
    if (!nativePathAllowed(target)) throw Error(uiText('只能显示受信任工作区中的路径', 'Only paths inside trusted workspaces may be revealed'));
    shell.showItemInFolder(target);
    return {ok: true};
  });
  const layoutJobs = new Map();
  handle('eda-desktop:render-layout', async (event, incoming = {}) => {
    const {evidenceDir, attempt, interactive, stage} = incoming || {};
    const prefs = profile.loadPrefs(userData);
    const activeWorkspace = workbenchWorkspace();
    if (!activeWorkspace) throw Error(uiText('未找到 EDA 工作区', 'No EDA workspace found'));
    let workspace = activeWorkspace;
    if (interactive === true) {
      const requested = typeof incoming.workspace === 'string' && path.isAbsolute(incoming.workspace)
        ? fs.realpathSync(incoming.workspace) : null;
      if (!requested || ![activeWorkspace,...hostInfo.historyWorkspaces].some(root=>!path.relative(root,requested))) {
        throw Error(uiText('所选运行不在当前 EDA 工作区','The selected run is outside the current EDA workspace'));
      }
      workspace = requested;
    }
    const env = require('../../engine/runner/environment-command.cjs').toolEnvironment({...process.env,EDA_WORKSPACE:workspace});
    const distro = prefs.distro || 'Ubuntu';
    const command = require('../../engine/runner/environment-command.cjs').previewCommand(workspace,evidenceDir,attempt,distro,process.platform,env,interactive === true,stage,activeWorkspace);
    const key = JSON.stringify([workspace,evidenceDir,attempt,interactive === true,stage]);
    if (layoutJobs.has(key)) return layoutJobs.get(key);
    const {execFile} = require('node:child_process');
    const job = new Promise(resolve => {
      const child = execFile(command.executable, command.args, {timeout: interactive ? require('../../plugins/dsh/agent/src/desktop-contract.cjs').layoutExportTimeoutMs : 240000, windowsHide: true, env}, (error, stdout, stderr) => {
        const detail = String(stdout || '').trim().split(/\r?\n/).map(line=>{
          try { return JSON.parse(line); } catch { return null; }
        }).findLast(line=>typeof line?.ok === 'boolean') ?? null;
        log(`render-layout ${evidenceDir}/${attempt} ok=${detail?.ok === true}`);
        resolve({ok:detail?.ok === true,detail,error:detail?.error || (error ? (String(stderr || '').trim() || error.message) : null)});
      });
      require('node:readline').createInterface({input:child.stdout}).on('line',line=>{
        let phase;
        try { phase=JSON.parse(line)?.layout_progress; } catch { return; }
        if (event.sender && !event.sender.isDestroyed() && ['start-container','read-odb','export-geometry','write-pages','render-gds'].includes(phase)) {
          event.sender.send('eda-desktop:layout-progress',{evidenceDir,attempt,stage,interactive:interactive === true,phase});
        }
      });
    });
    layoutJobs.set(key,job);
    try { return await job; } finally { layoutJobs.delete(key); }
  });
  // Conversation deletion: the renderer first archives the Session through the
  // official client service (that stops running work and hides the row); this native
  // call removes the durable directory. A locked session log is retried after the
  // Host is restarted, and the window reloads onto the fresh Host.
  handle('eda-desktop:delete-session', async (_event, incoming = {}) => {
    const sessionId = typeof incoming.sessionId === 'string' ? incoming.sessionId : '';
    const dshHome = () => hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home');
    const workspace = hostInfo?.workspace;
    const attempt = () => sessionStore.deleteSession({dshHome: dshHome(), sessionId, workspace});
    let result = attempt();
    if (!result.ok && result.retryable === true) {
      log(`delete-session locked; restarting Host to release the log id=${sessionId}`);
      try {
        if (host) {
          await host.stop();
          host = null;
          hostInfo = null;
        }
        result = attempt();
        const url = await startHost();
        if (win && !win.isDestroyed()) await win.loadURL(url);
      } catch (error) {
        log('delete-session restart failed: ' + (error?.stack || error));
        result = {ok: false, code: 'host-restart-failed', message: error?.message || String(error)};
      }
    }
    log(`delete-session ok=${result.ok === true} id=${sessionId}${result.code ? ` code=${result.code}` : ''}`);
    if (result.ok && win && !win.isDestroyed()) {
      win.webContents.send('eda-desktop:session-deleted', result.removedSessionId || sessionId);
    }
    return result;
  });
  // A preview and the saved file always come from the same snapshot.
  // The native save dialog owns the destination; no renderer path crosses the IPC.
  handle('eda-desktop:export-trajectory', async (event, incoming = {}) => {
    const sessionId = typeof incoming.sessionId === 'string' ? incoming.sessionId : '';
    const format = incoming.format === 'jsonl' ? 'jsonl' : 'markdown';
    const dshHome = hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home');
    try {
      const read = sessionExport.readSessionLog({dshHome, sessionId});
      if (!read.ok) {
        log(`export-trajectory failed id=${sessionId} code=${read.code}`);
        return read;
      }
      const exportedAt = new Date().toISOString();
      const locale = uiLanguage();
      const raw = incoming.raw === true && !event?.api;
      const text = raw ? read.text : require('./trajectory-share.cjs').shareLog(read.text);
      const content = format === 'jsonl'
        ? text
        : sessionExport.renderTrajectoryMarkdown(text, {sessionId, file: read.file, exportedAt, locale}).markdown;
      if (event?.api) return {ok:true, format, content, bytes:Buffer.byteLength(content), source:read.name};
      const preview = await dialog.showMessageBox(win, {
        type:raw ? 'warning' : 'info',
        message:raw ? uiText('原始导出可能包含凭据、绝对路径和工程内容。','Raw exports may contain credentials, absolute paths and project content.')
          : uiText('脱敏预览。分享前请检查完整文件，工程内容和敏感信息仍可能保留。','Redacted preview. Review the full file for project data and remaining secrets before sharing.'),
        detail:content.slice(0,1500) + (content.length > 1500 ? '\n…' : ''),
        buttons:[uiText('取消','Cancel'),uiText('另存为…','Save as…')], defaultId:raw ? 0 : 1,cancelId:0,
      });
      if (preview.response !== 1) return {ok:false,cancelled:true};
      const extension = format === 'jsonl' ? 'jsonl' : 'md';
      const save = await dialog.showSaveDialog(win, {
        title: uiText('导出轨迹', 'Export trajectory'),
        defaultPath: path.join(app.getPath('documents'), sessionExport.suggestedExportName({
          text: raw ? text : "", locale,
          sessionId,
          format,
          exportedAt,
        })),
        filters: [{name: format === 'jsonl' ? 'JSONL' : 'Markdown', extensions: [extension]}],
      });
      if (save.canceled || !save.filePath) return {ok: false, cancelled: true};
      fs.writeFileSync(save.filePath, content, {encoding:'utf8',mode:0o600});
      nativeExportPaths.add(fs.realpathSync(save.filePath));
      const bytes = Buffer.byteLength(content);
      log(`export-trajectory ok format=${format} bytes=${bytes} id=${sessionId}`);
      return {ok: true, path: save.filePath, bytes, format, source: read.name};
    } catch (error) {
      log(`export-trajectory internal error id=${sessionId} ${error?.message || error}`);
      return {ok: false, code: 'internal', message: error?.message || String(error)};
    }
  });
  handle('eda-desktop:restart-host', async () => {
    if (!host) throw Error(uiText('工作台服务未运行', 'The workbench service is not running'));
    // Settings live on disk; a restart must rebuild the Host environment (endpoint,
    // model, Key) instead of reusing the environment captured at first boot.
    await host.stop();
    host = null;
    hostInfo = null;
    const url = await startHost();
    if (win && !win.isDestroyed()) await win.loadURL(url);
    return {ok: true, url};
  });
  handle('eda-desktop:check-update',async()=>{
    const {normalizeReleaseApi,parseRelease,isNewerVersion}=await import('../../plugins/dsh/workbench/src/update-core.mjs');
    const releaseApi=normalizeReleaseApi(releaseApiOverride());
    const response=await fetch(releaseApi,{headers:{Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error(`Update check failed (HTTP ${response.status})`);
    const raw=await response.json();
    const release=parseRelease(raw);
    let integrityError=null;
    const {isSetupVersion}=await import('./runtime/setup-release-contract.mjs');
    const setupRelease=release && (release.setupSchema === releaseSeries.schemaVersion || isSetupVersion(release.version));
    const fixtureKey=!app.isPackaged && process.env.EDA_STUDIO_TEST_DATA && new URL(releaseApi).hostname==='127.0.0.1'
      ? process.env.EDA_TEST_SETUP_RELEASE_KEY : null;
    const manifestUrl=value=>{
      if (fixtureKey && new URL(value).origin === new URL(releaseApi).origin) return value;
      return updateAssetUrl(value);
    };
    if (release) {
      try {
        const integrity=require('./update-integrity.cjs');
        const manifestName=setupRelease ? integrity.SETUP_MANIFEST_NAME : integrity.MANIFEST_NAME;
        const note=setupRelease && /<!-- chipgo-integrity:([A-Za-z0-9+/=]+) -->/.exec(raw.body || '');
        let manifest;
        if (note) {
          if (note[1].length>1024*1024) throw Error('Oversized release receipt');
          manifest=JSON.parse(Buffer.from(note[1],'base64').toString('utf8'));
        } else {
          const entry=raw.assets?.find(asset=>asset.name===manifestName);
          const url=entry && manifestUrl(entry.browser_download_url);
          if (!url) throw Error('Signed manifest is missing');
          const manifestResponse=await fetch(url,{signal:AbortSignal.timeout(10000)});
          if(!manifestResponse.ok || !manifestUrl(manifestResponse.url)) throw Error('Untrusted manifest response');
          const reader=manifestResponse.body.getReader(),chunks=[];let total=0;
          const limit=setupRelease ? 1024*1024 : 65536;
          try {for(;;){const chunk=await reader.read();if(chunk.done)break;total+=chunk.value.length;if(total>limit)throw Error('Release manifest exceeds its size limit');chunks.push(Buffer.from(chunk.value));}}
          finally {await reader.cancel().catch(()=>{});}
          manifest=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        }
        if (setupRelease) {
          const prefix=`https://github.com/${releaseRepository}/releases/download/v${release.version}/`;
          if (Object.values(release.assets).filter(Array.isArray).flat().some(asset=>asset.url!==prefix+asset.name)) throw Error('Setup installer is outside the public release');
          const keys=require('./setup/toolchain-manifest.cjs');
          const publicKey=fixtureKey ? fs.readFileSync(fixtureKey) :
            release.setupSchema === releaseSeries.schemaVersion ? integrity.installerPublicKey(release.version,distribution.channel) : keys.readSetupPublicKey(release.version);
          integrity.bindSetupRelease(release,manifest,publicKey,distribution.channel);
        } else integrity.bindRelease(release,manifest,fs.readFileSync(path.join(__dirname,'release-public-key.pem')));
      } catch(error) {
        integrityError=error.message;
        if (setupRelease) release.assets={windows:[],linux:[],macos:[],hasInstallers:false};
      }
    }
    return {ok:true,currentVersion:appVersion(),release,integrityError,newer:release?isNewerVersion(release.version,appVersion()):false};
  });
  let installingUpdate = false;
  let updateFreeze;
  handle('eda-desktop:install-update', async (_event, asset = {}) => {
    if (quitting || installingUpdate) return {ok:false,code:'update-in-progress',message:uiText('更新已经在进行中','An update is already in progress')};
    installingUpdate = true;
    let downloaded, result;
    try {
      downloaded = await downloadUpdateAsset(asset);
      if (!downloaded.ok) return downloaded;
      try {
        await checkpointUpdateDrafts(downloaded.version);
      } catch (error) {
        log('update draft checkpoint failed: ' + error.message);
        return {ok:false,code:'update-draft-save-failed',message:uiText(
          '无法保存未发送的对话草稿。请保留草稿后重试。','Could not save unsent conversation drafts. Save your drafts and retry.')};
      }
      if (componentSet) {
        const busy={ok:false,code:'update-busy',message:uiText('请先结束运行中的任务，再安装更新。','Finish active tasks before installing this update.')};
        const current=host;
        const pid=current?.proc?.pid;
        if (!pid) return busy;
        updateFreeze={current,id:crypto.randomUUID()};
        await current.componentControl('component-freeze','component-frozen',updateFreeze.id);
        const selected=await checkHostConnection(apiDiscoveryFile(),{pid});
        if (!selected || current!==host) return busy;
        const health=await fetchLocalApi(selected,'/v1/health',{timeoutMs:5000});
        const result=await health.json();
        if (!health.ok || result.hostPid!==pid || !result.componentTrial || result.activeOperations!==0 ||
            !require('./runtime/desktop-components.cjs').canSwitch(userData,pid)) return busy;
      }
      log(`update downloaded name=${downloaded.name} bytes=${fs.statSync(downloaded.file).size}`);
      if (process.platform === 'win32') result = await launchWindowsUpdate(downloaded.file);
      else if (process.platform === 'darwin') {
        result = launchMacUpdate(downloaded.file,downloaded.extension,downloaded.version,downloaded.directory);
      } else {
        result = await launchUbuntuUpdate(downloaded.file);
      }
      return result;
    } finally {
      if (updateFreeze && !result?.ok) {
        const {current,id}=updateFreeze;
        await current.componentControl('component-resume','component-resumed',id)
          .catch(error=>log('Update resume failed: '+error.message));
        updateFreeze=undefined;
      }
      installingUpdate = false;
      if (downloaded?.ok && (process.platform === 'linux' || !result?.ok)) {
        await fsp.rm(downloaded.directory,{recursive:true,force:true}).catch(() => {});
      }
    }
  });
  try {
    if (app.isPackaged) {
      const {verifyBundledSet} = require('./runtime/compatibility.cjs');
      const approved = verifyBundledSet(process.resourcesPath, {
        target:process.platform+'-'+process.arch,channel:privateCollaborators?'preview':'stable',
      });
      componentSet = require('./runtime/desktop-components.cjs').openDesktopSet(userData, approved, {
        apiOnly,rollback:process.argv.includes('--rollback-components'),
      });
      checkingComponents = componentSet.trial;
      log('Verified desktop component set '+approved.id+' trial='+checkingComponents);
    }
    let firstLaunch = false;
    if (app.isPackaged || (!process.env.EDA_STUDIO_TEST_DATA && process.env.EDA_WORKSPACE)) {
      const {setupDocker} = require('./setup/docker-runtime.cjs');
      if (!apiOnly) await createWindow();
      const sourceWorkspace = app.isPackaged ? undefined : path.resolve(process.env.EDA_WORKSPACE);
      const runtime = await setupDocker({
        resources:app.isPackaged ? process.resourcesPath : null,
        userData, version:appVersion(), sourceWorkspace,
        engine:app.isPackaged ? require('../../engine/runner/engine-release.cjs').packagedEngine(process.resourcesPath) : undefined,
        onStage:stage=>{
          if (stage !== 'docker-check') firstLaunch=true;
          log('Docker setup step='+stage);
          if (!apiOnly) void startupProgress(stage);
        },
        onProgress:({fraction})=>{
          if (!apiOnly && Number.isFinite(fraction)) void startupProgress('online-files',toolchainFilePercent(fraction));
        },
      });
      const {EDA_WORKSPACE:engineRoot,...dockerEnv}=runtime.env;
      Object.assign(process.env,dockerEnv);
      if (!app.isPackaged) process.env.EDA_WORKSPACE=engineRoot;
    }
    // Start the Host while the lightweight splash is being painted. The previous
    // sequential boot left the CPU and network idle during this first window load.
    const hostPromise = startHost();
    if (!apiOnly && !win) await createWindow();
    await startupProgress('host', firstLaunch ? undefined : 35);
    const url = await hostPromise;
    await startupProgress('interface');
    if (!quitting && win && !win.isDestroyed()) {
      await win.loadURL(url);
      if (checkingComponents) await qualifyDesktop();
    }
  } catch (error) {
    if (checkingComponents) {
      const committed=!componentSet.trial;
      try {
        const current=host;
        const child=current?.proc;
        await current?.stop();
        if (child && child.exitCode===null && !child.signalCode) throw Error('ACTIVATION_BUSY');
        componentSet.fail('TRIAL_FAILED');
      } catch (recovery) {log('Component recovery deferred: '+recovery.message);}
      host=null;
      checkingComponents=false;
      const guidance=committed
        ? uiText('组件验证已通过，请重启当前版本。','Component verification passed. Restart this version.')
        : uiText('组件试启失败，请重新安装上次可用的版本。','Component trial failed. Reinstall the last healthy version.');
      error=new Error(guidance+' '+error.message);
    }
    log('startup failed: ' + (error.stack || error));
    if (apiOnly) { app.exit(1); return; }
    const logTail = uiText('日志：', 'Log: ') + logFile;
    if (!win) await createWindow(errorPage(error.message + '\n\n' + logTail));
    else await win.loadURL(errorPage(error.message + '\n\n' + logTail));
    if (startupOverlay && win && !win.isDestroyed()) {
      try { await win.webContents.executeJavaScript(startupOverlay.removeOverlayScript()); } catch {}
    }
    if (!process.env.EDA_STUDIO_TEST_DATA) dialog.showErrorBox(uiText('ChipGO 启动失败', 'ChipGO failed to start'), error.message + '\n\n' + logTail);
  }
});

app.on('window-all-closed', () => { if (!apiOnly) app.quit(); });
app.on('before-quit', event => {
  workbenchProjection.close();
  if (hostStopFinished || !host) return;
  event.preventDefault();
  const current = host;
  host = null;
  quitting = true;
  void current.stop().finally(() => {hostStopFinished = true; app.quit();});
});
process.on('uncaughtException', error => {
  log('uncaughtException: ' + (error.stack || error));
  if (apiOnly) { app.exit(1); return; }
  try {dialog.showErrorBox(uiText('ChipGO 内部错误', 'ChipGO internal error'), error.message);} catch {}
});
process.on('unhandledRejection', error => log('unhandledRejection: ' + (error?.stack || error)));
