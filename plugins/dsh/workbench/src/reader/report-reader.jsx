import {FileMenu, SelectionActions} from './controls.jsx';
import {handleReaderKey, readerCommand} from './commands.js';
import {useReaderSearch} from './use-reader-search.js';
import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {baseName, loadSettings, openPath, revealPath, errorMessage} from '../bridge.js';
import {lz} from '../i18n.js';
import {useReportViewport} from './use-report-viewport.js';
import {MAX_VIEW} from './reader-model.mjs';
import {IconCheck} from '../icons.jsx';
import {fmtDate} from '../format.mjs';
import {FileTree} from '../file-tree.jsx';
import fileText from '../../../shared/file-text.cjs';
import {useReaderNavigation} from './use-reader-navigation.js';
import {useReaderDocument} from './use-reader-document.js';
import {useReaderReview} from './use-reader-review.js';
import {readerSelection} from './selection.js';
import {ReaderLines} from './lines.jsx';
import {ReaderInspector} from './inspector.jsx';
import {ReaderSearchControls} from './search-controls.jsx';
import {ReaderBreadcrumbs} from './breadcrumbs.jsx';
import {ReaderStatus} from './status.jsx';

const PAGE = 180;
export const reportSeverity = (line) =>
  /\b(?:fatal|error)\b/i.test(line) ? 'error' : /\bwarn(?:ing)?\b/i.test(line) ? 'warning' : 'info';

export function previewWindow(
  report,
  {query = '', severity = 'all', offset = 0, anchor, limit = PAGE},
) {
  const rows = report.text
    ? report.text
        .replace(/\r\n?/g, '\n')
        .replace(/\n$/, '')
        .split('\n')
        .map((text, index) => ({line: index + 1, text, severity: reportSeverity(text)}))
    : [];
  const anchorLine = anchor ? rows.findLast((row) => row.text.includes(anchor))?.line : null;
  const matches = rows.filter(
    (row) =>
      (severity === 'all' || row.severity === severity) &&
      row.text.toLowerCase().includes(query.toLowerCase()),
  );
  const start = anchorLine ? Math.max(0, anchorLine - 9) : offset;
  return {
    rows: (anchorLine ? rows : matches).slice(start, start + limit),
    offset: start,
    total: matches.length,
    anchorLine,
    truncated: report.truncated,
  };
}

const {makeFileMatcher} = fileText;

export function fileLanguage(report) {
  if (report.kind === 'diff') return ['DIFF', lz('文件差异', 'Diff')];
  if (report.kind === 'manual' && report.format === 'manual') return ['DOC', lz('手册', 'Manual')];
  const ext = /\.log\.txt$/i.test(report.path)
    ? 'log'
    : report.path.split('.').at(-1)?.toLowerCase();
  return (
    {
      sv: ['SV', 'SystemVerilog'],
      svh: ['SV', 'SystemVerilog'],
      v: ['V', 'Verilog'],
      vh: ['V', 'Verilog'],
      rpt: ['RPT', lz('报告', 'Report')],
      log: ['LOG', lz('日志', 'Log')],
      sdc: ['SDC', 'SDC'],
      tcl: ['TCL', 'Tcl'],
      md: ['MD', 'Markdown'],
      markdown: ['MD', 'Markdown'],
      pdf: ['PDF', 'PDF'],
      json: ['{}', 'JSON'],
      jsonl: ['{}', 'JSONL'],
      def: ['DEF', 'DEF'],
      lef: ['LEF', 'LEF'],
    }[ext] ?? ['TXT', lz('文本', 'Text')]
  );
}

function fallback(report, options) {
  const rows = previewWindow(report, {limit: Number.MAX_SAFE_INTEGER}).rows;
  if (options.mode === 'document')
    return {
      total: rows.length,
      truncated: report.truncated,
      revision: 'preview',
      diagnostics: rows.filter((row) => row.severity !== 'info'),
    };
  if (options.mode === 'watch') return {revision: 'preview'};
  if (options.mode === 'lines')
    return {
      rows: rows.slice(options.offset, options.offset + options.limit),
      total: rows.length,
      revision: 'preview',
    };
  if (options.regex)
    throw Error(
      lz('正则查找需要本地文件索引。', 'Regular expression search needs a local file index.'),
    );
  const matcher = makeFileMatcher(options),
    marks = [];
  let occurrences = 0;
  const filtered = rows.filter((row) => {
    if (options.severity && options.severity !== 'all' && options.severity !== row.severity)
      return false;
    const count = matcher
      ? [...row.text.matchAll(matcher)].length
      : options.severity && options.severity !== 'all'
        ? 1
        : 0;
    if (!count) return false;
    marks.push({line: row.line, index: occurrences, count});
    occurrences += count;
    return true;
  });
  return {
    total: filtered.length,
    marks,
    occurrences,
    rows: filtered.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 160)),
    anchorLine: options.anchor
      ? rows.findLast((row) => row.text.includes(options.anchor))?.line
      : null,
  };
}

function useReaderHighlights({hits, query, flags, options, searchKey, meta, current, folds}) {
  const matcher = useMemo(() => {
    if (!hits || !query || flags.regex) return null;
    try {
      return makeFileMatcher(options);
    } catch {
      return null;
    }
  }, [searchKey, Boolean(hits)]);
  const regexPositions = useMemo(
    () =>
      flags.regex ? new Map(hits?.marks.map((item) => [item.line, item.positions]) ?? []) : null,
    [flags.regex, hits],
  );
  const symbols = meta?.symbols ?? [],
    symbol = symbols.findLast(
      (item) =>
        item.kind !== 'instance' &&
        item.line <= current &&
        (folds.get(item.line) ?? item.end ?? item.line) >= current,
    );
  return {matcher, regexPositions, symbols, symbol};
}

function useBreadcrumbAlignment({active, crumb, file, symbol, breadcrumbRoot}) {
  useLayoutEffect(() => {
    if (!active || !crumb.current) return;
    const element = crumb.current;
    const align = () => {
      const filename = element.querySelector('[aria-current=page]');
      if (filename)
        element.scrollLeft = Math.max(
          0,
          filename.offsetLeft + filename.offsetWidth - element.clientWidth,
        );
    };
    align();
    const resize = new ResizeObserver(align);
    resize.observe(element);
    return () => resize.disconnect();
  }, [file, active, symbol, breadcrumbRoot]);
}

function selectionPosition({range, items, lineAt, start, virtual, scroll, overlay, menu}) {
  const selection =
    range &&
    items.findLast(
      (item) => lineAt(start + item.index) >= range[0] && lineAt(start + item.index) <= range[1],
    );
  const viewportOffset = virtual.scrollOffset ?? 0;
  const height = scroll.current?.clientHeight ?? 0;
  const selectionTop = Math.max(
    4,
    Math.min(height - 34, (selection?.end ?? 20) - viewportOffset + 4),
  );
  const showSelection =
    selection &&
    selection.end >= viewportOffset &&
    selection.start < viewportOffset + height &&
    !overlay &&
    !menu;
  return {selectionTop, showSelection};
}

function readerSource(report, live, inSidebar) {
  const [language, label] = fileLanguage(report);
  const rtl = language === 'SV' || language === 'V';
  const file = report.absolutePath ?? report.path;
  const isLog = /\.(?:log|out|err)(?:\.txt)?$/i.test(report.path);
  const autoFollow = isLog && (live || inSidebar) && !!report.readWindow;
  const absolute = /^(?:[a-z]:[/\\]|[/\\])/i.test(file);
  const read = async (options) => {
    const value = await report.readWindow?.(options);
    return value && (options.mode === 'search' ? 'marks' in value : 'revision' in value)
      ? value
      : fallback(report, options);
  };
  return {label, rtl, file, isLog, autoFollow, absolute, read};
}

function useEditorName(menu) {
  const [editorName, setEditorName] = useState(null);
  useEffect(() => {
    if (menu !== 'file') return;
    let alive = true;
    void loadSettings()
      .then((result) => {
        if (alive && result?.settings?.externalEditor)
          setEditorName(result.settings.externalEditor);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [menu]);
  return editorName;
}

function rtlNavigation({folds, setFolded, setCurrent, pending, meta, jump, onProbe}) {
  const toggleFold = (line) => {
    const end = folds.get(line);
    if (!end) return;
    setFolded((old) => {
      const next = {...old};
      if (next[line]) delete next[line];
      else next[line] = end;
      return next;
    });
    setCurrent(line);
    pending.current = {line};
  };
  const locate = (name) => {
    const matches = (meta?.symbols ?? []).filter(
      (item) => item.kind === 'module' && item.name === name,
    );
    if (matches.length === 1) return jump(matches[0].line);
    if (onProbe) return onProbe(name);
    throw Error(lz('找不到唯一的 RTL 定义。', 'No unique RTL definition found.'));
  };
  return {toggleFold, locate};
}

function reviewNavigation(reviewHunks, current, reveal) {
  const nextChange = (direction = 1) => {
    const lines = [...reviewHunks.keys()];
    const line =
      direction > 0
        ? (lines.find((item) => item > current) ?? lines[0])
        : (lines.findLast((item) => item < current) ?? lines.at(-1));
    if (line) {
      reveal(line);
      return {line};
    }
  };
  return nextChange;
}

function ReaderPanelActions({
  symbols,
  meta,
  report,
  isLog,
  onCompare,
  setMenu,
  setPanel,
  closeMenu,
  act,
  reviewChanges,
  following,
  toggleFollow,
}) {
  return (
    <>
      {symbols.length ||
      meta?.paths?.length ||
      meta?.diagnostics?.length ||
      report.review ||
      isLog ||
      onCompare ? (
        <hr />
      ) : null}
      {symbols.length > 0 && (
        <button
          type="button"
          onClick={() => {
            setMenu(null);
            setPanel('outline');
          }}
        >
          {lz('RTL 大纲', 'RTL outline')}
        </button>
      )}
      {meta?.paths?.length > 0 && (
        <button
          type="button"
          onClick={() => {
            setMenu(null);
            setPanel('paths');
          }}
        >
          {lz('时序路径', 'Timing paths')}
        </button>
      )}
      {!!meta?.diagnostics?.length && (
        <button
          type="button"
          onClick={() => {
            closeMenu();
            setPanel('messages');
          }}
        >
          {lz('消息汇总', 'Message summary')}
        </button>
      )}
      {report.review && (
        <button
          type="button"
          onClick={() => {
            act(reviewChanges);
          }}
        >
          {lz('审阅 Agent 修改', 'Review Agent changes')}
        </button>
      )}
      {isLog && report.readWindow && (
        <button
          type="button"
          aria-pressed={following}
          onClick={() => {
            toggleFollow();
            closeMenu();
          }}
        >
          {lz('跟随日志', 'Follow log')}
          {following && <IconCheck size={13} />}
        </button>
      )}
      {onCompare && (
        <button
          type="button"
          onClick={() => {
            closeMenu();
            act(() => onCompare(report));
          }}
        >
          {lz('与上次运行比较', 'Compare with previous run')}
        </button>
      )}
    </>
  );
}

function DirectoryItems({directory, closeMenu, act, openSibling}) {
  return (
    <>
      {directory?.error ? (
        <p role="alert">{directory.error}</p>
      ) : !directory?.rows ? (
        <p role="status">{lz('读取目录…', 'Reading folder…')}</p>
      ) : directory.rows.length ? (
        directory.rows.map((item) => (
          <button
            key={item.path}
            type="button"
            onClick={() => {
              closeMenu();
              act(() => openSibling(item.path));
            }}
          >
            {item.name}
          </button>
        ))
      ) : (
        <p>{lz('此目录没有可预览的文件。', 'No previewable files in this folder.')}</p>
      )}
    </>
  );
}

export function ReportReader({
  report,
  actions,
  fieldLine,
  onOpenSidebar,
  onCite,
  active = true,
  inSidebar = false,
  toolsRef,
  onProbe,
  onCompare,
  live = false,
  referencedLines = [],
  browseFiles,
  openSibling,
  breadcrumbRoot,
  browseBreadcrumbRoot = false,
  treeSource,
  treeOpen = false,
  setTreeOpen,
}) {
  const saved = report.view;
  const [query, setQuery] = useState(saved?.query ?? ''),
    [severity, setSeverity] = useState(saved?.severity ?? 'all');
  const [flags, setFlags] = useState(saved?.flags ?? {}),
    [filter, setFilter] = useState(saved?.filter ?? false);
  const [hits, setHits] = useState(null),
    [match, setMatch] = useState(saved?.match ?? null);
  const [wrapped, setWrapped] = useState(saved?.wrapped ?? false),
    [range, setRange] = useState(saved?.range ?? null);
  const [current, setCurrent] = useState(saved?.line ?? fieldLine ?? 1),
    [folded, setFolded] = useState({});
  const [overlay, setOverlay] = useState(null),
    [menu, setMenu] = useState(null),
    [jumpText, setJumpText] = useState('');
  const [notice, setNotice] = useState(null),
    [panel, setPanel] = useState(null),
    [batch, setBatch] = useState(0);
  const [sortSlack, setSortSlack] = useState(1);
  const [watch, setWatch] = useState(false),
    [following, setFollowing] = useState(false);
  const [review, setReview] = useState(null),
    [reviewBusy, setReviewBusy] = useState(false);
  const [menuPoint, setMenuPoint] = useState(null),
    [directory, setDirectory] = useState(null);
  const scroll = useRef(null),
    find = useRef(null),
    lineInput = useRef(null),
    anchor = useRef(null),
    drag = useRef(null),
    crumb = useRef(null);
  const pending = useRef(null),
    lastPosition = useRef(1);
  const previousScroll = useRef(null),
    autoStarted = useRef(null),
    treeCommands = useRef(null);
  const showTree = Boolean(treeOpen && treeSource);
  const toggleTree = (next = !showTree) => {
    if (!treeSource || !setTreeOpen)
      throw Error(lz('此文件没有可浏览的目录', 'This file has no browsable folder'));
    setTreeOpen(next);
    return {open: next};
  };
  const {label, rtl, file, isLog, autoFollow, absolute, read} = readerSource(
    report,
    live,
    inSidebar,
  );
  const act = (task) => {
    setNotice(null);
    void Promise.resolve()
      .then(task)
      .catch((error) => setNotice({error: true, text: errorMessage(error)}));
  };
  const focus = () => scroll.current?.focus({preventScroll: true});
  const closeMenu = () => {
    setMenu(null);
    focus();
  };
  const open = (name) => {
    setMenu(null);
    setOverlay(name);
    if (name === 'jump') setJumpText('');
  };
  const closeOverlay = () => {
    setOverlay(null);
    focus();
  };
  const readDirectory = async (path, point) => {
    if (!browseFiles)
      throw Error(lz('该文件没有可浏览的目录', 'Folder browsing is unavailable for this file'));
    setMenuPoint(point);
    setDirectory({path, rows: null});
    setMenu('directory');
    try {
      const rows = await browseFiles(path);
      setDirectory((previous) => (previous?.path === path ? {path, rows} : previous));
      return {path, rows};
    } catch (error) {
      setDirectory((previous) =>
        previous?.path === path ? {path, error: errorMessage(error)} : previous,
      );
      throw error;
    }
  };
  const options = {query, severity, ...flags};
  const searchKey = JSON.stringify(options);
  const viewport = useReportViewport({
    active,
    scroll,
    panel,
    review,
    filter,
    hits,
    folded,
    wrapped,
    batch,
    rtl,
    report,
    read,
    options,
    searchKey,
    setNotice,
  });
  const {
    meta,
    folds,
    reviewLines,
    reviewHunks,
    lineCount,
    filtered,
    count,
    section,
    start,
    lineAt,
    virtual,
    items,
    ruler,
  } = viewport;
  const reveal = useReaderNavigation({
    viewport,
    setFollowing,
    pending,
    setCurrent,
    setFilter,
    folded,
    setFolded,
    setBatch,
    active,
    following,
    scroll,
    lastPosition,
  });
  useReaderDocument({
    viewport,
    setRange,
    saved,
    setCurrent,
    fieldLine,
    setReview,
    setPanel,
    setMenu,
    setWatch,
    setFollowing,
    setFolded,
    previousScroll,
    autoStarted,
    read,
    pending,
    report,
    setNotice,
    active,
    autoFollow,
    watch,
  });
  const editorName = useEditorName(menu);
  useEffect(() => {
    (overlay === 'find' ? find.current : overlay === 'jump' ? lineInput.current : null)?.focus({
      preventScroll: true,
    });
  }, [overlay]);
  const {applyFilter, nextMatch} = useReaderSearch({
    active,
    report,
    meta,
    options,
    searchKey,
    hits,
    match,
    current,
    filtered,
    following,
    overlay,
    read,
    reveal,
    virtual,
    setBatch,
    setHits,
    setMatch,
    setNotice,
    setQuery,
    setSeverity,
    setFlags,
    setFilter,
    setOverlay,
  });
  const {inspectReview, decide} = useReaderReview({
    viewport,
    setReviewBusy,
    report,
    current,
    pending,
    setCurrent,
    setReview,
    reviewBusy,
    review,
    read,
    active,
  });
  const {jump, choose, copy, cite} = readerSelection({
    meta,
    anchor,
    setRange,
    setMatch,
    reveal,
    setOverlay,
    range,
    current,
    setCurrent,
    file,
    read,
    setNotice,
    onCite,
    report,
  });
  const external = () => openPath(file, {editor: 'preferred', line: current});
  const latest = () => {
    setWatch(true);
    setFilter(false);
    setFolded({});
    setFollowing(true);
  };
  const toggleFollow = () => (following ? setFollowing(false) : latest());
  const {toggleFold, locate} = rtlNavigation({
    folds,
    setFolded,
    setCurrent,
    pending,
    meta,
    jump,
    onProbe,
  });
  const snapshot = () => ({
    query,
    severity,
    filter,
    flags,
    range,
    wrapped,
    line: current,
    match,
    overlay,
    panel,
    menu,
    following: watch ? following : undefined,
  });
  const nextChange = reviewNavigation(reviewHunks, current, reveal);
  const dismiss = () => {
    if (menu) closeMenu();
    else if (overlay) closeOverlay();
    else if (panel) setPanel(null);
    else setRange(null);
    return {dismissed: true};
  };
  const wrap = (enabled) => {
    const value = enabled ?? !wrapped;
    setWrapped(value);
    return {wrapped: value};
  };
  const reviewChanges = () => {
    setMenu(null);
    setPanel('review');
    setOverlay(null);
    setRange(null);
    return inspectReview();
  };
  useLayoutEffect(() => {
    if (!active) return;
    if (toolsRef) toolsRef.current = () => setMenu(menu === 'file' ? null : 'file');
    if (actions)
      actions.current = (args) =>
        readerCommand(args, {
          external,
          absolute,
          file,
          dismiss,
          applyFilter,
          jump,
          nextMatch,
          wrap,
          copy,
          cite,
          snapshot,
          tools: {
            toggleTree,
            treeCommands,
            setPanel,
            open,
            setMenu,
            readDirectory,
            directory,
            closeMenu,
            openSibling,
            latest,
            setFollowing,
            toggleFold,
            locate,
            onCompare,
            report,
            review: reviewChanges,
            reviewHunks,
            nextChange,
            decide,
          },
        });
    return () => {
      if (actions) actions.current = null;
      if (toolsRef) toolsRef.current = null;
    };
  });
  const keyboard = (e) =>
    handleReaderKey(e, {
      open,
      onCite,
      reviewLines,
      cite,
      wrap,
      reviewHunks,
      nextChange,
      scroll,
      range,
      choose,
      current,
      setMenuPoint,
      setMenu,
      overlay,
      find,
      nextMatch,
      menu,
      panel,
      dismiss,
      meta,
      lineCount,
      anchor,
      setMatch,
      setRange,
      reveal,
      act,
    });
  const {matcher, regexPositions, symbols, symbol} = useReaderHighlights({
    hits,
    query,
    flags,
    options,
    searchKey,
    meta,
    current,
    folds,
  });
  useBreadcrumbAlignment({active, crumb, file, symbol, breadcrumbRoot});
  const {selectionTop, showSelection} = selectionPosition({
    range,
    items,
    lineAt,
    start,
    virtual,
    scroll,
    overlay,
    menu,
  });
  const snapshotToSidebar = () => onOpenSidebar(snapshot());
  const displayPath = report.displayPath ?? report.path;
  const crumbParts = /^(?:[a-z]:[/\\]|[/\\])/i.test(displayPath)
    ? [baseName(displayPath)]
    : displayPath.replaceAll('\\', '/').split('/').filter(Boolean);
  const browse = async (path, event) => {
    const box = event.currentTarget.getBoundingClientRect();
    await readDirectory(path, {x: box.left, y: box.bottom + 3});
  };
  const editorLabel = editorName === 'system' ? lz('关联应用', 'associated app') : editorName;
  const fileItems = (
    <>
      <button
        type="button"
        onClick={() => {
          closeMenu();
          act(() => copy('path'));
        }}
      >
        {lz('复制路径', 'Copy path')}
      </button>
      {absolute && (
        <button
          type="button"
          onClick={() => {
            closeMenu();
            act(() => revealPath(file));
          }}
        >
          {lz('定位文件', 'Reveal file')}
        </button>
      )}
      {absolute && (
        <button
          type="button"
          onClick={() => {
            closeMenu();
            act(external);
          }}
        >
          {editorLabel
            ? lz(`在 ${editorLabel} 中打开`, `Open in ${editorLabel}`)
            : lz('在编辑器中打开', 'Open in editor')}
        </button>
      )}
      {onOpenSidebar && (
        <button type="button" onClick={snapshotToSidebar}>
          {lz('在右侧栏打开', 'Open in right sidebar')}
        </button>
      )}
      <hr />
      <button type="button" onClick={() => open('find')}>
        {lz('查找', 'Find')}
        <kbd>Ctrl+F</kbd>
      </button>
      <button type="button" onClick={() => open('jump')}>
        {lz('跳至行', 'Go to line')}
        <kbd>Ctrl+G</kbd>
      </button>
      <button
        type="button"
        aria-pressed={wrapped}
        onClick={() => {
          wrap();
          closeMenu();
        }}
      >
        {lz('自动折行', 'Word wrap')}
        <kbd>Alt+Z</kbd>
        {wrapped && <IconCheck size={13} />}
      </button>
      <ReaderPanelActions
        {...{
          symbols,
          meta,
          report,
          isLog,
          onCompare,
          setMenu,
          setPanel,
          closeMenu,
          act,
          reviewChanges,
          following,
          toggleFollow,
        }}
      />
    </>
  );
  const selectionProps = {onCite, act, cite, copy, meta, current, range, closeMenu};
  const modified = meta?.modifiedAt ? fmtDate(meta.modifiedAt) : null;
  return (
    <div
      className="eda-file-viewer eda-reader"
      data-eda-file-viewer
      data-eda-wrap={wrapped || undefined}
      data-log={isLog || undefined}
      data-tree-open={showTree || undefined}
      style={{'--reader-gutter-size': `${String(Math.max(lineCount, 1)).length}ch`}}
      onKeyDown={keyboard}
    >
      <ReaderBreadcrumbs
        {...{
          setMenu,
          inSidebar,
          absolute,
          file,
          treeSource,
          browseFiles,
          browse,
          symbol,
          setPanel,
          panel,
          breadcrumbRoot,
          browseBreadcrumbRoot,
          crumb,
          crumbParts,
          report,
          showTree,
          toggleTree,
          open,
          onOpenSidebar,
          snapshotToSidebar,
          menu,
        }}
      />
      {menu === 'file' && <FileMenu onDismiss={closeMenu}>{fileItems}</FileMenu>}
      {menu === 'selection' && (
        <FileMenu point={menuPoint} onDismiss={closeMenu}>
          <SelectionActions menu {...selectionProps} />
        </FileMenu>
      )}
      {menu === 'directory' && (
        <FileMenu point={menuPoint} onDismiss={closeMenu}>
          <DirectoryItems {...{directory, closeMenu, act, openSibling}} />
        </FileMenu>
      )}
      <ReaderSearchControls
        {...{
          overlay,
          panel,
          find,
          query,
          setQuery,
          severity,
          match,
          hits,
          flags,
          setFlags,
          act,
          nextMatch,
          filter,
          pending,
          current,
          setFilter,
          closeOverlay,
          jumpText,
          jump,
          focus,
          lineInput,
          setJumpText,
        }}
      />
      <ReaderInspector
        {...{
          panel,
          setSortSlack,
          sortSlack,
          setPanel,
          meta,
          act,
          jump,
          locate,
          symbols,
          reviewHunks,
          nextChange,
          reviewBusy,
          review,
        }}
      />
      <div className="eda-reader-split">
        <div className="eda-reader-editor">
          <div
            ref={scroll}
            className={`eda-report-scroll eda-reader-scroll${inSidebar ? ' eda-file-sidebar-scroll' : ''}`}
            role="region"
            aria-label={lz('文件内容', 'File contents')}
            tabIndex={0}
            onScroll={(event) => {
              const el = event.currentTarget;
              const previous = previousScroll.current;
              if (
                following &&
                previous?.height === el.scrollHeight &&
                el.scrollTop < previous.top - 5 &&
                el.scrollTop + el.clientHeight < el.scrollHeight - 2
              )
                setFollowing(false);
              previousScroll.current = {top: el.scrollTop, height: el.scrollHeight};
              const center = virtual.getVirtualItemForOffset(el.scrollTop + el.clientHeight / 2);
              if (center && el.clientHeight)
                lastPosition.current = lineAt(start + center.index) ?? lastPosition.current;
            }}
            onWheel={(event) => {
              const el = event.currentTarget;
              if (event.deltaY < 0 && following) setFollowing(false);
              const down =
                event.deltaY > 0 &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 2 &&
                count > (section + 1) * MAX_VIEW;
              const up = event.deltaY < 0 && el.scrollTop <= 0 && section > 0;
              if (down || up) {
                setBatch(section + (down ? 1 : -1));
                requestAnimationFrame(() => {
                  el.scrollTop = down ? 0 : el.scrollHeight;
                });
              }
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onContextMenu={(event) => {
              const line = Number(event.target.closest('[data-file-line]')?.dataset.fileLine);
              if (!line || reviewLines) return;
              event.preventDefault();
              if (!range || line < range[0] || line > range[1]) choose(line, false);
              setMenuPoint({x: event.clientX, y: event.clientY});
              setMenu('selection');
            }}
          >
            {!meta && !notice?.error && (
              <p role="status">{lz('正在建立行索引…', 'Indexing lines…')}</p>
            )}
            {meta && !count && (
              <p>{filtered ? lz('没有匹配行', 'No matching lines') : lz('空文件', 'Empty file')}</p>
            )}
            <div
              className="eda-report-lines"
              data-eda-report-text
              style={{height: virtual.getTotalSize()}}
            >
              <ReaderLines
                {...{
                  viewport,
                  range,
                  match,
                  current,
                  referencedLines,
                  review,
                  file,
                  wrapped,
                  rtl,
                  report,
                  reviewBusy,
                  act,
                  decide,
                  drag,
                  choose,
                  focus,
                  folded,
                  toggleFold,
                  locate,
                  matcher,
                  regexPositions,
                  isLog,
                }}
              />
            </div>
          </div>
          {!!ruler.length && !reviewLines && (
            <div className="eda-reader-ruler" aria-hidden="true">
              {ruler.map((item) => (
                <i
                  key={`${item.severity}:${item.line}`}
                  data-severity={item.severity}
                  style={{top: `${item.position}%`}}
                />
              ))}
            </div>
          )}
          {showSelection && !reviewLines && (
            <div className="eda-reader-selection" style={{top: selectionTop}}>
              <SelectionActions {...selectionProps} />
            </div>
          )}
        </div>
        {showTree && (
          <FileTree
            source={treeSource}
            key={treeSource.key}
            active={active}
            activeFile={displayPath.replaceAll('\\', '/')}
            commands={treeCommands}
          />
        )}
      </div>
      <ReaderStatus
        {...{
          severity,
          setSeverity,
          filter,
          setFilter,
          open,
          range,
          current,
          label,
          rtl,
          report,
          modified,
          meta,
          watch,
          toggleFollow,
          following,
          notice,
        }}
      />
    </div>
  );
}
