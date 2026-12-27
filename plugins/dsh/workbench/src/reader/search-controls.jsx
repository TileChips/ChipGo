import {FileButton} from './controls.jsx';
import React from 'react';
import {lz} from '../i18n.js';
import {IconChevronDown, IconClose, IconFilter} from '../icons.jsx';

export function ReaderSearchControls({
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
}) {
  return (
    <>
      {overlay === 'find' && (
        <div
          className={`eda-reader-float eda-reader-find${panel ? ' eda-reader-find-docked' : ''}`}
          role="search"
        >
          <input
            ref={find}
            value={query}
            maxLength={500}
            placeholder={lz('查找', 'Find')}
            aria-label={lz('文件内查找', 'Find in file')}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
          <span className="eda-reader-count" role="status">
            {query || severity !== 'all'
              ? `${match ? match.index + 1 : 0}/${hits?.occurrences ?? 0}`
              : ''}
          </span>
          <FileButton
            label={lz('区分大小写', 'Match case')}
            aria-pressed={!!flags.caseSensitive}
            onClick={() => setFlags({...flags, caseSensitive: !flags.caseSensitive})}
          >
            Aa
          </FileButton>
          <FileButton
            label={lz('全字匹配', 'Match whole word')}
            aria-pressed={!!flags.wholeWord}
            onClick={() => setFlags({...flags, wholeWord: !flags.wholeWord})}
          >
            ab
          </FileButton>
          <FileButton
            label={lz('正则表达式', 'Regular expression')}
            aria-pressed={!!flags.regex}
            onClick={() => setFlags({...flags, regex: !flags.regex})}
          >
            .*
          </FileButton>
          <FileButton
            label={lz('上一处 (Shift+Enter)', 'Previous match (Shift+Enter)')}
            icon={IconChevronDown}
            data-up=""
            onClick={() => act(() => nextMatch(-1))}
          />
          <FileButton
            label={lz('下一处 (Enter)', 'Next match (Enter)')}
            icon={IconChevronDown}
            onClick={() => act(() => nextMatch(1))}
          />
          <FileButton
            label={lz('仅显示匹配行', 'Show matching lines only')}
            icon={IconFilter}
            aria-pressed={filter}
            onClick={() => {
              pending.current = {line: match?.line ?? current};
              setFilter(!filter);
            }}
          />
          <FileButton
            label={lz('关闭查找', 'Close find')}
            icon={IconClose}
            onClick={closeOverlay}
          />
        </div>
      )}
      {overlay === 'jump' && (
        <form
          className="eda-reader-float eda-reader-jump"
          onSubmit={(event) => {
            event.preventDefault();
            const value = jumpText.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
            act(() => {
              jump(Number(value?.[1]), value?.[2] ? Number(value[2]) : undefined);
              focus();
            });
          }}
        >
          <input
            ref={lineInput}
            aria-label={lz('行号或范围', 'Line or range')}
            placeholder={lz('输入行号或范围', 'Enter a line or range')}
            value={jumpText}
            maxLength={24}
            onChange={(e) => setJumpText(e.target.value)}
          />
          <FileButton
            label={lz('关闭跳行', 'Close go to line')}
            icon={IconClose}
            onClick={closeOverlay}
          />
        </form>
      )}
    </>
  );
}
