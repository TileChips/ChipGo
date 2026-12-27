import {lz} from '../i18n.js';
import {revealPath} from '../bridge.js';

// Mouse controls and hotkeys invoke the same explicit operations as the Host.
export function readerCommand(
  args,
  {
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
    tools,
  },
) {
  switch (args.action) {
    case 'report-external':
      return external();
    case 'report-reveal':
      if (!absolute) throw Error(lz('此文件没有本地路径', 'This file has no local path'));
      return revealPath(file);
    case 'report-dismiss':
      return dismiss();
    case 'report-filter':
      return applyFilter(args);
    case 'report-jump':
      return jump(args.line, args.endLine);
    case 'report-match':
      return nextMatch(args.direction === 'previous' ? -1 : 1);
    case 'report-wrap':
      return wrap(args.enabled);
    case 'report-copy':
      return copy(args.copyKind ?? 'reference');
    case 'report-cite':
      return cite();
    case 'report-view-state':
      return snapshot();
    case 'report-tools':
      return readerTool(args, tools);
    default:
      throw Error('Unknown file viewer action');
  }
}

function readerTool(
  args,
  {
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
    review,
    reviewHunks,
    nextChange,
    decide,
  },
) {
  if (args.tool === 'tree-toggle') return toggleTree(args.enabled);
  if (args.tool === 'tree-state' && !treeCommands.current) return {rows: [], closed: true};
  if (args.tool?.startsWith('tree-')) {
    if (!treeCommands.current) throw Error(lz('请先打开文件树', 'Open the file tree first'));
    return treeCommands.current(args);
  }
  if (['paths', 'messages', 'outline'].includes(args.tool)) setPanel(args.tool);
  else if (['find', 'jump'].includes(args.tool)) open(args.tool);
  else if (args.tool === 'file-menu') setMenu('file');
  else if (args.tool === 'browse') return readDirectory(args.path ?? '', null);
  else if (
    args.tool === 'open-sibling' &&
    directory?.rows?.some((item) => item.path === args.path)
  ) {
    closeMenu();
    return openSibling(args.path);
  } else if (args.tool === 'tail') latest();
  else if (args.tool === 'tail-pause') setFollowing(false);
  else if (args.tool === 'fold') toggleFold(args.line);
  else if (args.tool === 'cross-probe') return locate(args.symbol);
  else if (args.tool === 'compare' && onCompare) return onCompare(report);
  else if (args.tool === 'review' && report.review) return review();
  else if (args.tool === 'next-change' && reviewHunks.size) return nextChange();
  else if (['accept', 'reject'].includes(args.tool) && report.review)
    return decide(args.tool, args.hunkId);
  else throw Error('Unknown file viewer tool');
  return {tool: args.tool};
}

export function handleReaderKey(
  e,
  {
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
  },
) {
  if (e.isComposing) return;
  const mod = e.ctrlKey || e.metaKey,
    key = e.key.toLowerCase();
  let task;
  if (mod && key === 'f') task = () => open('find');
  else if (mod && key === 'g') task = () => open('jump');
  else if (mod && key === 'l' && onCite && !reviewLines) task = () => cite();
  else if (e.altKey && key === 'z') task = () => wrap();
  else if (e.altKey && reviewHunks.size && ['arrowdown', 'arrowup'].includes(key))
    task = () => nextChange(key === 'arrowdown' ? 1 : -1);
  else if (
    !reviewLines &&
    e.target === scroll.current &&
    (key === 'contextmenu' || (e.shiftKey && key === 'f10'))
  )
    task = () => {
      const box =
        scroll.current.querySelector('[data-report-current]')?.getBoundingClientRect() ??
        scroll.current.getBoundingClientRect();
      if (!range) choose(current, false);
      setMenuPoint({x: box.left + 20, y: box.bottom});
      setMenu('selection');
    };
  else if (key === 'f3' || (key === 'enter' && overlay === 'find' && e.target === find.current))
    task = () => nextMatch(e.shiftKey ? -1 : 1);
  else if (key === 'escape' && (menu || overlay || panel || range)) task = dismiss;
  else if (e.target === scroll.current && ['arrowdown', 'arrowup'].includes(key) && meta) {
    const line = Math.max(1, Math.min(lineCount, current + (key === 'arrowdown' ? 1 : -1)));
    task = () => {
      if (e.shiftKey) choose(line, true);
      else {
        setRange(null);
        anchor.current = null;
        setMatch(null);
      }
      reveal(line, true);
    };
  }
  if (task) {
    e.preventDefault();
    e.stopPropagation();
    act(task);
  }
}
