import {useEffect, useMemo, useRef, useState} from 'react';
import {useVirtualizer} from '@tanstack/react-virtual';
import {errorMessage} from '../bridge.js';
import {highlightDesignCode} from '../design-input-code.jsx';
import {CHUNK, MAX_VIEW, lineIndex, overviewMarks} from './reader-model.mjs';

// Own the revision, visible rows and bounded chunk cache together. The reader
// handles commands and selection without having to know which page is resident.
export function useReportViewport({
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
}) {
  const [meta, setMeta] = useState(null),
    [chunks, setChunks] = useState({});
  const requests = useRef(new Set());
  const revision = useRef(null);
  const adopt = (next) => {
    if (!next || revision.current !== next.revision) {
      revision.current = next?.revision ?? null;
      setChunks({});
      requests.current.clear();
    }
    setMeta(next);
  };
  const folds = useMemo(
    () =>
      new Map(
        [...(meta?.folds ?? []), ...(meta?.paths ?? [])].map((item) => [item.line, item.end]),
      ),
    [meta],
  );
  const reviewLines = useMemo(
    () =>
      panel === 'review' && typeof review?.text === 'string'
        ? review.text
          ? review.text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
          : []
        : null,
    [panel, review],
  );
  const reviewHunks = useMemo(
    () => new Map((reviewLines ? review.hunks : []).map((hunk) => [hunk.currentLine, hunk])),
    [review, reviewLines],
  );
  const lineCount = reviewLines
    ? Math.max(reviewLines.length, ...reviewHunks.keys(), 0)
    : (meta?.total ?? 0);
  const filtered = !reviewLines && filter && Boolean(hits);
  const {count, lineAt, indexAt} = useMemo(
    () => lineIndex(lineCount, reviewLines ? {} : folded, filtered ? hits : null),
    [lineCount, folded, reviewLines, filtered, hits],
  );
  const section = Math.min(batch, Math.floor(Math.max(0, count - 1) / MAX_VIEW)),
    start = section * MAX_VIEW;
  const virtual = useVirtualizer({
    count: active ? Math.max(0, Math.min(MAX_VIEW, count - start)) : 0,
    getScrollElement: () => scroll.current,
    estimateSize: () => 20,
    overscan: 10,
    useAnimationFrameWithResizeObserver: true,
  });
  const items = virtual.getVirtualItems();
  const first = items[0]?.index,
    last = items.at(-1)?.index;
  const reviewSyntax = useMemo(
    () =>
      rtl && reviewLines && first != null
        ? highlightDesignCode(
            reviewLines.slice(start + first, start + last + 1).join('\n'),
            report.path,
          )
        : null,
    [reviewLines, first, last, start, rtl, report.path],
  );
  useEffect(() => {
    if (!active || !meta || first == null || reviewLines) return;
    const blocks = new Set();
    for (let i = first; i <= last; i++) {
      const line = lineAt(start + i);
      if (line) blocks.add(Math.floor((line - 1) / CHUNK));
      else if (filtered) blocks.add(`s${Math.floor((start + i) / CHUNK)}`);
    }
    const rev = meta.revision;
    for (const block of blocks) {
      const isHit = typeof block === 'string',
        key = isHit ? `${searchKey}:${block}` : block;
      if (chunks[key] || requests.current.has(key)) continue;
      requests.current.add(key);
      const request = isHit
        ? {mode: 'search', ...options, offset: Number(block.slice(1)) * CHUNK, limit: CHUNK}
        : {mode: 'lines', offset: block * CHUNK, limit: CHUNK};
      void read(request)
        .then((value) => {
          requests.current.delete(key);
          if (rev !== revision.current) return;
          const syntax =
            rtl && !isHit
              ? highlightDesignCode(value.rows.map((row) => row.text).join('\n'), report.path)
              : null;
          const rows = value.rows.map((row, i) => ({...row, syntax: syntax?.[i]}));
          setChunks((previous) => {
            const next = {...previous, [key]: rows};
            const keys = Object.keys(next);
            if (keys.length > 32)
              for (const old of keys
                .filter((item) => !blocks.has(Number(item)) && item !== String(key))
                .slice(0, keys.length - 32))
                delete next[old];
            return next;
          });
        })
        .catch((error) => {
          requests.current.delete(key);
          if (revision.current === rev) setNotice({error: true, text: errorMessage(error)});
        });
    }
  }, [active, meta?.revision, first, last, start, filtered, searchKey, folded, reviewLines]);
  useEffect(() => {
    virtual.measure();
  }, [wrapped, section, filtered, folded, reviewLines]);
  const ruler = useMemo(() => overviewMarks(meta, hits), [meta, hits]);
  function visibleRow(item) {
    const index = start + item.index;
    let line = lineAt(index),
      row;
    if (reviewLines)
      row =
        line <= reviewLines.length
          ? {text: reviewLines[line - 1], syntax: reviewSyntax?.[item.index - first]}
          : null;
    else if (line) row = chunks[Math.floor((line - 1) / CHUNK)]?.[(line - 1) % CHUNK];
    else if (filtered) {
      row = chunks[`${searchKey}:s${Math.floor(index / CHUNK)}`]?.[index % CHUNK];
      line = row?.line;
    }
    return {line, row};
  }
  return {
    meta,
    revision,
    adopt,
    folds,
    reviewLines,
    reviewHunks,
    lineCount,
    filtered,
    count,
    section,
    start,
    lineAt,
    indexAt,
    virtual,
    items,
    ruler,
    visibleRow,
  };
}
