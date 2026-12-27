import React from 'react';
import {lz} from '../i18n.js';
import {IconChevronDown, IconChevronRight} from '../icons.jsx';

const tokens =
  /("[^"\\]*(?:\\.[^"\\]*)*")|\b(ERROR|FATAL|WARN(?:ING)?|PASS|FAIL|Startpoint|Endpoint|slack|create_(?:generated_)?clock|set_[a-z_]+)\b|(?<![\w.])[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?(?![\w.])/gi;
export function ReportLine({text, query = ''}) {
  const needle = query.toLowerCase(),
    folded = text.toLowerCase();
  if (needle && folded.includes(needle)) {
    const parts = [];
    let start = 0;
    for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, start)) {
      parts.push(text.slice(start, at), <mark key={at}>{text.slice(at, at + query.length)}</mark>);
      start = at + query.length;
    }
    return (
      <>
        {parts}
        {text.slice(start)}
      </>
    );
  }
  const result = [];
  let cursor = 0;
  for (const token of text.matchAll(tokens)) {
    result.push(text.slice(cursor, token.index));
    result.push(
      <span
        key={token.index}
        className={token[1] ? 'eda-code-string' : token[2] ? 'eda-code-keyword' : 'eda-code-number'}
      >
        {token[0]}
      </span>,
    );
    cursor = token.index + token[0].length;
  }
  return (
    <>
      {result}
      {text.slice(cursor)}
    </>
  );
}

function highlighted(row, matcher, selected, positions, plain = false) {
  const {text, syntax} = row;
  if (matcher) matcher.lastIndex = 0;
  const hits = positions
    ? positions.filter(([, length]) => length)
    : matcher
      ? [...text.matchAll(matcher)]
          .filter((hit) => hit[0].length)
          .map((hit) => [hit.index, hit[0].length])
      : [];
  if (!syntax && !hits.length) return plain ? text : <ReportLine text={text} />;
  let from = 0;
  return (syntax ?? [{content: text}]).map(({content, color}, index) => {
    const to = from + content.length,
      pieces = [];
    let cursor = from;
    for (const [i, [offset, length]] of hits.entries()) {
      const a = Math.max(from, offset),
        b = Math.min(to, offset + length);
      if (a >= b) continue;
      pieces.push(
        text.slice(cursor, a),
        <mark key={a} data-current={i === selected || undefined}>
          {text.slice(a, b)}
        </mark>,
      );
      cursor = b;
    }
    from = to;
    return (
      <span
        key={index}
        style={{color, fontStyle: color?.includes('comment') ? 'italic' : undefined}}
      >
        {pieces}
        {text.slice(cursor, to)}
      </span>
    );
  });
}

export function ReaderLines({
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
}) {
  const {items, visibleRow, reviewLines, meta, reviewHunks, virtual, lineCount, folds, filtered} =
    viewport;
  return (
    <>
      {items.map((item) => {
        const {line, row} = visibleRow(item);
        if (!line) return null;
        const selected = range && line >= range[0] && line <= range[1],
          isCurrent = line === (match?.line ?? current);
        const cited = !reviewLines && referencedLines.some(([a, b]) => line >= a && line <= b);
        const changed =
          (reviewLines || review?.absolutePath === file) &&
          review?.hunks?.some(
            (hunk) =>
              line >= hunk.currentLine &&
              line < hunk.currentLine + hunk.afterCount &&
              hunk.decision !== 'reject',
          );
        const timing = !reviewLines && meta?.paths?.find((path) => path.line === line);
        const hunk = reviewHunks.get(line);
        return (
          <div
            key={item.key}
            ref={wrapped || meta?.paths?.length || reviewLines ? virtual.measureElement : undefined}
            data-index={item.index}
            style={{top: item.start}}
            className="eda-report-line"
            data-file-line={line}
            data-report-selected={selected || undefined}
            data-report-current={isCurrent || undefined}
            data-severity={rtl ? undefined : row?.severity}
            data-file-cited={cited || undefined}
            data-file-changed={changed || undefined}
            data-diff={
              reviewLines && changed
                ? 'added'
                : report.kind === 'diff' && row?.text
                  ? row.text.startsWith('+')
                    ? 'added'
                    : row.text.startsWith('-')
                      ? 'removed'
                      : row.text.startsWith('@@')
                        ? 'section'
                        : undefined
                  : undefined
            }
          >
            {timing && (
              <div
                className="eda-reader-lens"
                data-slack={timing.status}
                title={`${timing.start} → ${timing.endpoint}`}
              >
                <strong>
                  {timing.slack} ({timing.status})
                </strong>
                <span>
                  {timing.start} → {timing.endpoint}
                </span>
              </div>
            )}
            {hunk && (
              <div className="eda-reader-inline-change">
                <header>
                  <span>
                    {lz(`修改 ${hunk.id}`, `Change ${hunk.id}`)} (L{hunk.currentLine})
                  </span>
                  {hunk.decision ? (
                    <span role="status">
                      {hunk.decision === 'accept'
                        ? lz('已接受', 'Accepted')
                        : lz('已拒绝', 'Rejected')}
                    </span>
                  ) : (
                    <div>
                      <button
                        type="button"
                        disabled={reviewBusy}
                        onClick={() => act(() => decide('accept', hunk.id))}
                      >
                        {lz('接受', 'Accept')}
                      </button>
                      <button
                        type="button"
                        disabled={reviewBusy}
                        onClick={() => act(() => decide('reject', hunk.id))}
                      >
                        {lz('拒绝', 'Reject')}
                      </button>
                    </div>
                  )}
                </header>
                {hunk.removed && hunk.decision !== 'reject' && (
                  <code data-diff="removed">
                    {hunk.removed
                      .replace(/\r?\n$/, '')
                      .split(/\r?\n/)
                      .map((line) => `− ${line}`)
                      .join('\n')}
                  </code>
                )}
              </div>
            )}
            <div className="eda-reader-gutter">
              <button
                type="button"
                tabIndex={-1}
                className="eda-file-line-number"
                aria-label={lz(`选择第 ${line} 行`, `Select line ${line}`)}
                onPointerDown={(e) => {
                  if (e.button !== 0 || reviewLines) return;
                  e.preventDefault();
                  drag.current = e.pointerId;
                  choose(line, e.shiftKey);
                  focus();
                }}
                onPointerEnter={(e) => {
                  if (drag.current === e.pointerId && e.buttons & 1) choose(line, true);
                }}
                onClick={(e) => {
                  if (e.detail === 0 && !reviewLines) choose(line, e.shiftKey);
                }}
              >
                {line <= (reviewLines?.length ?? lineCount) ? line : ''}
              </button>
              {folds.has(line) && !filtered && !reviewLines && (
                <button
                  type="button"
                  className="eda-reader-fold"
                  aria-expanded={!folded[line]}
                  aria-label={lz(`折叠或展开第 ${line} 行`, `Toggle fold at line ${line}`)}
                  onClick={() => toggleFold(line)}
                >
                  {folded[line] ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                </button>
              )}
            </div>
            <code
              onClick={(event) => {
                if (!rtl || !(event.ctrlKey || event.metaKey) || !row?.text) return;
                const instance = row.text.match(
                  /^\s*([\w$]+)\s+(?:#\s*\([^;]*\)\s*)?([\w$]+)\s*\(/,
                );
                if (instance && !/^(?:module|if|else|for|while|function|task)$/.test(instance[1]))
                  act(() => locate(instance[1]));
              }}
            >
              {row &&
                highlighted(
                  row,
                  matcher,
                  isCurrent
                    ? match?.positions && !regexPositions?.get(line)
                      ? 0
                      : match?.within
                    : -1,
                  regexPositions?.get(line) ?? (match?.line === line ? match.positions : null),
                  isLog || !!reviewLines,
                )}
              {folded[line] && !reviewLines && ' …'}
            </code>
          </div>
        );
      })}
    </>
  );
}
