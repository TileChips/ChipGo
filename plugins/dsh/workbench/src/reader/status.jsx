import React from 'react';
import {lz} from '../i18n.js';
import {IconClose, IconAlert} from '../icons.jsx';

export function ReaderStatus({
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
}) {
  const problemButton = (level, Icon) => {
    const count = meta?.problems?.[level] ?? 0;
    const label =
      level === 'error'
        ? lz(`错误 ${count}`, `${count} errors`)
        : lz(`警告 ${count}`, `${count} warnings`);
    return (
      <button
        type="button"
        data-severity={level}
        aria-label={label}
        title={label}
        aria-pressed={filter && severity === level}
        onClick={() => {
          const next = severity === level ? 'all' : level;
          setSeverity(next);
          setFilter(next !== 'all');
        }}
      >
        <Icon size={12} />
        {count}
      </button>
    );
  };
  return (
    <>
      <footer className="eda-reader-status">
        <button type="button" aria-keyshortcuts="Control+G Meta+G" onClick={() => open('jump')}>
          {range && range[0] !== range[1]
            ? lz(
                `行 ${range[0]}–${range[1]}（${range[1] - range[0] + 1} 行）`,
                `Ln ${range[0]}–${range[1]} (${range[1] - range[0] + 1} lines)`,
              )
            : lz(`行 ${current}`, `Ln ${current}`)}
        </button>
        <span>{label}</span>
        {!rtl && report.kind !== 'diff' && (
          <div className="eda-reader-problems">
            {problemButton('error', IconClose)}
            {problemButton('warning', IconAlert)}
          </div>
        )}
        {modified && (
          <time dateTime={meta.modifiedAt}>{lz(`更新于 ${modified}`, `Updated ${modified}`)}</time>
        )}
        {meta?.truncated && (
          <span data-eda-report-truncated>{lz('已达到读取上限', 'Read limit reached')}</span>
        )}
        {meta?.longLines > 0 && (
          <span
            data-eda-report-truncated
            title={lz(
              `${meta.longLines} 行超过单行读取上限`,
              `${meta.longLines} lines exceeded the per-line read limit`,
            )}
          >
            {lz('长行截断', 'Long lines clipped')}
          </span>
        )}
        {watch && (
          <button type="button" onClick={toggleFollow}>
            {following ? lz('正在跟随', 'Following') : lz('跳到最新', 'Jump to latest')}
          </button>
        )}
        {notice && (
          <span
            role={notice.error ? 'alert' : 'status'}
            title={notice.text}
            className="eda-reader-notice"
            data-error={notice.error || undefined}
          >
            {notice.text}
          </span>
        )}
      </footer>
    </>
  );
}
