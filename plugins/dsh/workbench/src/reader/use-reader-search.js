import {useEffect, useRef} from 'react';
import {errorMessage} from '../bridge.js';
import fileText from '../../../shared/file-text.cjs';
import {CHUNK, MAX_VIEW, matchTarget} from './reader-model.mjs';

const {makeFileMatcher} = fileText;

// Debounced edits and explicit commands share the request sequence. A result
// from a previous document may never move the current selection.
export function useReaderSearch({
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
}) {
  const saved = report.view;
  const searchID = useRef(0),
    manual = useRef(null);
  useEffect(() => {
    manual.current = null;
    return () => {
      searchID.current++;
    };
  }, [report]);
  const search = async (opts, move = true, offset = 0) => {
    const id = ++searchID.current;
    if (!opts.query && opts.severity === 'all') {
      setHits(null);
      setMatch(null);
      return {total: 0, occurrences: 0};
    }
    try {
      makeFileMatcher(opts);
      const result = await read({mode: 'search', ...opts, offset, limit: CHUNK});
      if (id !== searchID.current) return null;
      setHits(result);
      if (move) {
        const row = result.marks.find((item) => item.line >= current) ?? result.marks[0];
        setMatch(row ? {line: row.line, index: row.index, within: 0} : null);
        if (row) reveal(row.line);
      }
      return result;
    } catch (error) {
      if (id === searchID.current) {
        setHits(null);
        setMatch(null);
        setNotice({error: true, text: errorMessage(error)});
      }
      return null;
    }
  };
  useEffect(() => {
    if (!active || !meta) return;
    if (manual.current === searchKey) {
      manual.current = null;
      return;
    }
    // An explicit Host search can start before React cleans up the prior debounce.
    // In that window the older timer must not invalidate the in-flight request.
    const scheduledAt = searchID.current;
    const timer = setTimeout(() => {
      if (scheduledAt === searchID.current)
        void search(options, !following && (!saved || overlay === 'find'));
    }, 200);
    return () => clearTimeout(timer);
  }, [active, searchKey, meta?.revision]);
  const nextMatch = async (direction) => {
    const target = await matchTarget(
      hits,
      match,
      direction,
      async (targetOccurrence) =>
        (await read({mode: 'search', ...options, targetOccurrence})).target,
    );
    if (!target) return null;
    setMatch(target);
    reveal(target.line);
    if (filtered && target.rowIndex >= hits.marks.length) {
      const nextSection = Math.floor(target.rowIndex / MAX_VIEW);
      setBatch(nextSection);
      requestAnimationFrame(() =>
        virtual.scrollToIndex(target.rowIndex - nextSection * MAX_VIEW, {align: 'center'}),
      );
    }
    return {line: target.line};
  };

  function applyFilter(args) {
    const {query, severity, ...flags} = options;
    const nextFlags = {...flags};
    for (const flag of ['caseSensitive', 'wholeWord', 'regex'])
      if (typeof args[flag] === 'boolean') nextFlags[flag] = args[flag];
    const opts = {query: args.query ?? query, severity: args.severity ?? severity, ...nextFlags};
    manual.current = JSON.stringify(opts);
    const operation = search(opts, true, args.offset ?? 0);
    setQuery(opts.query);
    setSeverity(opts.severity);
    setFlags(nextFlags);
    if (typeof args.filter === 'boolean') setFilter(args.filter);
    setOverlay('find');
    return operation.then((result) =>
      result ? {total: result.total, occurrences: result.occurrences, offset: result.offset} : null,
    );
  }
  return {applyFilter, nextMatch};
}
