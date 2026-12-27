import * as optionalBridge from '../bridge.js';
import {createTwoFilesPatch} from 'diff';
import {collectTreePages, readProjectTreeFile} from '../project-file-source.mjs';
import {absolutePath, unwrap} from '../runs.js';
import {lz} from '../i18n.js';
import {treeEntries, visibleName} from '../../../shared/file-tree-rules.cjs';
import {unavailableTreeBridge} from '../data/loader.mjs';

const {baseName, joinPath} = optionalBridge;
export function workbenchDocuments({
  data,
  setReport,
  showSidebarFile,
  effectiveSessionId,
  sessionRuns,
  workspace,
  run,
  sessionCwd,
  referenceRecords,
  openReport,
}) {
  const openProjectTreeDocument = async (cwd, path, {first, last = first} = {}) => {
    const read = (reportWindow) =>
      readProjectTreeFile(optionalBridge.projectFileTree, cwd, path, reportWindow);
    const initial = await optionalBridge.projectFileTree({cwd, path, mode: 'read'});
    const legacy = unavailableTreeBridge(initial) && data.projectTreeRemote;
    const preview = initial.ok
      ? initial.value
      : legacy
        ? {...(await legacy.read(path)), absolutePath: joinPath(cwd, path)}
        : null;
    if (!preview)
      throw Error(initial.message ?? lz('无法预览项目文件', 'Cannot preview project file'));
    if (first !== undefined) {
      const total = legacy
        ? preview.text
          ? preview.text.replace(/\r?\n$/, '').split('\n').length
          : 0
        : (await read({mode: 'document'})).total;
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last > total ||
        last - first >= 120
      )
        throw Error(lz('引用行号已超出文件范围。', 'Referenced lines are outside the file.'));
    }
    setReport(null);
    return showSidebarFile({
      ...preview,
      path,
      kind: 'code',
      readWindow: legacy ? undefined : read,
      view:
        first === undefined ? undefined : {range: last > first ? [first, last] : null, line: first},
    });
  };

  const openSourceLocation = async ({path, first, last = first, symbol, previewOnly = false}) => {
    const inputs = data.designInputs;
    if (inputs?.status !== 'ok' || !effectiveSessionId)
      throw Error(
        lz('当前会话没有可用的设计输入。', 'No design inputs are available for this conversation.'),
      );
    const normalize = (value) =>
      String(value ?? '')
        .replaceAll('\\', '/')
        .replace(/^\.\//, '');
    const requested = normalize(path);
    if (!previewOnly && !symbol && /\.(?:rpt|log)$/i.test(requested)) {
      for (const candidate of sessionRuns) {
        if (!candidate.evidenceDir) continue;
        const root = normalize(absolutePath(workspace, candidate.evidenceDir)).replace(/\/$/, '');
        const relative = requested.startsWith(root + '/')
          ? requested.slice(root.length + 1)
          : candidate === run
            ? requested
            : '';
        if (!relative) continue;
        const loaded = await data.readReportFile(relative, candidate).catch(() => null);
        if (!loaded) continue;
        const extent = await loaded.readWindow?.({mode: 'document'});
        if (!extent || first < 1 || last < first || last > extent.total || last - first >= 120)
          break;
        setReport(null);
        return showSidebarFile({
          ...loaded,
          path: relative,
          absolutePath: loaded.path,
          runId: candidate.id,
          displayPath: relative,
          kind: 'report',
          view: {range: [first, last], line: first},
        });
      }
      throw Error(
        lz('当前会话找不到该报告行。', 'The report line is unavailable for this conversation.'),
      );
    }
    const entries = previewOnly
      ? inputs.entries.filter((entry) => entry.participation !== 'missing')
      : inputs.entries.filter((entry) => /\.(?:svh?|vh?|sdc|tcl)$/i.test(entry.relPath));
    const eligible = symbol
      ? entries.filter((entry) => /\.(?:svh?|vh?)$/i.test(entry.relPath))
      : entries.filter((entry) =>
          [entry.relPath, entry.name, joinPath(inputs.cwd, entry.relPath)]
            .map(normalize)
            .includes(requested),
        );
    if (eligible.length > 80)
      throw Error(lz('请指定 RTL 文件后再定位符号。', 'Specify an RTL file to locate the symbol.'));
    const candidates = [];
    for (let cursor = 0; cursor < eligible.length; cursor += 4) {
      const group = await Promise.allSettled(
        eligible.slice(cursor, cursor + 4).map(async (entry) => {
          const readWindow = async (options) =>
            unwrap(
              await optionalBridge.readDesignInput(
                inputs.cwd,
                entry.relPath,
                effectiveSessionId,
                options,
              ),
            );
          if (!symbol) return [{entry, readWindow, line: first}];
          const index = await readWindow({mode: 'document'});
          const declarations =
            index.symbols?.filter(
              (item) => ['module', 'instance'].includes(item.kind) && item.name === symbol,
            ) ?? [];
          if (declarations.length)
            return declarations.map((item) => ({entry, readWindow, line: item.line}));
          // A timing endpoint can be an exact port declaration. Synthesized names
          // without a source map are deliberately left unresolved.
          const result = await readWindow({
            mode: 'search',
            query: `(?:^|[(,])\\s*(?:input|output|inout)\\b[^;()/]*\\b${symbol}\\b`,
            regex: true,
            caseSensitive: true,
          });
          return (result.marks ?? []).map((item) => ({entry, readWindow, line: item.line}));
        }),
      );
      for (const item of group) if (item.status === 'fulfilled') candidates.push(...item.value);
      if (candidates.length > 1) break;
    }
    if (
      !candidates.length &&
      !symbol &&
      !previewOnly &&
      /\.(?:svh?|vh?|sdc|tcl)$/i.test(requested)
    ) {
      const root = normalize(inputs.cwd).replace(/\/$/, '');
      const relative = requested.startsWith(root + '/')
        ? requested.slice(root.length + 1)
        : requested;
      if (!/^(?:[a-z]:|\/)/i.test(relative))
        return openProjectTreeDocument(inputs.cwd, relative, {first, last});
    }
    if (candidates.length !== 1)
      throw Error(
        candidates.length
          ? lz('存在多个 RTL 定义，无法唯一定位。', 'Several RTL definitions match this location.')
          : lz('没有对应的 RTL 源码位置。', 'No matching RTL source location was found.'),
      );
    const {entry, readWindow, line} = candidates[0];
    const preview = await unwrap(
      await optionalBridge.readDesignInput(inputs.cwd, entry.relPath, effectiveSessionId),
    );
    const extent = previewOnly ? null : await readWindow({mode: 'document'});
    const end = symbol ? line : last;
    if (
      !previewOnly &&
      (!Number.isSafeInteger(line) ||
        !Number.isSafeInteger(end) ||
        line < 1 ||
        end < line ||
        end > extent.total ||
        end - line >= 120)
    )
      throw Error(lz('引用行号已超出文件范围。', 'Referenced lines are outside the file.'));
    const review = async (request = {}) => {
      const result = await optionalBridge.reviewDesignInput({
        sessionId: effectiveSessionId,
        file: entry.relPath,
        absolutePath: preview.absolutePath,
        operation: request.operation ?? 'inspect',
        changeId: request.changeId,
        hunkId: request.hunkId,
        includeText: request.includeText,
      });
      if (!result.ok)
        throw Error(result.message ?? lz('文件审阅不可用', 'File review is unavailable'));
      return result.value;
    };
    setReport(null);
    return showSidebarFile({
      ...preview,
      readWindow,
      review,
      path: entry.relPath,
      kind: 'code',
      view: previewOnly ? undefined : {range: end > line ? [line, end] : null, line},
    });
  };
  const crossProbe = (symbol) => {
    if (!/^[A-Za-z_]\w*$/.test(symbol ?? ''))
      throw Error(
        lz(
          '这个网表名称没有可验证的 RTL 映射。',
          'This netlist name has no verifiable RTL mapping.',
        ),
      );
    return openSourceLocation({symbol});
  };
  const compareReport = async (document) => {
    const relative = document.displayPath;
    const index = sessionRuns.findIndex((item) => item.id === document.runId);
    const prior = index >= 0 ? sessionRuns[index + 1] : null;
    if (!relative || !prior)
      throw Error(lz('没有上一轮运行的同名报告。', 'No corresponding report from the prior run.'));
    let previous;
    try {
      previous = await data.readReportFile(relative, prior);
    } catch {
      throw Error(lz('没有上一轮运行的同名报告。', 'No corresponding report from the prior run.'));
    }
    const expand = async (entry) => {
      if (!entry.truncated) return entry.text;
      const meta = await entry.readWindow?.({mode: 'document'});
      if (!meta || meta.truncated || meta.total > 12000)
        throw Error(
          lz('该报告超出逐行对比范围。', 'This report exceeds the line comparison limit.'),
        );
      const lines = [];
      for (let offset = 0; offset < meta.total; offset += 400) {
        const part = await entry.readWindow({mode: 'lines', offset, limit: 400});
        if (part.revision !== meta.revision)
          throw Error(lz('报告正在更新，请重试。', 'The report is changing. Try again.'));
        lines.push(...part.rows.map((row) => row.text));
      }
      return lines.join('\n');
    };
    const [oldText, newText] = await Promise.all([expand(previous), expand(document)]);
    const patch = createTwoFilesPatch(
      `${prior.id}/${relative}`,
      `${document.runId}/${relative}`,
      oldText,
      newText,
      '',
      '',
      {context: 4, timeout: 1000},
    );
    if (!patch)
      throw Error(lz('报告比较超过时间限制。', 'Report comparison exceeded its time limit.'));
    setReport(null);
    return showSidebarFile({path: `${relative}.diff`, kind: 'diff', text: patch});
  };

  const readerOptions = (document, sidebar = false) => {
    const reportRun = sessionRuns.find((item) => item.id === document.runId);
    const config = {
      live: reportRun?.live === true,
      breadcrumbRoot: baseName(sessionCwd),
      referencedLines: referenceRecords
        .filter((entry) => entry.path === (document.absolutePath ?? document.path))
        .map((entry) => entry.range),
    };
    if (document.kind === 'diff') return config;
    if (reportRun?.evidenceDir) {
      const root = absolutePath(workspace, reportRun.evidenceDir);
      const list = async (directory) => {
        if (
          typeof directory !== 'string' ||
          /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(directory)
        )
          throw Error(lz('目录不属于当前运行', 'Folder is outside the current run'));
        const folder = absolutePath(
          workspace,
          [reportRun.evidenceDir, directory].filter(Boolean).join('/'),
        );
        const result = await collectTreePages(async (offset) => {
          const response = await optionalBridge.listWorkbenchFiles(folder, root, offset);
          if (!response?.ok)
            throw Error(response?.message ?? lz('无法读取目录', 'Cannot read folder'));
          return response.value;
        });
        return {
          rows: treeEntries(result.entries, directory).sort(
            (a, b) =>
              a.kind.localeCompare(b.kind) ||
              a.name.localeCompare(b.name, undefined, {numeric: true}),
          ),
          truncated: result.truncated,
        };
      };
      config.browseFiles = async (directory) =>
        (await list(directory)).rows
          .filter((item) => item.kind === 'file' && item.previewable !== false)
          .map(({name, path}) => ({name, path}));
      config.openSibling = async (relative) => {
        if (!sidebar) return openReport(relative, baseName(relative), reportRun);
        const loaded = await data.readReportFile(relative, reportRun);
        return showSidebarFile({
          ...loaded,
          path: relative,
          absolutePath: loaded.path,
          displayPath: relative,
          runId: reportRun.id,
          kind: /\.(?:svh?|vh?|sdc|tcl)$/i.test(relative) ? 'code' : 'report',
        });
      };
      config.treeSource = {
        key: root,
        absoluteRoot: root,
        label: baseName(root),
        list,
        open: config.openSibling,
      };
    } else if (document.kind === 'code' && data.designInputs?.status === 'ok') {
      const {cwd, entries} = data.designInputs;
      const list = async (directory) => {
        const prefix = directory ? directory + '/' : '';
        const result = await collectTreePages(async (offset) => {
          const response = await optionalBridge.projectFileTree({
            cwd,
            path: directory,
            mode: 'list',
            offset,
          });
          if (response.ok) return response.value;
          if (unavailableTreeBridge(response) && data.projectTreeRemote)
            return data.projectTreeRemote.list(directory);
          if (response.code === 'project-tree-folder-missing') return {entries: []};
          throw Error(response.message ?? lz('无法读取项目目录', 'Cannot read project folder'));
        });
        const children = new Map(result.entries.map((entry) => [entry.name, entry]));
        for (const entry of entries) {
          const path = entry.relPath.replaceAll('\\', '/');
          if (entry.participation === 'missing' || !path.startsWith(prefix)) continue;
          const [name, ...rest] = path.slice(prefix.length).split('/');
          if (visibleName(name) && !children.has(name))
            children.set(name, {
              name,
              path: prefix + name,
              kind: rest.length ? 'directory' : 'file',
            });
        }
        return {
          rows: [...children.values()].sort(
            (a, b) =>
              a.kind.localeCompare(b.kind) ||
              a.name.localeCompare(b.name, undefined, {numeric: true}),
          ),
          truncated: result.truncated,
        };
      };
      const open = async (path) => {
        if (/\.(pdf|md|markdown)$/i.test(path)) return openProjectTreeDocument(cwd, path);
        if (entries.some((item) => item.relPath === path && item.participation !== 'missing'))
          return openSourceLocation({path, previewOnly: true});
        return openProjectTreeDocument(cwd, path);
      };
      config.browseFiles = async (directory) =>
        (await list(directory)).rows
          .filter((item) => item.kind === 'file' && item.previewable !== false)
          .map(({name, path}) => ({name, path}));
      config.openSibling = open;
      config.browseBreadcrumbRoot = true;
      config.treeSource = {
        key: `${effectiveSessionId}:${cwd}`,
        absoluteRoot: cwd,
        label: baseName(cwd) || lz('项目文件', 'Project files'),
        list,
        open,
      };
    }
    return config;
  };
  return {openSourceLocation, crossProbe, compareReport, readerOptions};
}
