'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sessionStore = require('../session-store.cjs');
const sessionExport = require('../session-export.cjs');

function registerSessions({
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
}) {
  handle('eda-desktop:delete-session', async (_event, incoming = {}) => {
    const sessionId = typeof incoming.sessionId === 'string' ? incoming.sessionId : '';
    const dshHome = () => state.hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home');
    const workspace = state.hostInfo?.workspace;
    const attempt = () => sessionStore.deleteSession({dshHome: dshHome(), sessionId, workspace});
    let result = attempt();
    if (!result.ok && result.retryable === true) {
      log(`delete-session locked; restarting Host to release the log id=${sessionId}`);
      try {
        await restartHost(() => {
          result = attempt();
        });
      } catch (error) {
        log('delete-session restart failed: ' + (error?.stack || error));
        result = {ok: false, code: 'host-restart-failed', message: error?.message || String(error)};
      }
    }
    log(
      `delete-session ok=${result.ok === true} id=${sessionId}${result.code ? ` code=${result.code}` : ''}`,
    );
    if (result.ok && state.win && !state.win.isDestroyed()) {
      state.win.webContents.send(
        'eda-desktop:session-deleted',
        result.removedSessionId || sessionId,
      );
    }
    return result;
  });
  // A preview and the saved file always come from the same snapshot.
  // The native save dialog owns the destination; no renderer path crosses the IPC.
  handle('eda-desktop:export-trajectory', async (event, incoming = {}) => {
    const sessionId = typeof incoming.sessionId === 'string' ? incoming.sessionId : '';
    const format = incoming.format === 'jsonl' ? 'jsonl' : 'markdown';
    const dshHome = state.hostInfo?.paths?.dshHome || path.join(userData, 'dsh-home');
    try {
      const read = sessionExport.readSessionLog({dshHome, sessionId});
      if (!read.ok) {
        log(`export-trajectory failed id=${sessionId} code=${read.code}`);
        return read;
      }
      const exportedAt = new Date().toISOString();
      const locale = uiLanguage();
      const raw = incoming.raw === true && !event?.api;
      const text = raw ? read.text : require('../trajectory-share.cjs').shareLog(read.text);
      const content =
        format === 'jsonl'
          ? text
          : sessionExport.renderTrajectoryMarkdown(text, {
              sessionId,
              file: read.file,
              exportedAt,
              locale,
            }).markdown;
      if (event?.api)
        return {ok: true, format, content, bytes: Buffer.byteLength(content), source: read.name};
      const preview = await dialog.showMessageBox(state.win, {
        type: raw ? 'warning' : 'info',
        message: raw
          ? uiText(
              '原始导出可能包含凭据、绝对路径和工程内容。',
              'Raw exports may contain credentials, absolute paths and project content.',
            )
          : uiText(
              '脱敏预览。分享前请检查完整文件，工程内容和敏感信息仍可能保留。',
              'Redacted preview. Review the full file for project data and remaining secrets before sharing.',
            ),
        detail: content.slice(0, 1500) + (content.length > 1500 ? '\n…' : ''),
        buttons: [uiText('取消', 'Cancel'), uiText('另存为…', 'Save as…')],
        defaultId: raw ? 0 : 1,
        cancelId: 0,
      });
      if (preview.response !== 1) return {ok: false, cancelled: true};
      const extension = format === 'jsonl' ? 'jsonl' : 'md';
      const save = await dialog.showSaveDialog(state.win, {
        title: uiText('导出轨迹', 'Export trajectory'),
        defaultPath: path.join(
          app.getPath('documents'),
          sessionExport.suggestedExportName({
            text: raw ? text : '',
            locale,
            sessionId,
            format,
            exportedAt,
          }),
        ),
        filters: [{name: format === 'jsonl' ? 'JSONL' : 'Markdown', extensions: [extension]}],
      });
      if (save.canceled || !save.filePath) return {ok: false, cancelled: true};
      fs.writeFileSync(save.filePath, content, {encoding: 'utf8', mode: 0o600});
      nativeExportPaths.add(fs.realpathSync(save.filePath));
      const bytes = Buffer.byteLength(content);
      log(`export-trajectory ok format=${format} bytes=${bytes} id=${sessionId}`);
      return {ok: true, path: save.filePath, bytes, format, source: read.name};
    } catch (error) {
      log(`export-trajectory internal error id=${sessionId} ${error?.message || error}`);
      return {ok: false, code: 'internal', message: error?.message || String(error)};
    }
  });
}

module.exports = {registerSessions};
