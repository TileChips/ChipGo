'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const profile = require('../profile.cjs');

function layoutOutcome(detail, error, stderr, phase) {
  if (!error && detail?.ok===true) return {ok:true,detail,error:null};
  const reason=String(detail?.error || stderr?.trim() || error?.message || 'Missing layout export receipt')
    .replace(/[\r\n\t]+/g,' ').replace(/(authorization|token|password)([=: ]+)\S+/ig,'$1$2[redacted]').slice(-1200);
  return {ok:false,detail,error:reason,phase,code:error?.code ?? null,signal:error?.signal ?? null,killed:!!error?.killed};
}

function registerFiles({
  handle,
  state,
  log,
  nativePathAllowed,
  shell,
  uiText,
  userData,
  workbenchWorkspace,
}) {
  handle('eda-desktop:open-path', async (_event, target, options) => {
    if (!nativePathAllowed(target))
      throw Error(
        uiText(
          '只能打开受信任工作区中的路径',
          'Only paths inside trusted workspaces may be opened',
        ),
      );
    if (['preferred', 'vscode'].includes(options?.editor)) {
      if (
        !/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|svh|md|csv|lyrdb|lef|def|tcl|out|err)$/i.test(
          target,
        ) ||
        !fs.statSync(target).isFile()
      )
        throw Error(
          uiText('只能在编辑器中打开文本报告', 'Only text reports can be opened in the editor'),
        );
      const editor =
        options.editor === 'vscode'
          ? 'VS Code'
          : profile.publicSettings(profile.loadPrefs(userData), '').externalEditor;
      if (editor === 'system') {
        const error = await shell.openPath(target);
        if (error) throw Error(error);
        return {ok: true};
      }
      const line = Number.isSafeInteger(options.line) && options.line > 0 ? options.line : 1;
      const missingEditor = () =>
        Error(
          uiText(
            `找不到 ${editor}。请将其命令加入 PATH。`,
            `${editor} was not found. Add its command to PATH.`,
          ),
        );
      const executable =
        editor === 'GVim'
          ? 'gvim'
          : editor === 'Emacs'
            ? 'emacs'
            : process.platform === 'win32'
              ? await require('../editor-launcher.cjs').windowsVSCode()
              : 'code';
      if (!executable) throw missingEditor();
      const args = editor === 'VS Code' ? ['--goto', `${target}:${line}`] : [`+${line}`, target];
      await new Promise((resolve, reject) => {
        const child = spawn(executable, args, {detached: true, stdio: 'ignore', windowsHide: true});
        child.once('error', (error) => reject(error.code === 'ENOENT' ? missingEditor() : error));
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
      });
      return {ok: true};
    }
    if (options?.editor === true && process.platform === 'win32') {
      if (
        !/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|md|csv|lyrdb|lef|def|tcl)$/i.test(target) ||
        !fs.statSync(target).isFile()
      )
        throw Error(
          uiText('只能在编辑器中打开文本报告', 'Only text reports can be opened in the editor'),
        );
      const windowsRoot = process.env.SystemRoot;
      if (!windowsRoot || !path.isAbsolute(windowsRoot))
        throw Error(
          uiText('无法定位 Windows 系统目录', 'Could not locate the Windows system directory'),
        );
      await new Promise((resolve, reject) => {
        const child = spawn(path.join(windowsRoot, 'System32', 'notepad.exe'), [target], {
          detached: true,
          stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
      });
      return {ok: true};
    }
    if (
      fs.statSync(target).isFile() &&
      !/\.(?:json|jsonl|log|rpt|sdc|txt|v|sv|vh|md|png|gds|gdsii|oas|lef|def|odb|csv|html|pdf)$/i.test(
        target,
      )
    )
      throw Error(uiText('不允许打开该文件类型', 'This file type cannot be opened'));
    const error = await shell.openPath(target);
    if (error) throw Error(error);
    return {ok: true};
  });
  handle('eda-desktop:reveal-path', (_event, target) => {
    if (!nativePathAllowed(target))
      throw Error(
        uiText(
          '只能显示受信任工作区中的路径',
          'Only paths inside trusted workspaces may be revealed',
        ),
      );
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
      const requested =
        typeof incoming.workspace === 'string' && path.isAbsolute(incoming.workspace)
          ? fs.realpathSync(incoming.workspace)
          : null;
      if (
        !requested ||
        ![activeWorkspace, ...state.hostInfo.historyWorkspaces].some(
          (root) => !path.relative(root, requested),
        )
      ) {
        throw Error(
          uiText(
            '所选运行不在当前 EDA 工作区',
            'The selected run is outside the current EDA workspace',
          ),
        );
      }
      workspace = requested;
    }
    const env = require('../../../engine/runner/environment-command.cjs').toolEnvironment({
      ...process.env,
      EDA_WORKSPACE: workspace,
    });
    const distro = prefs.distro || 'Ubuntu';
    const command = require('../../../engine/runner/environment-command.cjs').previewCommand(
      workspace,
      evidenceDir,
      attempt,
      distro,
      process.platform,
      env,
      interactive === true,
      stage,
      activeWorkspace,
    );
    const key = JSON.stringify([workspace, evidenceDir, attempt, interactive === true, stage]);
    if (layoutJobs.has(key)) return layoutJobs.get(key);
    const {execFile} = require('node:child_process');
    const job = new Promise((resolve) => {
      let lastPhase='launch';
      const child = execFile(
        command.executable,
        command.args,
        {
          timeout: interactive
            ? require('../../../plugins/dsh/shared/desktop-contract.cjs').layoutExportTimeoutMs
            : 240000,
          windowsHide: true,
          env,
        },
        (error, stdout, stderr) => {
          const detail =
            String(stdout || '')
              .trim()
              .split(/\r?\n/)
              .map((line) => {
                try {
                  return JSON.parse(line);
                } catch {
                  return null;
                }
              })
              .findLast((line) => typeof line?.ok === 'boolean') ?? null;
          const outcome=layoutOutcome(detail,error,stderr,lastPhase);
          const {detail:receipt,...diagnostic}=outcome;
          if (!outcome.ok) log('render-layout '+evidenceDir+'/'+attempt+' ok=false '+JSON.stringify({
            stage:stage || 'latest',interactive:!!interactive,...diagnostic,
          }));
          resolve(outcome);
        },
      );
      require('node:readline')
        .createInterface({input: child.stdout})
        .on('line', (line) => {
          let phase;
          try {
            phase = JSON.parse(line)?.layout_progress;
            if (typeof phase==='string') lastPhase=phase.slice(0,80);
          } catch {
            return;
          }
          if (
            event.sender &&
            !event.sender.isDestroyed() &&
            [
              'start-container',
              'read-odb',
              'export-geometry',
              'write-pages',
              'render-gds',
            ].includes(phase)
          ) {
            event.sender.send('eda-desktop:layout-progress', {
              evidenceDir,
              attempt,
              stage,
              interactive: interactive === true,
              phase,
            });
          }
        });
    });
    layoutJobs.set(key, job);
    try {
      return await job;
    } finally {
      layoutJobs.delete(key);
    }
  });
  // Conversation deletion: the renderer first archives the Session through the
  // official client service (that stops running work and hides the row); this native
  // call removes the durable directory. A locked session log is retried after the
  // Host is restarted, and the window reloads onto the fresh Host.
}

module.exports = {registerFiles,layoutOutcome};
