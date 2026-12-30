'use strict';
const path = require('node:path');
const profile = require('../profile.cjs');
const workspaceDetect = require('../workspace-detect.cjs');
const storageDirs = require('../data-dir.cjs');

function registerSettings({
  apiDiscoveryFile,
  beginQuit,
  shell,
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
}) {
  handle('eda-desktop:prompt-templates', (_event, change) =>
    require('../prompt-templates.cjs').promptTemplates(userData, change),
  );
  const status = () => require('../setup/runtime-options.cjs').runtimeStatus(userData, app.isPackaged);
  handle('eda-desktop:runtime-status', status);
  handle('eda-desktop:settings', () => {
    const prefs = profile.loadPrefs(userData);
    const {workspace, binding} = runtimeSelection(prefs);
    return {
      ok: true,
      settings: {
        ...profile.publicSettings(prefs, workspace),
        componentSet: state.componentSet?.status(),
        defaultConversationDirectory,
        workspaceBinding: binding,
      },
    };
  });
  handle('eda-desktop:save-settings', (_event, incoming = {}) => {
    if (incoming.runtimeOptions?.next && !require('../setup/runtime-options.cjs').imageInfo(userData,app.isPackaged).canSwitch)
      throw Error(uiText('镜像由外部配置管理', 'Image source is managed externally'));
    const current = profile.loadPrefs(userData);
    const result = profile.saveSettings(userData, current, incoming, uiText);
    const {workspace, binding} = runtimeSelection(result.prefs);
    const settings = {
      ...profile.publicSettings(result.prefs, workspace),
      componentSet: state.componentSet?.status(),
      defaultConversationDirectory,
      workspaceBinding: binding,
    };
    const error = Object.values(result.errors)[0];
    if (error) return {ok: false, error, errors: result.errors, settings};
    if (incoming.appearanceColorScheme !== undefined) updateCaptionColors();
    log(
      `settings saved provider=${settings.providerMode} model=${settings.model} workspace=${workspace || '<none>'}`,
    );
    return {ok: true, errors: result.errors, settings};
  });
  // Detect the EDA runtime checkout from the recent project list so Settings can offer a
  // one-click binding instead of requiring the user to browse the filesystem.
  handle('eda-desktop:detect-edaworkspace', () => {
    const prefs = profile.loadPrefs(userData);
    const {workspace: current, binding} = runtimeSelection(prefs);
    const registryFile = workspaceDetect.workspaceRegistryFile(
      state.hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home'),
    );
    const candidates = workspaceDetect.detectWorkspaceCandidates({prefs, registryFile});
    log(
      `workspace detection requested current=${current || '<none>'} candidates=${candidates.length}`,
    );
    return {ok: true, current: current || null, binding, candidates};
  });
  handle('eda-desktop:pick-directory', async (_event, options = {}) => {
    const defaultPath =
      profile.loadPrefs(userData).defaultWorkspace || defaultConversationDirectory;
    const result = await dialog.showOpenDialog(state.win, {
      title: options.title || uiText('选择目录', 'Choose a directory'),
      defaultPath,
      properties: ['openDirectory'],
    });
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  handle('eda-desktop:pick-files', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(state.win, {
      title: options.title || uiText('选择文件', 'Choose files'),
      properties: ['openFile', 'multiSelections'],
    });
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  // Conversation/data directory: the profile (settings, sessions, attachments) can live
  // outside AppData. A packaged install defaults to <install dir>/user-data; changing the
  // directory copies the profile and asks for a restart.
  const maintenance = {app, state, shell, dialog, baseUserData, userData, uiText, log, apiDiscoveryFile, beginQuit};
  // This action requires a trusted, visible renderer and native confirmation.
  // It is deliberately absent from the automation capability catalog.
  handle('eda-desktop:uninstall-app', (event, options) => {
    if (!event?.sender || event.sender !== state.win?.webContents || !state.win.isVisible()) {
      return {ok:false, cancelled:true};
    }
    return require('../uninstall.cjs').uninstall(maintenance, options);
  });
  handle('eda-desktop:storage-info', () => ({
    uninstall: require('../uninstall.cjs').planUninstall(maintenance),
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
    const result = await dialog.showOpenDialog(state.win, {
      title: uiText('选择对话与数据的存放目录', 'Choose the conversation data directory'),
      defaultPath: app.getPath('userData'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? {cancelled: true} : {paths: result.filePaths};
  });
  handle('eda-desktop:storage-set', (_event, incoming = {}) => {
    if (process.env.EDA_STUDIO_TEST_DATA) {
      return {
        ok: false,
        code: 'test-profile',
        message: uiText(
          '测试配置下不能修改数据目录',
          'The data directory cannot be changed in a test profile',
        ),
      };
    }
    const target =
      typeof incoming.dir === 'string' && path.isAbsolute(incoming.dir.trim())
        ? path.resolve(incoming.dir.trim())
        : '';
    if (!target || !path.isAbsolute(target)) {
      return {
        ok: false,
        code: 'invalid-dir',
        message: uiText('请选择有效的绝对路径', 'Choose a valid absolute directory'),
      };
    }
    try {
      const current = app.getPath('userData');
      storageDirs.scheduleMigration(baseUserData, current, target);
      return {ok: true, dir: target, restartRequired: path.resolve(current) !== target};
    } catch (error) {
      return {ok: false, code: 'storage-failed', message: error?.message || String(error)};
    }
  });
  handle('eda-desktop:relaunch', () => {
    app.relaunch();
    app.quit();
    return {ok: true};
  });
}

module.exports = {registerSettings};
