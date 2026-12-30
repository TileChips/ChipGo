// Preload for the DSH-based shell.
//
// The official web frontend runs in its normal *web* runtime here: we deliberately
// do not set `documentElement.dataset.platform`, because that marker switches the
// official client plugins into "desktop" mode, which requires the full Electron
// product API (native shortcuts/menus/updater) that this shell does not claim.
// Only explicit, narrow native capabilities are exposed.
const {contextBridge, ipcRenderer, webFrame} = require('electron');
// Bundled into preload.bundle.cjs so the sandbox never needs a filesystem require.
const {installBootOverlay, syncBootLanguage, HIDE_OFFICIAL_LOADING_CSS} = require('./startup-overlay.cjs');

// Resolve history once per Host document, never on the local launch surface.
let snapshot;
function bootAppearance() {
  return snapshot ??= ipcRenderer.sendSync('eda:boot-appearance');
}

// Host restarts use a new loopback origin. Seed DSH's owned selection before its
// stores initialize, so reopening the app does not create an unsolicited blank.
// Preserve a valid selection and leave first-use behavior unchanged when empty.
if(location.protocol==='http:' && location.hostname==='127.0.0.1'){
  try {
    require('./runtime-notice.cjs').runtimeNotice(ipcRenderer);
    const ids=bootAppearance()?.sessionIds;
    if(Array.isArray(ids)&&ids.length){
      let selected=null;
      try {selected=JSON.parse(localStorage.getItem('dsh.sessions.current')||'{}').sessionId;} catch {}
      if(!ids.includes(selected))localStorage.setItem('dsh.sessions.current',JSON.stringify({sessionId:ids[0]}));
    }
  } catch {}
}

if ((location.protocol === 'http:' && location.hostname === '127.0.0.1') || location.pathname.endsWith('/startup.html')) {
  const {mountWafer} = require('../../plugins/dsh/workbench/preload.mjs');
  let release;
  document.addEventListener('chipgo-boot-wafer', event => {
    const overlay = event.target;
    if (overlay !== document.getElementById('eda-boot-overlay')) return;
    // The launch clock bridges the two boot documents. Later previews start
    // from the initial orientation, independent of the app's uptime.
    const startedAt = Number.isFinite(event.detail) ? event.detail : undefined;
    release?.();
    const observer = new MutationObserver(() => {
      if (!overlay.isConnected) release();
    });
    observer.observe(overlay.parentNode, {childList:true});
    let stop;
    const frame = requestAnimationFrame(() => {
      stop = mountWafer(overlay, 'eda-boot-wafer', startedAt);
    });
    release = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      stop?.();
      release = null;
    };
  });
  window.addEventListener('pagehide', () => release?.(), {once:true});
  // Mutation observers run before rendering, including on reload and Host restart.
  const mount = () => {
    if (!document.documentElement) return false;
    installBootOverlay(bootAppearance());
    return true;
  };
  if (!mount()) {
    const observer = new MutationObserver(() => { if (mount()) observer.disconnect(); });
    observer.observe(document, {childList: true});
  }
}

// Hide the official Harness boot node at document start.  The main process
// adds the same rule after navigation as a fallback, but doing it here avoids
// a one-frame flash before the EDA Workbench overlay is mounted.
try {
  Promise.resolve(webFrame.insertCSS(HIDE_OFFICIAL_LOADING_CSS)).catch(() => {});
} catch {}

// ---------------------------------------------------------------------------
// EDA product identity for the reused official runtime.
//
// The official web client is the rendering kernel, not the product: this shell
// presents itself as ChipGO. Keep the tab/window title on the EDA name
// and dismiss the official preview notice so first use starts in the workbench
// rather than in DSH's own onboarding.
// ---------------------------------------------------------------------------
const productTitle = () => String(document.documentElement?.lang || navigator.language).toLowerCase().startsWith('zh')
  ? 'ChipGO（芯片设计工作台）' : 'ChipGO (Chip Design Workbench)';
function adoptTitle() {
  try {
    if (document.title !== productTitle()) document.title = productTitle();
  } catch {}
}
function installTitleGuard() {
  if (process.isMainFrame && ['win32','linux'].includes(process.platform))
    require('./window-caption.cjs').installWindowCaption(bootAppearance(),
      listener => ipcRenderer.on('chipgo:caption-fullscreen',(_event,fullScreen)=>listener(fullScreen)),
      args => ipcRenderer.invoke('eda-desktop:caption-menu',args));
  adoptTitle();
  try {
    const root = document.documentElement;
    const syncLanguage = () => {
      syncBootLanguage(document);
      const language = root.lang.toLowerCase().split('-')[0];
      if (language === 'zh' || language === 'en') ipcRenderer.send('eda:workbench-language', language);
    };
    if (location.protocol === 'http:') {
      syncLanguage();
      new MutationObserver(syncLanguage).observe(root, {attributes: true, attributeFilter: ['lang']});
    }
    const observer = new MutationObserver(() => {
      if (document.title !== productTitle()) adoptTitle();
    });
    observer.observe(root, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['lang']});
  } catch {}
}
function dismissOfficialPreview() {
  let attempts = 0;
  const dismiss = () => {
    for (const dialog of document.querySelectorAll('[role="dialog"], dialog')) {
      const text = (dialog.textContent || '');
      if (!/预览版|Preview|preview/i.test(text)) continue;
      const button = [...dialog.querySelectorAll('button')]
        .find(candidate => /^(继续|Continue)$/i.test((candidate.textContent || '').trim()));
      if (button) {
        button.click();
        return true;
      }
    }
    return false;
  };
  if (dismiss()) return;
  const timer = setInterval(() => {
    attempts += 1;
    if (dismiss() || attempts > 120) clearInterval(timer);
  }, 100);
}
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', () => {
    installTitleGuard();
    dismissOfficialPreview();
  }, {once: true});
} else {
  installTitleGuard();
  dismissOfficialPreview();
}

const bridge = {
  bridgeApi: 1,
  protocolVersion: 1,
  registerPresentation: handler => {
    if(typeof handler!=='function')throw Error('A presentation handler is required');
    const listener=async (_event,message)=>{
      if(!message || (message.method!=='caption-menu' && !require('../../plugins/dsh/shared/desktop-contract.cjs').presentationMethods.includes(message.method)))return;
      try {ipcRenderer.send('chipgo:presentation-result',{id:message.id,ok:true,value:await handler(message.method,message.args)});}
      catch(error){ipcRenderer.send('chipgo:presentation-result',{id:message.id,ok:false,error:{code:error?.code,message:String(error?.message || error)}});}
    };
    ipcRenderer.on('chipgo:presentation-command',listener);
    return ()=>ipcRenderer.removeListener('chipgo:presentation-command',listener);
  },
  getBootstrap: () => ipcRenderer.invoke('eda-desktop:bootstrap'),
  savePicoTutorial: incoming => ipcRenderer.invoke('eda-desktop:save-pico-tutorial', incoming),
  promptTemplates: change => ipcRenderer.invoke('eda-desktop:prompt-templates', change),
  runtimeStatus: () => ipcRenderer.invoke('eda-desktop:runtime-status'),
  clearCache: () => ipcRenderer.invoke('eda-desktop:clear-cache'),
  getSettings: () => ipcRenderer.invoke('eda-desktop:settings'),
  saveSettings: incoming => ipcRenderer.invoke('eda-desktop:save-settings', incoming || {}),
  detectEdaWorkspace: () => ipcRenderer.invoke('eda-desktop:detect-edaworkspace'),
  renderLayout: incoming => ipcRenderer.invoke('eda-desktop:render-layout', incoming || {}),
  onLayoutProgress: callback => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('eda-desktop:layout-progress', listener);
    return () => ipcRenderer.removeListener('eda-desktop:layout-progress', listener);
  },
  layoutWindow: (command, preview) => ipcRenderer.invoke('eda-desktop:layout-window', command, preview),
  pickDirectory: options => ipcRenderer.invoke('eda-desktop:pick-directory', options || {}),
  pickFiles: options => ipcRenderer.invoke('eda-desktop:pick-files', options || {}),
  // Conversation/data directory: the profile can move off AppData to a user-selected
  // directory (packaged default: <install dir>/user-data).
  uninstallApp: options => ipcRenderer.invoke('eda-desktop:uninstall-app', options),
  getStorageInfo: () => ipcRenderer.invoke('eda-desktop:storage-info'),
  chooseStorageDir: () => ipcRenderer.invoke('eda-desktop:storage-choose'),
  setStorageDir: dir => ipcRenderer.invoke('eda-desktop:storage-set', {dir}),
  relaunchApp: () => ipcRenderer.invoke('eda-desktop:relaunch'),
  // Project files: only directory paths cross this boundary, never file paths.
  readSpec: cwd => ipcRenderer.invoke('eda-desktop:read-spec', {cwd}),
  resolveSpecSources: (cwd, sources) => ipcRenderer.invoke('eda-desktop:resolve-spec-sources', {cwd,sources}),
  writeSpec: (cwd, spec) => ipcRenderer.invoke('eda-desktop:write-spec', {cwd, spec}),
  listDesignInputs: (cwd, sessionId) => ipcRenderer.invoke('eda-desktop:list-design-inputs', {cwd, sessionId}),
  readDesignInput: (cwd, path, sessionId, reportWindow) => ipcRenderer.invoke('eda-desktop:read-design-input', {cwd, path, sessionId, reportWindow}),
  fileReview: incoming=>ipcRenderer.invoke('eda-desktop:file-review',incoming),
  readWorkbenchSummary: (sessionId, cwd, detailRunId, progressOnly) => ipcRenderer.invoke('eda-desktop:read-workbench-summary', {sessionId, cwd, detailRunId, progressOnly}),
  optimizationStage: incoming => ipcRenderer.invoke('eda-desktop:optimization-stage', incoming),
  optimizationPlan: incoming => ipcRenderer.invoke('eda-desktop:optimization-plan', incoming),
  workbenchHealth: () => ipcRenderer.invoke('eda-desktop:workbench-health'),
  environmentCheck: incoming => ipcRenderer.invoke('eda-desktop:environment-check', incoming),
  executionTarget: incoming => ipcRenderer.invoke('eda-desktop:execution-target', incoming),
  sshEvidence: incoming => ipcRenderer.invoke('eda-desktop:ssh-evidence', incoming),
  manualLibrary: incoming => ipcRenderer.invoke('eda-desktop:manual-library', incoming),
  toolCatalog: sessionId => ipcRenderer.invoke('eda-desktop:tool-catalog',sessionId),
  stopWorkbenchRun: incoming => ipcRenderer.invoke('eda-desktop:stop-workbench-run', incoming),
  readWorkbenchFile: incoming => ipcRenderer.invoke('eda-desktop:read-workbench-file', incoming || {}),
  listWorkbenchFiles: incoming => ipcRenderer.invoke('eda-desktop:list-workbench-files', incoming || {}),
  projectFileTree: incoming => ipcRenderer.invoke('eda-desktop:project-file-tree',incoming),
  readWorkbenchBytes: incoming => ipcRenderer.invoke('eda-desktop:read-workbench-bytes', incoming || {}),
  openPath: (target, options) => ipcRenderer.invoke('eda-desktop:open-path', target, options),
  revealPath: target => ipcRenderer.invoke('eda-desktop:reveal-path', target),
  restartHost: () => ipcRenderer.invoke('eda-desktop:restart-host'),
  installUpdate: asset => ipcRenderer.invoke('eda-desktop:install-update', asset || {}),
  checkUpdate: () => ipcRenderer.invoke('eda-desktop:check-update'),
  getUpdateReceipt: () => ipcRenderer.invoke('eda-desktop:update-receipt'),
  acknowledgeUpdate: version => ipcRenderer.invoke('eda-desktop:acknowledge-update', version),
  onUpdateProgress: callback => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('eda-desktop:update-progress', listener);
    return () => ipcRenderer.removeListener('eda-desktop:update-progress', listener);
  },
  // Permanently delete one conversation's local Session directory (the renderer
  // archives the Session first, which also stops its running work).
  deleteConversation: sessionId => ipcRenderer.invoke('eda-desktop:delete-session', {sessionId}),
  onSessionDeleted: callback => {
    const listener = (_event, sessionId) => callback(sessionId);
    ipcRenderer.on('eda-desktop:session-deleted', listener);
    return () => ipcRenderer.removeListener('eda-desktop:session-deleted', listener);
  },
  // Export one conversation's trajectory (Markdown summary or lossless JSONL);
  // the main process opens the native save dialog.
  exportTrajectory: (sessionId, format, raw) => ipcRenderer.invoke('eda-desktop:export-trajectory', {sessionId, format, raw}),
};

contextBridge.exposeInMainWorld('__EDA_DESKTOP__', bridge);
