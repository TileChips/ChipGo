import {FileButton} from './controls.jsx';
import React from 'react';
import {lz} from '../i18n.js';
import {IconChevronDown, IconClose} from '../icons.jsx';

export function ReaderInspector({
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
}) {
  return (
    <>
      {panel && panel !== 'review' && (
        <div className="eda-reader-inspector">
          <div className="eda-reader-inspector-head">
            <strong>
              {panel === 'paths'
                ? lz('时序路径', 'Timing paths')
                : panel === 'outline'
                  ? lz('RTL 大纲', 'RTL outline')
                  : lz('消息汇总', 'Message summary')}
            </strong>
            {panel === 'paths' && (
              <button
                type="button"
                className="eda-reader-sort"
                onClick={() => setSortSlack(-sortSlack)}
              >
                {sortSlack > 0
                  ? lz('Slack 升序', 'Slack ascending')
                  : lz('Slack 降序', 'Slack descending')}
              </button>
            )}
            <FileButton
              label={lz('关闭列表', 'Close list')}
              icon={IconClose}
              onClick={() => setPanel(null)}
            />
          </div>
          <div className="eda-reader-inspector-scroll">
            {panel === 'paths' && (
              <div className="eda-reader-paths">
                {[...(meta?.paths ?? [])]
                  .sort((a, b) => (a.slack - b.slack) * sortSlack)
                  .map((path) => (
                    <div key={path.line} className="eda-reader-path">
                      <button
                        type="button"
                        onClick={() => act(() => jump(path.line))}
                        title={lz(`跳至第 ${path.line} 行`, `Go to line ${path.line}`)}
                        data-slack={path.status}
                      >
                        {path.slack} ({path.status})
                      </button>
                      <button
                        type="button"
                        title={`Startpoint: ${path.start}`}
                        onClick={() => act(() => locate(path.start.split('/')[0]))}
                      >
                        {path.start}
                      </button>
                      <span aria-hidden="true">→</span>
                      <button
                        type="button"
                        title={`Endpoint: ${path.endpoint}`}
                        onClick={() => act(() => locate(path.endpoint.split('/')[0]))}
                      >
                        {path.endpoint}
                      </button>
                    </div>
                  ))}
              </div>
            )}
            {panel === 'outline' && !symbols.length && (
              <p role="status">
                {lz('此文件没有可提取的 RTL 章节。', 'No RTL sections found in this file.')}
              </p>
            )}
            {panel === 'messages' && !meta?.groups?.length && !meta?.diagnostics?.length && (
              <p role="status">
                {lz('没有可显示的诊断消息。', 'No diagnostic messages to display.')}
              </p>
            )}
            {panel === 'outline' &&
              symbols.map((item) => (
                <button
                  type="button"
                  key={`${item.line}:${item.kind}`}
                  onClick={() => act(() => jump(item.line))}
                >
                  {item.name} <small>L{item.line}</small>
                </button>
              ))}
            {panel === 'messages' &&
              meta?.groups?.map((item) => (
                <button
                  type="button"
                  key={item.line}
                  data-severity={item.severity}
                  onClick={() => act(() => jump(item.line))}
                >
                  {item.severity === 'error' ? lz('错误', 'Error') : lz('警告', 'Warning')} [
                  {item.id}] ×{item.count}
                </button>
              ))}
            {panel === 'messages' &&
              !meta?.groups?.length &&
              meta?.diagnostics?.map((item) => (
                <button
                  type="button"
                  key={item.line}
                  data-severity={item.severity}
                  onClick={() => act(() => jump(item.line))}
                >
                  {item.severity === 'error' ? lz('错误', 'Error') : lz('警告', 'Warning')} (L
                  {item.line})
                </button>
              ))}
          </div>
        </div>
      )}
      {panel === 'review' && (
        <section
          className="eda-reader-review"
          aria-label={lz('审阅工作副本修改', 'Review working-copy changes')}
        >
          <div className="eda-reader-inspector-head">
            <strong>{lz('工作副本修改', 'Working-copy changes')}</strong>
            <FileButton
              label={lz('下一处修改 (Alt+↓)', 'Next change (Alt+↓)')}
              icon={IconChevronDown}
              disabled={!reviewHunks.size}
              onClick={() => nextChange()}
            />
            <FileButton
              label={lz('返回文件', 'Back to file')}
              icon={IconClose}
              onClick={() => setPanel(null)}
            />
          </div>
          {reviewBusy && !review && <p role="status">{lz('读取修改…', 'Reading changes…')}</p>}
          {review?.status === 'unavailable' && (
            <p>
              {review.code === 'file-changed'
                ? lz('文件已变化，请重新打开修改记录。', 'The file has changed. Reopen its review.')
                : lz('没有可审阅的修改记录。', 'No reviewable changes were recorded.')}
            </p>
          )}
        </section>
      )}
    </>
  );
}
