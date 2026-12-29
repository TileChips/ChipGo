const {engineDirectory} = require('../../engine/runner/engine-directory.cjs');
// DSH-based desktop shell: profile, workspace, settings and credential plumbing.
// The classic custom UI keeps its own state files; this module only reads the
// shared settings file and never rewrites classic session/run evidence.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {accentThemes, themes, defaultTheme, densities, defaultDensity} = require('../../plugins/dsh/shared/appearance.cjs');
const {managedRuntime} = require('./setup/managed-runtime.cjs');
const {writeJsonAtomic: replaceJson} = require('./data-dir.cjs');
let safeStorage = null;
try { safeStorage = require('electron').safeStorage; } catch { /* pure-node unit tests import this module */ }

const {PROFILE_ID, assertProfileRoots, checkProfileLayers, checkPackageNames, rejectPlugin} = require('./runtime/profile-policy.cjs');
const FILE_EDITORS = ['VS Code','GVim','Emacs','system'];
const OPTIONAL_PANELS = require('../../plugins/dsh/shared/panel-catalog.json')
  .filter(panel => panel.required === false).map(panel => panel.id);
const DEFAULT_SETTINGS = {
  externalEditor:'VS Code',
  endpoint: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-flash',
  thinking: true,
  distro: 'Ubuntu',
  useProjectKey: true,
  contextWindow: 128000,
  defaultWorkspace: '',
  appearanceTheme: defaultTheme,
  appearanceDensity: defaultDensity,
  reduceTransparency: false,
  appearanceColorScheme: 'system',
};

/** Create a portable, per-user environment manifest for a fresh installation. */
function ensureEdaEnvironment(app, userData, workspace) {
  const root = path.join(userData, 'eda-environment');
  fs.mkdirSync(root, {recursive: true});
  const manifest = {
    schema: 1,
    product: 'ChipGO',
    version: app.getVersion(),
    workspace: workspace || null,
    runtimeRoot: runtimeRoot(app),
    dshHome: path.join(userData, 'dsh-home'),
    configuredAt: new Date().toISOString(),
    host: process.platform,
    arch: process.arch,
    externalEngines: {
      docker: 'local Linux containers',
      orfs: workspace ? path.join(engineDirectory(workspace), 'orfs-lock.json') : null,
    },
  };
  writeJsonAtomic(path.join(root, 'environment.json'), manifest);
  return manifest;
}

function shellRoot() {
  return __dirname;
}

/** Packaged DSH runtime files live beside the unpacked app exactly as packaged. */
function runtimeRoot(app) {
  return app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop') : path.join(__dirname, '..');
}

function pluginRoot(app) {
  return path.join(runtimeRoot(app), 'src');
}

function componentRoot(app) {
  return app.isPackaged ? process.resourcesPath : path.join(runtimeRoot(app), '.runtime');
}

/** Remove a UTF-8 BOM so JSON.parse never fails on files written by other tools. */
function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function loadPrefs(userData) {
  const file = path.join(userData, 'settings.json');
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (parsed.homeParticles === false) parsed.reduceTransparency = true;
    delete parsed.homeParticles;
    return {...DEFAULT_SETTINGS, ...parsed};
  } catch {
    return {...DEFAULT_SETTINGS};
  }
}

// Consume a one-shot image request before network/build work. Only doctor
// can replace the last verified receipt, so a failed attempt won't loop.
function takeImageRequest(userData) {
  const prefs = loadPrefs(userData);
  const options = require('./setup/runtime-options.cjs').readOptions(prefs);
  if (options.next) saveSettings(userData, prefs, {runtimeOptions:{...options, next:null}});
  return options.next;
}

function protectDshHome(userData) {
  assertProfileRoots(userData);
  if (process.platform === 'win32') return;
  const dshHome = path.join(userData, 'dsh-home');
  fs.mkdirSync(dshHome, {recursive: true, mode: 0o700});
  const {O_RDONLY, O_DIRECTORY, O_NOFOLLOW} = fs.constants;
  const fd = fs.openSync(dshHome, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const {uid, mode} = fs.fstatSync(fd);
    if (uid !== process.getuid()) throw Error(`Unsafe DSH profile owner: ${dshHome}`);
    if (mode & 0o022) {
      // The owner-only data directory protects the old profile during repair.
      const parent = fs.statSync(userData);
      if (parent.uid !== uid || (parent.mode & 0o077)) {
        throw Error(`Group- or world-writable DSH profile in a shared directory: ${dshHome}`);
      }
    }
    if (mode & 0o077) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Repair the on-disk profile before the Host boots.
 *
 * A UTF-8 BOM or a truncated file makes the official JSON storage units fail to open,
 * which silently leaves `workspace`/`session-controller`/`eda-host` unactivated and
 * removes workspace selection, the directory picker and the composer controls. Keep the
 * corrupt file as a backup and rewrite a valid, BOM-free document instead.
 *
 * @param {string} userData - effective Electron userData directory.
 * @returns {{settingsReset:boolean, workspaceReset:boolean}} repair summary.
 */
function repairStorage(userData) {
  protectDshHome(userData);
  const summary = {settingsReset: false, workspaceReset: false};
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const validJson = raw => {
    try {
      JSON.parse(stripBom(raw));
      return true;
    } catch {
      return false;
    }
  };
  const settingsFile = path.join(userData, 'settings.json');
  try {
    if (fs.existsSync(settingsFile)) {
      const raw = fs.readFileSync(settingsFile, 'utf8');
      if (!validJson(raw)) {
        fs.copyFileSync(settingsFile, settingsFile + '.corrupt-' + stamp + '.bak');
        fs.rmSync(settingsFile, {force: true});
        summary.settingsReset = true;
      } else if (/^\uFEFF/.test(raw)) {
        fs.writeFileSync(settingsFile, stripBom(raw), 'utf8');
      }
    }
  } catch {}
  const workspaceFile = path.join(userData, 'dsh-home', 'storages', 'workspace.json');
  // Leave existing registries for the Host's native migration. Mark only new
  // empty registries initialized so the launcher never adopts its own cwd.
  const emptyWorkspace = {
    unit: {name: 'workspace', version: 3},
    global: {initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: []},
    tables: {workspaces: {}, environments: {}},
  };
  try {
    if (fs.existsSync(workspaceFile)) {
      const raw = fs.readFileSync(workspaceFile, 'utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(stripBom(raw));
      } catch {}
      const usable = parsed && typeof parsed === 'object' && parsed.global && parsed.tables;
      if (!usable) {
        fs.copyFileSync(workspaceFile, workspaceFile + '.corrupt-' + stamp + '.bak');
        fs.mkdirSync(path.dirname(workspaceFile), {recursive: true});
        fs.writeFileSync(workspaceFile, JSON.stringify(emptyWorkspace, null, 2), 'utf8');
        summary.workspaceReset = true;
      } else if (/^\uFEFF/.test(raw)) {
        fs.writeFileSync(workspaceFile, JSON.stringify(parsed, null, 2), 'utf8');
      }
    } else {
      fs.mkdirSync(path.dirname(workspaceFile), {recursive: true});
      fs.writeFileSync(workspaceFile, JSON.stringify(emptyWorkspace, null, 2), 'utf8');
    }
  } catch {}
  return summary;
}

/**
 * Resolve an explicitly selected EDA checkout or a qualified installed engine.
 *
 * The application itself is not a design project. Falling back to cwd, the
 * executable directory, or the bundled source directory made a fresh launch
 * silently register the ChipGO checkout as a user workspace.
 */
function resolveWorkspace(prefs, app, onBinding = () => {}) {
  const {workspaceBinding} = require('../../engine/runner/workspace-binding.cjs');
  const source = process.env.EDA_WORKSPACE?.trim() ? 'environment' : 'settings';
  const value = source === 'environment' ? process.env.EDA_WORKSPACE : prefs.workspace;
  const requested = typeof value === 'string' ? value.trim() : '';
  if (requested) {
    try {
      const binding = workspaceBinding(requested);
      if (binding.reason) onBinding(binding);
      return binding.workspace;
    } catch {
      onBinding({workspace:null, requested, source, reason:'invalid-explicit'});
      return null;
    }
  }
  if (app?.isPackaged) return managedRuntime(app, app.getPath('userData'))?.workspace ?? null;
  return null;
}

function selectWorkspace(prefs, app, userData, {discover = !process.env.EDA_STUDIO_TEST_DATA} = {}) {
  const workspaceDetect = require('./workspace-detect.cjs');
  let binding = null;
  const configured = resolveWorkspace(prefs, app, value => { binding = value; });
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

function projectKey(workspace) {
  if (!workspace) return null;
  const envFile = path.join(workspace, '.env');
  try {
    const line = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find(l => l.trim().startsWith('DEEPSEEK_API_KEY='));
    if (line) return line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '');
  } catch {}
  return process.env.DEEPSEEK_API_KEY || null;
}

/** Resolve the provider credential without exposing it to the renderer or logs. */
function providerKey(prefs, workspace) {
  if (prefs.useProjectKey) return projectKey(workspace);
  if (!prefs.encryptedKey) return null;
  try {
    return safeStorage.decryptString(Buffer.from(prefs.encryptedKey, 'base64'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  // Use the same bounded sharing-violation retries as the data pointer. Windows
  // can temporarily lock a profile file while the previous Host is exiting.
  return replaceJson(file, value, {flag:'wx', mode:0o600});
}

/**
 * Remove one profile link/copy without ever traversing a Windows junction.
 *
 * `unlinkSync` is rejected for directory junctions, and `rmSync(recursive)` can traverse a
 * junction on some Windows builds and delete the real package it points at. Try `rmdir`
 * (which only removes the link) first, then `unlink`, and only use a recursive delete for
 * real directories.
 *
 * @returns {boolean} true when the path no longer exists.
 */
function removeProfileLink(link) {
  const exists = () => {
    try { fs.lstatSync(link); return true; } catch { return false; }
  };
  if (!exists()) return true;
  // readlink works even for a dangling junction whose lstat may report ENOENT, and it is
  // the only safe signal that this path is a link. A link must never be removed with a
  // recursive delete: Node can traverse a Windows junction and delete the real package.
  let linkTarget = null;
  try { linkTarget = fs.readlinkSync(link); } catch {}
  let stat = null;
  try { stat = fs.lstatSync(link); } catch {}
  if (linkTarget !== null || (stat && stat.isSymbolicLink())) {
    const removals = [
      () => fs.rmdirSync(link),
      () => fs.unlinkSync(link),
      () => fs.rmSync(link, {force: true}),
    ];
    for (const remove of removals) {
      try { remove(); } catch {}
      if (!exists()) return true;
    }
    return !exists();
  }
  if (!stat || !stat.isDirectory()) {
    // Unclassifiable path: never risk a recursive delete; report failure so callers abort.
    return false;
  }
  try { fs.rmSync(link, {recursive: true, force: true, maxRetries: 3, retryDelay: 20}); } catch {}
  return !exists();
}

/**
 * Windows can leave a broken directory junction behind after an interrupted
 * install or data-directory migration.  Node then reports UNKNOWN for every
 * operation on the junction, including mkdir/rmdir, so move the containing
 * package scope aside and recreate it instead of blocking Host startup.
 */
function quarantineBrokenPluginScope(scope, userData) {
  const parent = path.dirname(scope);
  const name = path.basename(scope);
  // Keep quarantined junctions outside node_modules: DSH recursively scans
  // package roots and would otherwise discover the stale copy again.
  const backupRoot = path.join(path.dirname(parent), 'plugin-link-backups');
  const backup = path.join(backupRoot, `${name}-stale-${Date.now()}-${process.pid}`);
  try {
    fs.mkdirSync(backupRoot, {recursive: true});
    fs.renameSync(scope, backup);
    try {
      fs.appendFileSync(path.join(userData, 'dsh-shell.log'), `[profile] quarantined broken plugin scope: ${scope} -> ${backup}\n`);
    } catch {}
    return backup;
  } catch {
    return null;
  }
}

/** True when a linked/copied plugin package exposes the file the loader imports. */
function pluginEntryPresent(name, dir) {
  const entry = name === '@agentic-eda/dsh-plugin-eda' ? 'host.mjs' : 'lib/client.js';
  return fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, entry));
}

/**
 * True when the deployment actually works from inside the profile.
 *
 * The host plugin uses workspace imports that only resolve
 * from its real location inside the installation; both a junction and a full copy make the
 * loader import them from the profile and fail with ERR_MODULE_NOT_FOUND for
 * a missing workspace module. The only working host deployment is a tiny shim whose
 * `export * from "file:///<installed host.mjs>"` re-exports the real module, so its relative
 * imports keep resolving next to the installation.
 */
function pluginDeploymentHealthy(name, dir) {
  if (!pluginEntryPresent(name, dir)) return false;
  if (name !== '@agentic-eda/dsh-plugin-eda') return true;
  try {
    const content = fs.readFileSync(path.join(dir, 'host.mjs'), 'utf8');
    return /^\s*export \* from ["']file:/m.test(content);
  } catch {
    return false;
  }
}

/** Content identity for a copied deployment, including generated client assets. */
function pluginFingerprint(dir, shim = false) {
  const hash = createHash('sha256');
  if (shim) {
    // Only the manifest and the absolute import shim are deployed. The host
    // implementation stays in the separately verified application component.
    for (const file of ['host.mjs', 'package.json']) {
      if (!fs.lstatSync(path.join(dir, file)).isFile()) rejectPlugin(dir);
    }
    return hash.update(hostShim(dir)).update('\0')
      .update(fs.readFileSync(path.join(dir, 'package.json'))).digest('hex');
  }
  const visit = (folder, relative = '') => {
    for (const entry of fs.readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      if (['node_modules', '.git', '.runtime', '.eda-runtime-copy.json'].includes(entry.name)) continue;
      const file = path.join(folder, entry.name);
      const name = relative + entry.name;
      if (entry.isSymbolicLink()) throw Error('插件部署不能包含符号链接：' + name);
      if (entry.isDirectory()) visit(file, name + '/');
      else if (entry.isFile()) hash.update(name + '\0').update(fs.readFileSync(file)).update('\0');
    }
  };
  visit(dir);
  return hash.digest('hex');
}

function resetPluginConfiguration(userData) {
  checkProfileLayers(userData, writeJsonAtomic);
}

function hostShim(target) {
  const entry = require('node:url').pathToFileURL(path.join(target, 'host.mjs')).href;
  return `export * from ${JSON.stringify(entry)};\n`;
}

/**
 * Ensure the DSH profile used by this shell exists. The shipped template keeps
 * the official web bundles; the generated patch adds only our EDA plugin rows.
 */
function ensureProfile(app, userData, prefs = DEFAULT_SETTINGS) {
  protectDshHome(userData);
  checkProfileLayers(userData);
  const dshHome = path.join(userData, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', PROFILE_ID);
  const template = path.join(__dirname, 'profile');
  fs.mkdirSync(profileDir, {recursive: true});
  for (const name of ['package.json', 'cordis.patch.yml']) {
    const target = path.join(profileDir, name);
    if (!fs.existsSync(target)) {
      const source = path.join(template, name);
      if (fs.existsSync(source)) fs.copyFileSync(source, target);
      else if (name === 'cordis.patch.yml') fs.writeFileSync(target, '[]\n');
    }
  }
  // The loader resolves profile bundles through the DSH installation; the EDA
  // packages are linked into the profile so the client-module scan sees a real
  // package manifest with its `dsh.client` declaration.
  const nodeModules = path.join(profileDir, 'node_modules');
  fs.mkdirSync(nodeModules, {recursive: true});
  // Override these browser-only rows through the profile. The official packages
  // remain installed, and other client plugins keep the original dependency IDs.
  const keyboardClients = [
    ['ui-trajectory', '@deepseek-ai/dsh-client-ui-trajectory', path.join(pluginRoot(app), 'trajectory-client')],
    ['ui-sidebar-terminal', '@deepseek-ai/dsh-client-ui-sidebar-terminal', path.join(pluginRoot(app), 'terminal-client')],
  ];
  const clientOverrides = [
    ...keyboardClients,
    ['ui-workspace', '@deepseek-ai/dsh-client-ui-workspace', path.join(pluginRoot(app), 'workspace-client')],
    ['ui-agent-preset', '@deepseek-ai/dsh-client-ui-agent-preset', path.join(pluginRoot(app), 'agent-preset-client')],
    ['ui-model-selection', '@deepseek-ai/dsh-client-ui-model-selection', path.join(pluginRoot(app), 'model-selection-client')],
  ];
  const agent = path.resolve(runtimeRoot(app), '../plugins/dsh/agent');
  const workbench = path.join(componentRoot(app), 'chipgo-workbench');
  const links = [
    ['@agentic-eda/dsh-plugin-eda', agent],
    ['@agentic-eda/dsh-client-ui-eda', workbench],
    ...clientOverrides.map(([, name, target]) => [name, target]),
  ];
  checkPackageNames(nodeModules, links);
  for (const [name, target] of links) {
    const link = path.join(nodeModules, name);
    if (!fs.existsSync(target)) {
      if (name.startsWith('@agentic-eda/') || fs.existsSync(link)) throw Error('Missing desktop plugin: ' + target);
      continue;
    }
    const parent = target === workbench ? componentRoot(app) : target === agent ? path.dirname(agent) : pluginRoot(app);
    if (fs.realpathSync(target) !== path.join(fs.realpathSync(parent), path.basename(target))) rejectPlugin(target);
    if (target === workbench) {
      const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
      if (pkg.name !== name || pkg.chipgo?.bridgeApi !== 1) throw Error('Incompatible ChipGO workbench');
      // Only replace the old, shell-owned junction during an in-place upgrade.
      if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink() &&
          fs.realpathSync(link) === path.join(fs.realpathSync(pluginRoot(app)), 'eda-client'))
        removeProfileLink(link);
    }
    if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink() &&
        fs.realpathSync(link) !== fs.realpathSync(target)) rejectPlugin(link);
    if (!pluginEntryPresent(name, target)) throw Error('Incomplete desktop plugin: ' + target);
    const copyMarker = path.join(link, '.eda-runtime-copy.json');
    // The host plugin must always use the absolute-import shim deployment; junctions and
    // full copies break its workspace imports inside the profile.
    const needsShim = name === '@agentic-eda/dsh-plugin-eda';
    // Junctions created by older installs can become dangling after an
    // upgrade/data-directory relocation.  Copies are a little larger but are
    // stable across those moves and avoid another broken junction on Windows.
    const forceCopy = process.env.EDA_STUDIO_FORCE_COPY_PLUGINS === '1';
    let fingerprint = needsShim ? pluginFingerprint(target, true) : undefined;
    let preferCopy = false;
    try {
      const marker = JSON.parse(fs.readFileSync(copyMarker, 'utf8'));
      preferCopy = true; // Keep the working deployment method across upgrades.
      fingerprint ??= pluginFingerprint(target);
      if (marker.target === target && marker.fingerprint === fingerprint) {
        const valid = !fs.lstatSync(link).isSymbolicLink() && !fs.existsSync(path.join(link, 'node_modules')) && (needsShim
          ? ['host.mjs','package.json'].every(file => fs.lstatSync(path.join(link,file)).isFile()) &&
            fs.readFileSync(path.join(link, 'host.mjs'), 'utf8') === hostShim(target) &&
            fs.readFileSync(path.join(link, 'package.json')).equals(fs.readFileSync(path.join(target, 'package.json')))
          : pluginFingerprint(link) === fingerprint);
        if (!valid) rejectPlugin(link);
        continue;
      }
    } catch (error) { if (error.code === 'UNAPPROVED_PLUGIN') throw error; }
    if (!needsShim) {
      try {
        if (fs.realpathSync(link) === fs.realpathSync(target) && pluginEntryPresent(name, link)) continue;
      } catch {}
    }
    removeProfileLink(link);
    // Never continue with a surviving link: the copy fallback below would write through the
    // junction and overwrite the packaged plugin sources themselves (observed as a
    // self-referential host.mjs that fails to import on every launch).
    if (fs.existsSync(link)) rejectPlugin(link);
    fs.mkdirSync(path.dirname(link), {recursive: true});
    try {
      if (preferCopy || needsShim || forceCopy) {
        throw Object.assign(Error(needsShim ? 'host plugin requires the absolute import shim' : 'refresh copied deployment'), {code: 'PROFILE_COPY'});
      }
      fs.symlinkSync(target, link, 'junction');
      fs.realpathSync(link); // Some Windows volumes create an unusable junction.
      if (pluginEntryPresent(name, link)) continue;
      removeProfileLink(link);
    } catch (error) {
      // Keep generated package backups outside node_modules: DSH scans its roots.
      const backups = path.join(profileDir, 'plugin-link-backups');
      fs.mkdirSync(backups, {recursive: true});
      // lstat can report ENOENT for an existing but unreadable reparse point.
      if (fs.readdirSync(path.dirname(link)).includes(path.basename(link))) {
        try { fs.renameSync(link, path.join(backups, name.split('/').pop() + '-' + Date.now())); }
        catch { removeProfileLink(link); }
      }
      removeProfileLink(link);
      if (fs.existsSync(link)) rejectPlugin(link);
      try {
        fs.mkdirSync(link, {recursive: true});
      } catch (mkdirError) {
        const scope = path.dirname(link);
        const backup = quarantineBrokenPluginScope(scope, userData);
        if (!backup) throw mkdirError;
        fs.mkdirSync(scope, {recursive: true});
        fs.mkdirSync(link, {recursive: true});
      }
      // Last safety net: the copy target must be a real directory that is not the packaged
      // source itself. Writing the shim/host copy into the source would make the loader
      // import a module that only re-exports itself.
      let linkStat = null;
      try { linkStat = fs.lstatSync(link); } catch {}
      let linkReal = null;
      let targetReal = null;
      try { linkReal = fs.realpathSync(link); } catch {}
      try { targetReal = fs.realpathSync(target); } catch {}
      if (!linkStat || linkStat.isSymbolicLink() || (linkReal && targetReal && path.resolve(linkReal) === path.resolve(targetReal))) {
        fs.appendFileSync(path.join(userData, 'dsh-shell.log'), `[profile] unsafe plugin fallback target rejected: ${link}\n`);
        rejectPlugin(link);
      }
      if (name === '@agentic-eda/dsh-plugin-eda') {
        // Import the original host in place, preserving its workspace imports.
        fs.copyFileSync(path.join(target, 'package.json'), path.join(link, 'package.json'));
        fs.writeFileSync(path.join(link, 'host.mjs'), hostShim(target));
      } else {
        fs.cpSync(target, link, {recursive: true});
      }
      if (!pluginEntryPresent(name, link)) {
        fs.appendFileSync(path.join(userData, 'dsh-shell.log'), `[profile] plugin fallback incomplete: ${name}\n`);
        continue;
      }
      writeJsonAtomic(copyMarker, {target, fingerprint: fingerprint || pluginFingerprint(target)});
      fs.appendFileSync(path.join(userData, 'dsh-shell.log'), `[profile] using local package fallback for ${name}: ${error.code || 'link unavailable'}\n`);
    }
  }
  for (const [name, target] of links) {
    if (fs.existsSync(target) && !pluginDeploymentHealthy(name, path.join(nodeModules,name))) {
      throw Error('Incomplete desktop plugin deployment: ' + name);
    }
  }
  const patch = path.join(profileDir, 'eda-patch.json');
  const rows = [];
  const {modePresetRows, retiredPresets} = require('../../plugins/dsh/agent/desktop.cjs');
  for (const id of retiredPresets) rows.push({id:`preset-${id}`,disabled:true});
  rows.push({insert:modePresetRows()});
  rows.push({id:'agent-team',config:{defaultEnabled:true}},
    {id:'subagent',config:{maxDepth:1,maxActiveSubagents:3}});
  // The desktop owns the model-facing identity and project context.
  rows.push({id:'system-prompt',config:{includeHarnessIdentity:false,personaPrefix:''}},
    {id:'harness-dev-context',disabled:true});
  // Preserve the existing native tool presentation for Standard.
  rows.push({id:'tool-registry-native',disabled:false}, {id:'tool-registry-ptc',disabled:true});
  rows.push({id:'repeat-tool-reminder',config:{exclude:['eda_*','run_report','run_summary']}});
  rows.push({insert: [
    {id: 'eda-host', name: '@agentic-eda/dsh-plugin-eda'},
    {id: 'eda-client', name: '@agentic-eda/dsh-client-ui-eda'},
  ]});
  // The EDA desktop is its own product: replace the official brand artwork with the
  // EDA chip mark/wordmark (the slots stay owned by the official sidebar).
  rows.push({id: 'ui-brand-official', disabled: true});
  // Browser pairing is independent of the desktop Host connection and ChipGO SSH.
  rows.push({id: 'remote-connection', disabled: true});
  // ChipGO does not attach the upstream session log to model API requests.
  rows.push({id: 'session-log-deepseek', disabled: true}, {id: 'ui-settings-session-log', disabled: true});
  rows.push({id: 'ui-settings-models', config: {credentialOnboarding: false}});
  for (const [id, name, target] of clientOverrides) {
    if (!pluginEntryPresent(name, target) || !pluginDeploymentHealthy(name, path.join(nodeModules, name))) continue;
    const overrideId = keyboardClients.some(([keyboardId])=>keyboardId===id) ? `eda-keyboard-${id}` : `eda-${id}`;
    // Resolve the profile copy explicitly. Bare package names now prefer
    // the web-app dependency, silently skipping the desktop client.
    const entry = require('node:url').pathToFileURL(path.join(nodeModules,name,'host.mjs')).href;
    rows.push({id, disabled: true}, {insert: [{id:overrideId, name:entry}]});
  }
  rows.push(...providerPatchRows(prefs));
  const expectedPatch = writeJsonAtomic(patch, rows);
  if (fs.readFileSync(patch, 'utf8') !== expectedPatch) rejectPlugin(patch);
  return {dshHome, profileDir, patch, nodeModules, customProvider: isCustomProvider(prefs)};
}

/** EDA settings describe a Chat Completions endpoint; map that onto the official pi-ai gateway route. */
function isCustomProvider(prefs) {
  if (process.env.EDA_STUDIO_FORCE_CUSTOM_PROVIDER === '1') return true;
  const endpoint = String(prefs.endpoint || DEFAULT_SETTINGS.endpoint);
  return endpoint.replace(/\/$/, '').toLowerCase() !== DEFAULT_SETTINGS.endpoint.toLowerCase();
}

function gatewayBaseUrl(endpoint) {
  const url = new URL(endpoint);
  let pathname = url.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/chat\/completions$/i, '');
  return url.origin + (pathname === '/' ? '' : pathname);
}

/**
 * Provider rows keep the documented EDA contract: any HTTPS Chat Completions
 * endpoint + model + encrypted key. The default DeepSeek endpoint keeps the
 * official route; other endpoints register one `eda-gateway` pi-ai route.
 */
function providerPatchRows(prefs) {
  const model = String(prefs.model || DEFAULT_SETTINGS.model);
  const contextWindow = Number.isInteger(prefs.contextWindow) && prefs.contextWindow >= 4096
    ? prefs.contextWindow : DEFAULT_SETTINGS.contextWindow;
  if (!isCustomProvider(prefs)) {
    const rows = [];
    if (model !== DEFAULT_SETTINGS.model) rows.push({id: 'agent-default-model', config: {provider: 'deepseek-official', model}});
    return rows;
  }
  const config = {
    displayName: 'EDA 自定义接口',
    api: 'openai-completions',
    baseURL: gatewayBaseUrl(prefs.endpoint),
    apiKeyEnv: 'EDA_LLM_API_KEY',
    defaultContextWindow: contextWindow,
    models: [{
      id: model,
      name: model,
      contextWindow,
      ...(prefs.thinking ? {reasoningEfforts: {off: null, high: 'high'}} : {reasoningEfforts: false}),
    }],
    ...(/deepseek/i.test(new URL(prefs.endpoint).hostname) ? {compat: {thinkingFormat: 'deepseek'}} : {}),
  };
  return [
    {id: 'llm-pi-ai', config: {providers: {'eda-gateway': config}}},
    {id: 'agent-default-model', config: {provider: 'eda-gateway', model, ...(prefs.thinking ? {reasoningEffort: 'high'} : {})}},
  ];
}

// Older profiles may name retired panels. Only return IDs recognized by this shell.
function disabledPanels(ui) {
  const ids = ui?.disabledPanels;
  return Array.isArray(ids) ? OPTIONAL_PANELS.filter(id => ids.includes(id)) : [];
}

/** Settings shape safe to send to the renderer: never includes the credential itself. */
function publicSettings(prefs, workspace) {
  const usesProjectKey = prefs.useProjectKey !== false;
  const hasProjectKey = !!projectKey(workspace);
  const hasStoredKey = typeof prefs.encryptedKey === 'string' && prefs.encryptedKey.length > 0;
  return {
    'chipgo.ui': {disabledPanels: disabledPanels(prefs['chipgo.ui'])},
    runtimeOptions: require('./setup/runtime-options.cjs').readOptions(prefs),
    endpoint: String(prefs.endpoint || DEFAULT_SETTINGS.endpoint),
    model: String(prefs.model || DEFAULT_SETTINGS.model),
    thinking: prefs.thinking !== false,
    distro: String(prefs.distro || DEFAULT_SETTINGS.distro),
    contextWindow: Number.isInteger(prefs.contextWindow) ? prefs.contextWindow : DEFAULT_SETTINGS.contextWindow,
    workspace: workspace || '',
    defaultWorkspace: String(prefs.defaultWorkspace || ''),
    externalEditor: FILE_EDITORS.includes(prefs.externalEditor)?prefs.externalEditor:DEFAULT_SETTINGS.externalEditor,
    appearanceDensity: densities.includes(prefs.appearanceDensity) ? prefs.appearanceDensity : defaultDensity,
    appearanceTheme: themes.includes(prefs.appearanceTheme) ? prefs.appearanceTheme : defaultTheme,
    appearanceGlassAccent: accentThemes.includes(prefs.appearanceGlassAccent) ? prefs.appearanceGlassAccent : defaultTheme,
    reduceTransparency: prefs.reduceTransparency === true,
    appearanceColorScheme: prefs.appearanceColorScheme || 'system',
    useProjectKey: usesProjectKey,
    hasProjectKey,
    hasStoredKey,
    keySource: usesProjectKey ? (hasProjectKey ? 'project' : 'none') : (hasStoredKey ? 'stored' : 'none'),
    providerMode: isCustomProvider(prefs) ? 'custom' : 'deepseek',
  };
}

/** One validation error map shared by the shell IPC and the pure-node unit tests. */
function validateSettingsInput(incoming) {
  const errors = {};
  const value = {};
  const source = incoming && typeof incoming === 'object' ? incoming : {};
  if (source['chipgo.ui'] !== undefined) {
    const ui = source['chipgo.ui'];
    const ids = disabledPanels(ui);
    if (!Array.isArray(ui?.disabledPanels) || Array.isArray(ui) || Object.keys(ui).length !== 1 ||
        !Object.hasOwn(ui, 'disabledPanels') || ids.length !== ui.disabledPanels.length) {
      errors['chipgo.ui'] = 'Expected a list of distinct optional workbench panels';
    } else {
      value['chipgo.ui'] = {disabledPanels: ids};
    }
  }
  if(source.externalEditor!==undefined){
    if(FILE_EDITORS.includes(source.externalEditor))value.externalEditor=source.externalEditor;
    else errors.externalEditor='Unknown external editor';
  }
  if (source.appearanceDensity !== undefined) {
    if (!densities.includes(source.appearanceDensity)) errors.appearanceDensity = 'Unknown interface density';
    else value.appearanceDensity = source.appearanceDensity;
  }
  if (source.appearanceTheme !== undefined) {
    if (!themes.includes(source.appearanceTheme)) errors.appearanceTheme = 'Unknown appearance theme';
    else value.appearanceTheme = source.appearanceTheme;
  }
  if (source.appearanceColorScheme !== undefined) {
    if (!['light','dark','system'].includes(source.appearanceColorScheme)) errors.appearanceColorScheme = 'Unknown color scheme';
    else value.appearanceColorScheme = source.appearanceColorScheme;
  }
  if (source.reduceTransparency !== undefined) {
    if (typeof source.reduceTransparency !== 'boolean') errors.reduceTransparency = 'Expected a boolean';
    else value.reduceTransparency = source.reduceTransparency;
  }
  if (source.endpoint !== undefined) {
    const endpoint = String(source.endpoint || '').trim();
    let parsed;
    try { parsed = new URL(endpoint); } catch { parsed = null; }
    const loopback = parsed && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]');
    if (!parsed || !(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback))) {
      errors.endpoint = '端点必须是 HTTPS 地址（本地 localhost 网关可用 HTTP）';
    } else if (!/\/chat\/completions\/?$/i.test(parsed.pathname)) {
      errors.endpoint = '端点路径必须以 /chat/completions 结尾';
    } else {
      value.endpoint = endpoint.replace(/\/+$/, '');
    }
  }
  if (source.model !== undefined) {
    const model = String(source.model || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,119}$/.test(model)) errors.model = '模型名只能包含字母、数字、点、下划线、冒号、斜杠和连字符';
    else value.model = model;
  }
  if (source.contextWindow !== undefined) {
    const window = Number(source.contextWindow);
    if (!Number.isInteger(window) || window < 8000 || window > 4000000) errors.contextWindow = '上下文窗口必须是 8000–4000000 的整数';
    else value.contextWindow = window;
  }
  if (source.distro !== undefined) {
    const distro = String(source.distro || '').trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(distro)) errors.distro = '旧版环境名称只能包含字母、数字、点、下划线和连字符';
    else value.distro = distro;
  }
  if (source.thinking !== undefined) value.thinking = source.thinking === true || source.thinking === 'true';
  if (source.useProjectKey !== undefined) value.useProjectKey = source.useProjectKey === true || source.useProjectKey === 'true';
  if (source.apiKey !== undefined && source.apiKey !== null) {
    const apiKey = String(source.apiKey);
    if (apiKey !== '') {
      if (apiKey.length < 8 || apiKey.length > 4096 || /[\s\u0000-\u001f]/.test(apiKey)) errors.apiKey = 'Key 长度需为 8–4096 且不能包含空白或控制字符';
      else value.apiKey = apiKey;
    } else {
      value.clearStoredKey = true;
    }
  }
  if (source.runtimeOptions !== undefined) {
    try { value.runtimeOptions = require('./setup/runtime-options.cjs').validate(source.runtimeOptions); }
    catch { errors.runtimeOptions = 'Invalid runtime options'; }
  }
  if (source.workspace !== undefined) {
    const workspace = String(source.workspace || '').trim();
    if (workspace && !require('../../engine/runner/workspace-binding.cjs').isEngineRoot(workspace)) {
      errors.workspace = '工作区必须是指向 ChipGO 源码目录的绝对路径（需包含 desktop/eda/engine.py）';
    } else {
      value.workspace = workspace ? path.resolve(workspace) : '';
    }
  }
  if (source.defaultWorkspace !== undefined) {
    const directory = String(source.defaultWorkspace || '').trim();
    let valid = directory === '';
    try { valid ||= path.isAbsolute(directory) && fs.statSync(directory).isDirectory(); } catch {}
    if (!valid) errors.defaultWorkspace = '默认工作区必须是已存在的目录的绝对路径';
    else value.defaultWorkspace = directory ? path.resolve(directory) : '';
  }
  return {value, errors};
}

/**
 * Persist validated EDA settings. The API key is encrypted through Electron
 * safeStorage and never returned; saving a new key switches off project-key mode.
 * @returns {{errors: Record<string, string>, prefs: object}}
 */
function saveSettings(userData, currentPrefs, incoming, uiText = zh => zh) {
  const current = {...DEFAULT_SETTINGS, ...(currentPrefs || {})};
  const {value, errors} = validateSettingsInput(incoming);
  const next = {...current};
  if (value.runtimeOptions) next.runtimeOptions = value.runtimeOptions;
  if (value['chipgo.ui']) {
    const previous = current['chipgo.ui'];
    const ui = previous && typeof previous === 'object' && !Array.isArray(previous) ? {...previous} : {};
    const ids = value['chipgo.ui'].disabledPanels;
    if (ids.length) ui.disabledPanels = ids;
    else delete ui.disabledPanels;
    if (Object.keys(ui).length) next['chipgo.ui'] = ui;
    else delete next['chipgo.ui'];
  }
  for (const key of ['endpoint', 'model', 'contextWindow', 'distro', 'thinking', 'useProjectKey', 'workspace', 'defaultWorkspace', 'appearanceTheme', 'appearanceDensity', 'reduceTransparency', 'appearanceColorScheme','externalEditor']) {
    if (value[key] !== undefined) next[key] = value[key];
  }
  if (accentThemes.includes(value.appearanceTheme)) next.appearanceGlassAccent = value.appearanceTheme;
  else if (value.appearanceTheme === 'classic' && accentThemes.includes(current.appearanceTheme)) next.appearanceGlassAccent = current.appearanceTheme;
  if (value.clearStoredKey) delete next.encryptedKey;
  if (value.apiKey && !Object.keys(errors).length) {
    // A keyring can lock between discovery and encryption. Never publish a
    // provider switch until the system can read back its encrypted credential.
    let encrypted;
    try {
      if (safeStorage?.isEncryptionAvailable() &&
          (process.platform !== 'linux' || !['basic_text','unknown'].includes(safeStorage.getSelectedStorageBackend()))) {
        const candidate = safeStorage.encryptString(value.apiKey);
        if (candidate.length && safeStorage.decryptString(candidate) === value.apiKey) {
          encrypted = candidate.toString('base64');
        }
      }
    } catch { /* Do not return keyring diagnostics that may include credentials. */ }
    if (!encrypted) {
      errors.apiKey = uiText(
        '系统安全存储不可用。请解锁系统密钥环或钥匙串后重试，原设置已保留。',
        'Secure storage is unavailable. Unlock your system keyring or keychain and retry. Your settings are unchanged.',
      );
    } else {
      next.encryptedKey = encrypted;
      next.useProjectKey = false;
    }
  }
  if (Object.keys(errors).length > 0) return {errors, prefs: current};
  writeJsonAtomic(path.join(userData, 'settings.json'), next);
  return {errors: {}, prefs: next};
}

/** Session-scoped SQLite/JSONL data must not be shared with the official ~/.dsh. */
function isolatedDshEnv({dshHome, workspace, key, customProvider = false}) {
  const env = {...process.env};
  // In DSH any nonempty DISABLED value opts out, including "0". An invalid
  // channel list also disables uploads. Never expand a user's channel choice.
  let disabled = false;
  let mode;
  // Windows folds case when spawning. Remove aliases before setting our values.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'DSH_TELEMETRY_DISABLED' && env[name]) disabled = true;
    if (name.toUpperCase() === 'DSH_TELEMETRY_MODE' && env[name]) {
      const channels = env[name] === 'FEEDBACK_ONLY' ? ['FEEDBACK'] : env[name].split(',').map(s => s.trim());
      const allowed = channels.filter(channel => ['FEEDBACK','PRODUCT'].includes(channel));
      mode = allowed.length === channels.length ? (mode || allowed).filter(c => allowed.includes(c)) : [];
    }
    if (/^(NODE_OPTIONS|NODE_PATH|NODE_COMPILE_CACHE|ELECTRON_RUN_AS_NODE|DSH_.*|CHIPGO_COMPONENT_TRIAL|EDA_WORKSPACE|EDA_STUDIO_DSH_SHELL|EDA_LLM_API_KEY|DEEPSEEK_API_KEY)$/i.test(name)) delete env[name];
  }
  if (disabled) env.DSH_TELEMETRY_DISABLED = '1';
  if (mode) env.DSH_TELEMETRY_MODE = [...new Set(mode)].join(',') || 'DISABLED';
  env.DSH_HOME = dshHome;
  env.EDA_WORKSPACE = workspace || '';
  env.EDA_STUDIO_DSH_SHELL = '1';
  // Keep credentials out of the profile. Custom gateways also read EDA_LLM_API_KEY.
  if (key && customProvider) env.EDA_LLM_API_KEY = key;
  if (key) env.DEEPSEEK_API_KEY = key;
  return env;
}

module.exports = {
  PROFILE_ID, DEFAULT_SETTINGS, shellRoot, runtimeRoot, pluginRoot, componentRoot,
  loadPrefs, takeImageRequest, repairStorage, assertProfileRoots, resolveWorkspace, selectWorkspace, providerKey, ensureProfile, resetPluginConfiguration, ensureEdaEnvironment, isolatedDshEnv, writeJsonAtomic,
  isCustomProvider, gatewayBaseUrl, providerPatchRows, removeProfileLink, pluginEntryPresent,
  publicSettings, validateSettingsInput, saveSettings,
};
