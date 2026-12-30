// Access to the ChipGO Electron native bridge from inside the official web UI.
//
// The shell preloads `window.__EDA_DESKTOP__`.
// Every call is optional: the same bundle also runs in a plain browser tab, where the
// bridge is absent and the panel must stay readable instead of throwing.
import {lz, tr} from './i18n.js';
import {createSpecReader} from './workbench-cache.mjs';
import {zhMission} from './locales-mission.js';

/**
 * Localized copy from the shared EDA dictionary. When no locale service is bound
 * (pure Node callers such as the unit tests) the Chinese dictionary value keeps the
 * established bridge messages; the UI always resolves the active language.
 */
function text(key) {
  const value = tr(key, '');
  return value === '' || value === key ? (zhMission[key] ?? key) : value;
}

// Unversioned preloads predate bridgeApi and implement the original API.
export const BRIDGE_API = 1;
const compatible = version => version === undefined || version === BRIDGE_API;
let incompatibleBridge;

/** Read the preload bridge, if this page runs inside a compatible desktop shell. */
export function desktopBridge() {
  if (typeof __CHIPGO_COMMUNITY__ !== 'undefined' && __CHIPGO_COMMUNITY__) return undefined;
  if (typeof window === 'undefined') return undefined;
  const bridge = window.__EDA_DESKTOP__;
  if (bridge && typeof bridge === 'object' && bridge !== incompatibleBridge && compatible(bridge.bridgeApi)) return bridge;
}

/** Whether native actions (open/reveal/pick) are available. */
export function hasDesktopBridge() {
  return desktopBridge() !== undefined;
}

/** Normalize one thrown value into a short human-readable message. */
export function errorMessage(error) {
  if (error === null || error === undefined) return text('bridge.unknownError');
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message) return error.message;
  return String(error);
}

let bootstrapPromise;

/**
 * Read the shell bootstrap once and cache it for the plugin lifetime.
 * Resolves to the bootstrap object, or `{error}` when the bridge is absent or fails.
 */
export function loadBootstrap({refresh = false} = {}) {
  if (!refresh && bootstrapPromise !== undefined) return bootstrapPromise;
  const bridge = desktopBridge();
  const call = bridge && typeof bridge.getBootstrap === 'function' ? bridge.getBootstrap.bind(bridge) : undefined;
  if (bridge && !call) incompatibleBridge = bridge;
  bootstrapPromise = call
    ? Promise.resolve()
      .then(() => call())
      .then(value => {
        if (!value || typeof value !== 'object' || !compatible(value.bridgeApi) || value.error) {
          incompatibleBridge = bridge;
          return {error: text('bridge.unavailable')};
        }
        return value;
      })
      .catch(error => {
        incompatibleBridge = bridge;
        return {error: errorMessage(error)};
      })
    : Promise.resolve({error: text('bridge.unavailable')});
  return bootstrapPromise;
}

/** Invoke one native bridge action, normalizing absence and failures into a RejectionError. */
async function invoke(method, ...args) {
  const bridge = desktopBridge();
  const call = bridge && typeof bridge[method] === 'function' ? bridge[method] : undefined;
  if (call === undefined) throw new Error(text('bridge.unavailable'));
  return await call.apply(bridge, args);
}

/** Open an absolute path with the operating system's default handler. */
export async function openPath(target, options) {
  if (typeof target !== 'string' || target === '') throw new Error(text('bridge.emptyPath'));
  return await invoke('openPath', target, options);
}

/** Reveal an absolute path in the operating system's file manager. */
export async function revealPath(target) {
  if (typeof target !== 'string' || target === '') throw new Error(text('bridge.emptyPath'));
  return await invoke('revealPath', target);
}

export const runtimeStatus = () => invoke('runtimeStatus');
export const clearCache = () => invoke('clearCache');
export async function workbenchHealth() { return await invokeResult('workbenchHealth'); }
export async function environmentCheck(action,sessionId) {
  const result=await invokeResult('environmentCheck',{action,...(sessionId?{sessionId}:{})});
  if(!result.ok)throw Error(result.message || text('bridge.invalidData'));
  return result;
}
export async function executionTarget(action,target) {
  return await invokeResult('executionTarget',{action,...(target?{target}:{})});
}
export async function sshEvidence(request) {
  const result=await invokeResult('sshEvidence',request);
  if(!result.ok)throw Error(result.error?.message || result.message || text('bridge.invalidData'));
  return result;
}
export async function optimizationStage(incoming) { return await invokeResult('optimizationStage',incoming); }
export async function optimizationPlan(incoming) { return await invokeResult('optimizationPlan',incoming); }
export async function stopWorkbenchRun(incoming) { return await invokeResult('stopWorkbenchRun', incoming); }

/** Ask the shell for one local directory; returns `{cancelled}` or `{paths}`. */
export async function pickDirectory(title) {
  return await invoke('pickDirectory', title ? {title} : {});
}

/** Ask the shell for local files; returns `{cancelled}` or `{paths}`. */
export async function pickFiles(title) {
  return await invoke('pickFiles', title ? {title} : {});
}

/** Read the effective conversation/data directory and the packaged default. */
export async function getStorageInfo() {
  return await invoke('getStorageInfo');
}

// Only forward cleanup choices. The desktop resolves the profile and image.
export const uninstallApp = ({trashData, cleanupImage}) => invokeResult('uninstallApp', {
  trashData: trashData === true, cleanupImage: cleanupImage === true,
});

/** Ask the shell for a new conversation/data directory; `{cancelled}` or `{paths}`. */
export async function chooseStorageDir() {
  return await invoke('chooseStorageDir');
}

/** Move the profile (sessions, settings, attachments) to a new directory. */
export async function setStorageDir(dir) {
  return await invokeResult('setStorageDir', dir);
}

/** Detect an EDA runtime checkout from the user's recent workspaces. */
export async function detectEdaWorkspace() {
  return await invoke('detectEdaWorkspace');
}

/** Relaunch the application after a storage directory change. */
export async function relaunchApp() {
  return await invoke('relaunchApp');
}

/** Restart the DSH Host with freshly saved settings, then reload the official UI. */
export async function restartHost() {
  return await invoke('restartHost');
}

/** Download and launch the platform installer, then let the shell restart itself. */
export async function installUpdate(asset) {
  if (!asset || typeof asset !== 'object') return {ok: false, code: 'invalid-update', message: text('bridge.invalidUpdateAsset')};
  return await invokeResult('installUpdate', asset);
}

export async function checkUpdate() { return await invokeResult('checkUpdate'); }
export const getUpdateReceipt = () => invokeResult('getUpdateReceipt');
export const acknowledgeUpdate = version => invokeResult('acknowledgeUpdate', version);
export const onUpdateProgress = listener => desktopBridge()?.onUpdateProgress?.(listener);

/**
 * Permanently delete one conversation's local Session directory.
 *
 * The caller must first archive the Session through the official Workspace service
 * (that stops running work and hides the row). Failures are returned as data so the
 * confirmation dialog can show a real reason instead of blanking the page.
 */
export async function deleteConversation(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return {ok: false, code: 'invalid-session-id', message: text('bridge.invalidSessionId')};
  }
  return await invokeResult('deleteConversation', sessionId);
}

/**
 * Export one conversation's trajectory.
 *
 * `format` is `markdown` (readable, bounded summary) or `jsonl` (lossless canonical
 * session events). The native shell opens the save dialog and returns
 * `{ok, path, bytes, format}`, or `{ok:false, cancelled:true}`.
 */
export async function exportTrajectory(sessionId, format = 'markdown', raw = false) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return {ok: false, code: 'invalid-session-id', message: text('bridge.noExportable')};
  }
  const safeFormat = format === 'jsonl' ? 'jsonl' : 'markdown';
  return await invokeResult('exportTrajectory', sessionId, safeFormat, raw);
}

/** Read the EDA settings with the credential masked (never returns the Key itself). */
export async function loadSettings() {
  return await invoke('getSettings');
}

/** Save EDA settings; the shell validates, encrypts the Key and returns masked settings. */
export async function saveSettings(incoming) {
  const result = await invoke('saveSettings', incoming || {});
  if (result?.ok) window.dispatchEvent(new CustomEvent('eda-settings-saved', {detail: result.settings}));
  return result;
}

/** Render the optional KLayout layout thumbnail for one existing run attempt. */
export async function renderLayout(incoming) {
  return await invoke('renderLayout', incoming || {});
}

export async function layoutWindow(command, preview) {
  const bridge = desktopBridge();
  const unavailable = () => new Error(lz(
    '当前窗口尚未加载独立版图查看器。重新打开源码测试版后即可使用。',
    'This window has not loaded the separate layout viewer. Reopen the source test build to use it.',
  ));
  if (typeof bridge?.layoutWindow !== 'function') throw unavailable();
  try {
    return await bridge.layoutWindow(command, preview);
  } catch (error) {
    // Reloading the renderer can load a new preload while the old main process
    // still owns the registered IPC handlers.
    if (/No handler registered for ['"]eda-desktop:layout-window['"]/i.test(errorMessage(error))) {
      throw unavailable();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Project spec file + design inputs.
//
// Unlike the older actions above, these calls are expected to fail as data: the
// workbench always wants an `{ok:false, ...}` result (missing bridge, invalid
// directory, missing file...) instead of a rejection that would blank the panel.
// ---------------------------------------------------------------------------
/** Normalized "no desktop shell" result; copy follows the active UI language. */
function bridgeUnavailable() {
  return {ok: false, code: 'bridge-unavailable', message: text('bridge.unavailable')};
}

async function invokeResult(method, ...args) {
  const bridge = desktopBridge();
  const call = bridge && typeof bridge[method] === 'function' ? bridge[method] : undefined;
  if (call === undefined) return bridgeUnavailable();
  try {
    const result = await call.apply(bridge, args);
    return result && typeof result === 'object' ? result : {ok: false, code: 'bridge-error', message: text('bridge.invalidData')};
  } catch (error) {
    return {ok: false, code: 'bridge-error', message: errorMessage(error)};
  }
}

const projectSpec=createSpecReader(cwd=>invokeResult('readSpec',cwd),{successTtl:10000});
const projectInputs=createSpecReader(key=>{
  const [cwd,sessionId]=JSON.parse(key);
  return invokeResult('listDesignInputs',cwd,sessionId ?? undefined);
},{successTtl:10000,capacity:12});

/** Read the project spec file `<cwd>/eda-spec.json`; never throws. */
export async function readSpec(cwd, options) {
  if (typeof cwd !== 'string' || cwd === '') return {ok: false, code: 'invalid-cwd', message: text('bridge.invalidCwd')};
  return projectSpec(cwd, options);
}

export async function resolveSpecSources(cwd, sources) {
  return await invokeResult('resolveSpecSources', cwd, sources);
}

/** Validate and save the project spec file `<cwd>/eda-spec.json`; never throws. */
export async function writeSpec(cwd, spec) {
  if (typeof cwd !== 'string' || cwd === '') return {ok: false, code: 'invalid-cwd', message: text('bridge.invalidCwd')};
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return {ok: false, code: 'invalid-spec', message: text('bridge.invalidSpec')};
  }
  const result = await invokeResult('writeSpec', cwd, spec);
  if (result.ok) { projectSpec.invalidate(cwd); projectInputs.clear(); }
  return result;
}

/** List bounded design-input files under one project directory; never throws. */
export async function listDesignInputs(cwd, sessionId, options) {
  if (typeof cwd !== 'string' || cwd === '') return {ok: false, code: 'invalid-cwd', message: text('bridge.invalidCwd')};
  return projectInputs(JSON.stringify([cwd,sessionId,options?.workspace]),options);
}

export async function readDesignInput(cwd, path, sessionId, reportWindow) {
  return await invokeResult('readDesignInput', cwd, path, sessionId, reportWindow);
}
export async function reviewDesignInput(request) {return await invokeResult('fileReview',request);}

/** Read the local EDA runtime projection when the DSH workspace root is a design checkout. */
export async function readWorkbenchSummary(sessionId, cwd = '', detailRunId, progressOnly = false) {
  if (typeof sessionId !== 'string' || sessionId === '') return {ok: false, code: 'invalid-session-id', message: text('bridge.invalidSessionId')};
  return await invokeResult('readWorkbenchSummary', sessionId, cwd, detailRunId, progressOnly);
}

/** Read a bounded text page from the bound EDA runtime through the desktop bridge. */
export async function readWorkbenchFile(path, options = {}) {
  if (typeof path !== 'string' || path === '') return {ok: false, code: 'invalid-workbench-path', message: text('bridge.invalidWorkbenchPath')};
  return await invokeResult('readWorkbenchFile', {path, ...options});
}

/** List one bounded EDA runtime directory through the desktop bridge. */
export async function listWorkbenchFiles(path,scopeRoot,offset=0) {
  if (typeof path !== 'string' || path === '') return {ok: false, code: 'invalid-workbench-path', message: text('bridge.invalidWorkbenchPath')};
  return await invokeResult('listWorkbenchFiles', scopeRoot?{path,scopeRoot,offset}:{path});
}
export async function projectFileTree(request){return await invokeResult('projectFileTree',request);}

/** Read bounded binary evidence (for layout thumbnails) through the desktop bridge. */
export async function readWorkbenchBytes(path, {binary = false,scopeRoot,layoutOffset} = {}) {
  if (typeof path !== 'string' || path === '') return {ok: false, code: 'invalid-workbench-path', message: text('bridge.invalidWorkbenchPath')};
  return await invokeResult('readWorkbenchBytes', {path, binary,layoutOffset,...(scopeRoot?{scopeRoot}:{})});
}

/** Join path segments with forward slashes for display; never used for filesystem access. */
export function joinPath(...parts) {
  return parts
    .filter(part => typeof part === 'string' && part !== '')
    .join('/')
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/');
}

/** Last path segment of a Windows or POSIX path, without the shell's own parsing. */
export function baseName(target) {
  if (typeof target !== 'string' || target === '') return '';
  const normalized = target.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return index === -1 ? normalized : normalized.slice(index + 1);
}
