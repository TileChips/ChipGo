'use strict';
const projectFiles = require('../../../plugins/dsh/shared/project-files.cjs');

function registerProject({handle, log, nativePathAllowed, uiText, workbenchWorkspace}) {
  // Project spec file and design-input listing. The renderer only supplies a
  // project directory (never a file path); project-files.cjs owns the file
  // naming, containment checks and bounded validation. Logs stay path-only.
  const projectPayload = (incoming) =>
    incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : null;
  const logProjectPath = (value) => {
    try {
      return String(JSON.stringify(value)).slice(0, 512);
    } catch {
      return '<unprintable>';
    }
  };
  handle('eda-desktop:read-spec', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('read-spec rejected invalid payload');
      return {
        ok: false,
        error: {
          code: 'invalid-payload',
          message: uiText('无效的规格读取请求', 'Invalid spec read request'),
        },
      };
    }
    try {
      const result = projectFiles.readSpecFile({cwd: payload.cwd});
      if (result.code === 'not-found') return result;
      log(
        `read-spec ok=${result.ok === true} cwd=${logProjectPath(payload.cwd)}${result.ok ? ` bytes=${result.bytes}` : ` code=${result.code}`}`,
      );
      return result;
    } catch (error) {
      log(`read-spec internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`);
      return {
        ok: false,
        error: {
          code: 'internal',
          message: uiText(
            '读取规格文件时发生内部错误',
            'Internal error while reading the spec file',
          ),
        },
      };
    }
  });
  handle('eda-desktop:resolve-spec-sources', (event, incoming = {}) => {
    if (event?.api && !nativePathAllowed(incoming.cwd))
      throw Error(uiText('项目目录不可用', 'Project folder is unavailable'));
    try {
      return projectFiles.resolveSpecSources(projectPayload(incoming) || {});
    } catch {
      return {ok: false, code: 'unreadable', entries: []};
    }
  });
  handle('eda-desktop:write-spec', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('write-spec rejected invalid payload');
      return {
        ok: false,
        error: {
          code: 'invalid-payload',
          message: uiText('无效的规格写入请求', 'Invalid spec write request'),
        },
      };
    }
    try {
      const result = projectFiles.writeSpecFile({cwd: payload.cwd, spec: payload.spec});
      if (result.ok)
        log(
          `write-spec ok cwd=${logProjectPath(payload.cwd)} bytes=${result.bytes} backup=${result.backupPath ? 'yes' : 'no'}`,
        );
      else if (result.errors)
        log(
          `write-spec rejected cwd=${logProjectPath(payload.cwd)} fields=${Object.keys(result.errors).join('|')}`,
        );
      else log(`write-spec failed cwd=${logProjectPath(payload.cwd)} code=${result.code}`);
      return result;
    } catch (error) {
      log(
        `write-spec internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`,
      );
      return {
        ok: false,
        error: {
          code: 'internal',
          message: uiText(
            '写入规格文件时发生内部错误',
            'Internal error while writing the spec file',
          ),
        },
      };
    }
  });
  handle('eda-desktop:list-design-inputs', (_event, incoming = {}) => {
    const payload = projectPayload(incoming);
    if (!payload) {
      log('list-design-inputs rejected invalid payload');
      return {
        ok: false,
        error: {
          code: 'invalid-payload',
          message: uiText('无效的设计输入列表请求', 'Invalid design input list request'),
        },
      };
    }
    try {
      const result = projectFiles.listProjectDesignInputs({
        cwd: payload.cwd,
        sessionId: payload.sessionId,
        workspace: workbenchWorkspace(),
      });
      log(
        `list-design-inputs ok=${result.ok === true} cwd=${logProjectPath(payload.cwd)}${result.ok ? ` entries=${result.entries.length}` : ` code=${result.code}`}`,
      );
      return result;
    } catch (error) {
      log(
        `list-design-inputs internal error cwd=${logProjectPath(payload.cwd)} ${error?.message || error}`,
      );
      return {
        ok: false,
        error: {
          code: 'internal',
          message: uiText(
            '读取设计输入列表时发生内部错误',
            'Internal error while listing design inputs',
          ),
        },
      };
    }
  });
  handle('eda-desktop:read-design-input', async (_event, incoming = {}) => {
    const result = await projectFiles.readProjectDesignInput({
      ...incoming,
      workspace: workbenchWorkspace(),
    });
    return result.ok
      ? result
      : {
          ...result,
          message: uiText(
            '无法预览此设计输入，请检查文件是否存在且为项目内的文本文件。',
            'Cannot preview this design input. Check that it exists and is a text file inside the project.',
          ),
        };
  });
  handle('eda-desktop:project-file-tree', async (_event, incoming = {}) => {
    if (!nativePathAllowed(incoming.cwd))
      throw Error(uiText('项目目录不可用', 'Project folder is unavailable'));
    try {
      return await projectFiles.projectFileTree(incoming);
    } catch (error) {
      if (incoming.mode === 'list' && error?.code === 'ENOENT')
        return {
          ok: false,
          code: 'project-tree-folder-missing',
          message: uiText('项目目录不存在', 'Project folder does not exist'),
        };
      throw Error(uiText('无法读取此项目文件或目录', 'Cannot read this project file or folder'));
    }
  });
}

module.exports = {registerProject};
