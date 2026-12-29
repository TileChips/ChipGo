const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');
const {sessionIdentity} = require('../../plugins/dsh/shared/session-id.cjs');
// Electron entry for the official DeepSeek Harness Web UI and ChipGO plugins.

const {app, BrowserWindow, dialog, ipcMain, session, shell, nativeTheme, desktopCapturer, screen} = require('electron');
// libuv sizes its shared pool on first use. Limit this default to the installed
// Windows shell and drop it before launching Docker, the Host or user tools.
const sizeWindowsPool = app.isPackaged && process.platform === 'win32' && process.env.UV_THREADPOOL_SIZE === undefined;
if (sizeWindowsPool) process.env.UV_THREADPOOL_SIZE = String(require('./runtime/compatibility.cjs').windowsReadAhead);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fetchLocalApi, checkHostConnection} = require('./api-connection.cjs');
const {DshHost} = require('./host.cjs');
require('./runtime/bindings.cjs').bindRuntime();
const {resolveLaunch, packagedNode, sourceNode, checkRuntimePackages} = require('./runtime/launch.cjs');
const sourcePath = process.env.PATH;
const profile = require('./profile.cjs');
const workspaceDetect = require('./workspace-detect.cjs');
const workbenchResults = require('./workbench-results.cjs');
const {autoExternalRow} = require('./project-reports.cjs');
const sessionStore = require('./session-store.cjs');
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
let preparedEngine;
let dockerRuntime;
let launchComposer;
const {backgroundRuntime, hostEnvironment} = require('./runtime/background-runtime.cjs');
let checkingComponents = false;
if (!app.isPackaged) app.setPath('sessionData', userData);
let updates;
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
  bundle:app.isPackaged ? path.join(process.resourcesPath,'eda-setup',manualLibrary.asset) :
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

// The worker has already staged and verified the bundled engine. Its stable
// workspace is also where history lives, even before the first Docker receipt.
const runtimeSelection = (prefs, options) => {
  if (preparedEngine && !process.env.EDA_WORKSPACE?.trim() && !prefs.workspace?.trim())
    return {workspace:preparedEngine.workspace, binding:null};
  return profile.selectWorkspace(prefs, app, userData, options);
};

function workbenchWorkspace() {
  return hostInfo?.workspace ?? null;
}

function managedInstance(workspace) {
  return !!workspace && workspace===require('../../engine/runner/api/runtime.cjs').instanceWorkspace(fs.realpathSync(userData));
}

function workbenchArtifactRoots() {
  const workspace = workbenchWorkspace();
  if (!workspace) return [];
  if (managedInstance(workspace)) return workbenchResults.artifactRoots([workspace,...hostInfo.historyWorkspaces]);
  const registryFile = workspaceDetect.workspaceRegistryFile(hostInfo.paths.dshHome);
  return workbenchResults.artifactRoots([
    workspace,
    ...hostInfo.historyWorkspaces,
    ...workbenchResults.readHistoryRoots(path.join(userData, 'workbench-evidence-roots.json')),
    ...workspaceDetect.readWorkspaceRegistry(registryFile).map(row => row.project),
  ]);
}

function workbenchTarget(incoming, {allowDirectory = false} = {}) {
  const workspace = workbenchArtifactRoots().find(root =>
    typeof incoming?.path === 'string' && pathInside(path.resolve(incoming.path), path.join(root, EDA_RUNTIME_RELATIVE))) || workbenchWorkspace();
  if (!workspace || !incoming || typeof incoming.path !== 'string' || !path.isAbsolute(incoming.path)) {
    throw Object.assign(Error(uiText('工作台路径无效', 'Invalid workbench path')), {code: 'invalid-workbench-path'});
  }
  const target = path.resolve(incoming.path);
  const runtimeRoot = path.join(workspace, EDA_RUNTIME_RELATIVE);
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

const workbenchProjection = require('../../plugins/dsh/agent/desktop.cjs').createProjection(profile.runtimeRoot(app));
async function localWorkbenchSummary(sessionId, cwd = '', detailRunId, progressOnly = false) {
  // The web catalog uses bare UUIDs while older EDA host state uses the same
  // id with a `session-` prefix. Reject traversal, but accept both identities.
  if (typeof sessionId !== 'string' || !/^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/.test(sessionId)) {
    return {ok: false, code: 'invalid-session-id', message: uiText('对话 ID 无效', 'Invalid conversation ID')};
  }
  const workspace = workbenchResults.sessionResultsWorkspace({
    workspace: workbenchWorkspace(), candidates: workbenchArtifactRoots(), sessionId, cwd, detailRunId,
  });
  if (!workspace) return {ok: false, code: 'workspace-unbound', message: uiText('未绑定 EDA 工作区', 'No EDA workspace bound')};
  try {
    const model = await workbenchProjection.read(workspace, {sessionId, cwd, detailRunId, progressOnly: progressOnly === true});
    const identity = sessionIdentity;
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
        indexPath: path.join(workspace, `${EDA_RUNTIME_RELATIVE}/desktop-index.json`),
        runsDir: path.join(workspace, `${EDA_RUNTIME_RELATIVE}/runs`),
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
  const identity = sessionIdentity;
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
  const {resourceEnv, readOptions} = require('./setup/runtime-options.cjs');
  Object.assign(env, resourceEnv(readOptions(prefs)));
  if (process.platform !== 'win32') env.NODE_COMPILE_CACHE = path.join(userData, 'host-compile-cache');
  if (dockerRuntime && !apiOnly) {
    const python = app.isPackaged ? require('./runtime/python.cjs').bundledPython(process.resourcesPath) : undefined;
    hostEnvironment(env, python);
  }
  hostInfo = {workspace, historyWorkspaces, binding, prefs, paths, bin:launch.bin, env, provider: paths.customProvider ? 'eda-gateway' : 'deepseek-official', model: prefs.model};
  removeApiDiscovery();
  host = new DshHost({
    uiText,
    ...launch,
    env,
    logFile: path.join(userData, 'dsh-host.log'),
    onNativeRequest: nativeApi,
    onRuntimeRequest: dockerRuntime && (() => {
      if (checkingComponents) throw Error('COMPONENT_TRIAL');
      return dockerRuntime.ensure();
    }),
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
const {stages:startupStages} = require('../../plugins/dsh/shared/startup-stages.cjs');
let bootProgress = 0;
let bootStage = 'launch';
let bootStartedAt = Date.now();

async function startupProgress(stage, percent = startupStages[stage].percent, detail) {
  if (percent < bootProgress || (!detail && stage === bootStage && percent === bootProgress)) return;
  bootProgress = percent;
  bootStage = stage;
  if (!win || win.isDestroyed() || !startupOverlay) return;
  try {
    await win.webContents.executeJavaScript(startupOverlay.startupProgressScript(bootProgress, bootStage, detail));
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
  let ready = false;
  while (Date.now() < deadline && !quitting) {
    if (documentId !== bootDocument || wc.isDestroyed()) return;
    let active = false;
    try {
      active = await wc.executeJavaScript(`Boolean(globalThis.__EDA_DSH_CLIENT__?.bridge && (
        document.querySelector('[data-eda-workbench-status=ready], [data-eda-workbench-status=error]') ||
        (!document.querySelector('[data-eda-workbench]') && document.querySelector('[contenteditable=true]'))
      ))`);
    } catch {
      return;
    }
    if (active) { ready = true; break; }
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  if (!ready) {
    launchComposer?.close();
    await win.loadURL(errorPage(uiText('工作台加载超时，请重启应用。', 'Workbench loading timed out. Please restart the application.')));
    return;
  }
  try {
    await startupProgress('finishing');
    await wc.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  } catch { return; }
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  const composer = launchComposer;
  await composer?.connect();
  if (launchComposer === composer) launchComposer = undefined;
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  await startupProgress('ready');
  if (documentId !== bootDocument || quitting || wc.isDestroyed()) return;
  try {
    await wc.executeJavaScript(startupOverlay.removeOverlayScript());
  } catch {}
  // Keep the upstream splash suppression stylesheet installed for the lifetime
  // of this document. Removing it lets the native Harness loader flash during
  // late route changes.
  if (dockerRuntime) notifyDocker(dockerRuntime.snapshot());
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
  const painted = new Promise(resolve => win.once('ready-to-show', () => {
    if (win && !win.isDestroyed()) showWindow(win, false);
    log(`window ready ms=${Math.round(performance.now() - startupAt)}`);
    resolve();
  }));
  // Cover the official UI as soon as the Host page is ready; the overlay is idempotent and
  // is removed once the EDA client plugin activates.
  win.webContents.on('dom-ready', () => {
    const contents = win.webContents;
    if (!isHostUrl(contents.getURL(), host?.url)) return;
    void injectBootOverlay().then(async () => {
      if (!checkingComponents && !contents.isDestroyed() && !await updates.restoreUpdateDrafts(contents)) await waitForUiReadyAndReveal();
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
      bootStartedAt = Date.now();
    }
  });
  win.on('closed', () => {win = null;});
  if (process.env.EDA_STUDIO_DSH_DEVTOOLS === '1') win.webContents.openDevTools({mode: 'detach'});
  if (url) await win.loadURL(url);
  else {
    const window = win;
    // Establish the primary document before attaching a secondary rendering
    // surface. Accessibility clients and window discovery must see it first.
    await window.loadFile(path.join(__dirname, 'startup.html'));
    if (quitting || window.isDestroyed()) return;
    launchComposer = require('./launch-view.cjs').launchView(window,
      () => ({...bootAppearance(),locale:uiLanguage() === 'zh' ? 'zh-CN' : 'en'}),
      data => presentationApi('launch-conversation',data));
    await launchComposer.loaded;
    log('composer ready ms=' + Math.round(performance.now() - startupAt));
    if (app.isPackaged) await Promise.race([painted, new Promise(resolve => setTimeout(resolve, 250))]);
    // The startup splash ships bilingual copy switched by `html[lang]`; adopt the
    // application locale before the first paint of the loading state.
    try {
      await win.webContents.executeJavaScript(`document.documentElement.lang = ${JSON.stringify(uiLanguage() === 'zh' ? 'zh-CN' : 'en')};`);
    } catch {}
  }
}

function bootAppearance() {
  const prefs = profile.loadPrefs(userData);
  return {launchComposer:!!launchComposer,appearanceTheme:prefs.appearanceTheme, reduceTransparency:prefs.reduceTransparency,
    progress:bootProgress, stage:bootStage, startedAt:bootProgress<100 ? bootStartedAt : undefined,
    dark:prefs.appearanceColorScheme === 'dark' || (prefs.appearanceColorScheme !== 'light' && nativeTheme.shouldUseDarkColors)};
}
// Read-only startup snapshot: accessible only to our own main-frame preload.
ipcMain.on('eda:boot-appearance', (event) => {
  const url = event.senderFrame?.url || '';
  const startupUrl = require('node:url').pathToFileURL(path.join(__dirname, 'startup.html')).href;
  if (event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame ||
      (url !== startupUrl && !isHostUrl(url, host?.url))) {
    event.returnValue = {};
    return;
  }
  event.returnValue = {
    ...bootAppearance(), launchComposer: url === startupUrl || !!launchComposer,
    fullScreen:win.isFullScreen(), locale:uiLanguage() === 'zh' ? 'zh-CN' : 'en',
    sessionIds:url === startupUrl ? [] : sessionStore.startupSessionIds(hostInfo.paths.dshHome),
  };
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
  },pid,componentSet.expectedSessions,{localEngineReady:!!preparedEngine});
  if (quitting || !win || win.isDestroyed() || current.proc?.pid!==pid || current!==host)
    throw Error('TRIAL_INTERRUPTED');
  await componentSet.commit();
  if (quitting || !win || win.isDestroyed() || current !== host || current.proc?.pid !== pid)
    throw Error('TRIAL_INTERRUPTED');
  await current.openTrial(componentSet.id);
  checkingComponents=false;
  dockerRuntime?.start();
  log('Component trial healthy '+componentSet.id);
  // Refresh capability menus and the session list after lifting the write guard.
  win.webContents.reload();
}

app.on('will-quit',()=>componentSet?.close());

function notifyDocker(state) {
  if (win && !win.isDestroyed() && isHostUrl(win.webContents.getURL(),host?.url))
    win.webContents.send('chipgo:runtime-state', state);
}

function createDockerRuntime() {
  const {prepareDesktop} = require('./setup/docker-runtime.cjs');
  const sourceWorkspace = app.isPackaged ? undefined : fs.realpathSync(process.env.EDA_WORKSPACE);
  const interactive = !apiOnly && !process.env.EDA_STUDIO_TEST_DATA;
  let askAgain = process.argv.includes('--choose-image');
  return backgroundRuntime({
    log, stopped:() => quitting, notify:notifyDocker,
    activate(env, workspace) {
      Object.assign(process.env,env);
      if (!app.isPackaged) process.env.EDA_WORKSPACE = workspace;
      log('Docker ready ms=' + Math.round(performance.now() - startupAt));
    },
    prepare:progress => prepareDesktop({
      askAgain,
      chooseImage:interactive && app.isPackaged ? async () => {
          const {response} = await dialog.showMessageBox(win, {
            type:'question',
            message:uiText('如何准备 EDA 工具镜像？', 'How should ChipGO prepare the EDA image?'),
            detail:uiText('从 Docker Hub 下载经过校验的镜像，或用内置 Dockerfile 构建。首次构建需要联网，耗时较长。后续启动会复用已验证的镜像。',
              'Download a verified image from Docker Hub or build from the bundled Dockerfile. The first build needs internet access and takes longer. ChipGO reuses the verified image on later launches.'),
            buttons:[uiText('从 Docker Hub 拉取（推荐）','Pull from Docker Hub (recommended)'),uiText('本地构建','Build locally'),uiText('取消','Cancel')],
            defaultId:0, cancelId:2,
          });
          return ['pull','build','cancel'][response];
        } : null,
      resources:app.isPackaged ? process.resourcesPath : null,
      userData, version:appVersion(), sourceWorkspace,
      prepareEngine:preparedEngine && (() => preparedEngine),
      completeEngine:componentSet?.completeEngine,
      onStage:stage => {
        askAgain = false;
        log('Docker setup step=' + stage);
        progress(stage);
      },
      onProgress:sample => {
        const {stage,step,steps,fraction} = sample;
        if (stage === 'image-pull') progress(stage,require('./setup/image-progress.cjs').progressDetail(sample));
        else if (stage === 'image-build') progress(stage,{zh:'步骤 '+step+'/'+steps,en:'Step '+step+'/'+steps});
        else if (Number.isFinite(fraction)) progress('online-files',{percent:Math.floor(100 * Math.min(1,Math.max(0,fraction)))});
      },
    }),
  });
}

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
  const state = {
    get win() {
      return win;
    },
    get host() {
      return host;
    },
    get hostInfo() {
      return hostInfo;
    },
    get componentSet() {
      return componentSet;
    },
    get checkingComponents() {
      return checkingComponents;
    },
    get quitting() {
      return quitting;
    },
  };
  const beginQuit = () => {
    quitting = true;
  };
  async function restartHost(onStopped) {
    if (host) {
      await host.stop();
      host = null;
      hostInfo = null;
    }
    onStopped?.();
    const url = await startHost();
    if (win && !win.isDestroyed()) await win.loadURL(url);
    return url;
  }
  const handle = require('./ipc/registry.cjs').createIpcRegistry({state, ipcMain, nativeHandlers});
  ipcMain.on('chipgo:retry-runtime', event => {
    try { assertDesktopSender(event,win,host?.url); } catch { return; }
    if (!checkingComponents && dockerRuntime?.snapshot().status === 'failed') dockerRuntime.start();
  });
  require('./ipc/window.cjs').registerWindow({
    handle,
    state,
    app,
    appIcon,
    applyBrandIcon,
    bootAppearance,
    createWindow,
    desktopCapturer,
    presentationApi,
    screen,
    secondaryTest,
    showWindow,
    startupOverlay,
    startupStages,
    uiText,
    workbenchTarget,
  });
  require('./ipc/settings.cjs').registerSettings({
    handle,
    state,
    app,
    baseUserData,
    defaultConversationDirectory,
    dialog,
    distribution,
    log,
    runtimeSelection,
    uiText,
    updateCaptionColors,
    userData,
  });
  require('./ipc/project.cjs').registerProject({
    handle,
    log,
    nativePathAllowed,
    uiText,
    workbenchWorkspace,
  });
  require('./ipc/workbench.cjs').registerWorkbench({
    handle,
    apiDiscoveryFile,
    localWorkbenchSummary,
    log,
    ownedOptimizationAttempt,
    pathInside,
    uiText,
    workbenchArtifactRoots,
    workbenchTarget,
    workbenchWorkspace,
  });
  require('./ipc/environment.cjs').registerEnvironment({
    handle,
    state,
    apiDiscoveryFile,
    app,
    appVersion,
    dialog,
    manuals,
    uiText,
  });
  require('./ipc/files.cjs').registerFiles({
    handle,
    state,
    log,
    nativePathAllowed,
    shell,
    uiText,
    userData,
    workbenchWorkspace,
  });
  require('./ipc/sessions.cjs').registerSessions({
    handle,
    state,
    app,
    dialog,
    log,
    nativeExportPaths,
    restartHost,
    uiLanguage,
    uiText,
    userData,
  });
  updates = require('./ipc/updates.cjs').registerUpdates({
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
  });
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
    canInstallUpdate: process.platform === 'win32' || process.platform === 'darwin' || updates.ubuntuUpdateAvailable(),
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
  for(const method of require('../../plugins/dsh/shared/desktop-contract.cjs').presentationMethods)handle('eda-desktop:'+method,(_event,args)=>presentationApi(method,args));
  handle('eda-desktop:clear-cache', async () => {
    const browserSession = session.defaultSession;
    const bytesBefore = await browserSession.getCacheSize();
    await browserSession.clearCache();
    await browserSession.clearCodeCaches({urls: []});
    return {ok: true, bytesBefore, bytesAfter: await browserSession.getCacheSize()};
  });
  handle('eda-desktop:restart-host', async () => {
    if (!host) throw Error(uiText('工作台服务未运行', 'The workbench service is not running'));
    // Only the window needs the one-time sign-in URL. Native results are persisted.
    const url = await restartHost();
    return {ok: true, url: new URL(url).origin, hostPid: host?.proc?.pid};
  });
  try {
    if (app.isPackaged) {
      // Paint the shell's local splash before measuring the installed files.
      // No Host, engine or downloaded component runs before verification.
      if (!apiOnly) await createWindow();
      const started = performance.now();
      const {openComponents} = require('./runtime/component-startup.cjs');
      const label = startupStages.components[uiLanguage() === 'zh' ? 'zh' : 'text'];
      if (!apiOnly) await startupProgress('components');
      componentSet = await openComponents({
        resources:process.resourcesPath, userData,
        target:process.platform+'-'+process.arch,channel:privateCollaborators?'preview':'stable',
        apiOnly,rollback:process.argv.includes('--rollback-components'),
      }, {
        onProgress({done,total}) {
          if (apiOnly || quitting) return;
          const start = startupStages.components.percent;
          const range = startupStages.activation.percent - start - 1;
          const percent = start + Math.floor(range * done / total);
          void startupProgress('components',percent,label+' · '+done+' / '+total);
        },
        onVerified(ms, mode) {
          log('Component verification ms=' + ms + ' mode=' + mode);
          if (!apiOnly && !quitting) void startupProgress('activation');
        },
        onFailure(error) {
          log('Component lock lost: '+error.message);
          app.quit();
        },
      }).finally(() => {
        if (sizeWindowsPool) delete process.env.UV_THREADPOOL_SIZE;
      });
      if (quitting) { await componentSet.close(); return; }
      checkingComponents = componentSet.trial;
      log('Verified desktop component set '+componentSet.id+' trial='+checkingComponents+' ms='+Math.round(performance.now()-started));
    }
    if (app.isPackaged || (!process.env.EDA_STUDIO_TEST_DATA && process.env.EDA_WORKSPACE)) {
      if (!apiOnly && !win) await createWindow();
      if (componentSet) {
        preparedEngine = await componentSet.prepareEngine();
        if (quitting) return;
        log('Engine workspace ready ms=' + Math.round(performance.now() - startupAt));
      }
      dockerRuntime = createDockerRuntime();
      // Headless clients have no UI to report progress or offer a retry.
      if (apiOnly) await dockerRuntime.ensure();
    }
    // Start the Host while the lightweight splash is being painted. The previous
    // sequential boot left the CPU and network idle during this first window load.
    const hostPromise = startHost();
    if (!apiOnly && !win) await createWindow();
    if (!apiOnly && !checkingComponents) dockerRuntime?.start();
    await startupProgress('host', 35);
    const url = await hostPromise;
    await startupProgress('interface');
    if (!quitting && win && !win.isDestroyed()) {
      await win.loadURL(url);
      if (checkingComponents) await qualifyDesktop();
    }
  } catch (error) {
    if (quitting) return;
    if (checkingComponents) {
      const committed=!componentSet.trial;
      try {
        const current=host;
        const child=current?.proc;
        await current?.stop();
        if (child && child.exitCode===null && !child.signalCode) throw Error('ACTIVATION_BUSY');
        await componentSet.fail();
      } catch (recovery) {log('Component recovery deferred: '+recovery.message);}
      host=null;
      checkingComponents=false;
      const guidance=committed
        ? uiText('组件验证已通过，请重启当前版本。','Component verification passed. Restart this version.')
        : uiText('组件试启失败，请重新安装上次可用的版本。','Component trial failed. Reinstall the last healthy version.');
      error=new Error(guidance+' '+error.message);
    }
    launchComposer?.close();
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
  quitting = true;
  workbenchProjection.close();
  if (hostStopFinished || !host) return;
  event.preventDefault();
  const current = host;
  host = null;
  void current.stop().finally(() => {hostStopFinished = true; app.quit();});
});
process.on('uncaughtException', error => {
  log('uncaughtException: ' + (error.stack || error));
  if (apiOnly) { app.exit(1); return; }
  try {dialog.showErrorBox(uiText('ChipGO 内部错误', 'ChipGO internal error'), error.message);} catch {}
});
process.on('unhandledRejection', error => log('unhandledRejection: ' + (error?.stack || error)));
