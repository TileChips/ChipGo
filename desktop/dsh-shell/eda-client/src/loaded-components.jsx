import React from 'react';
import {lz} from './i18n.js';

function display(value) {
  const text = typeof value === 'string' ? value : value && lz(value.zh, value.en);
  return typeof text === 'string'
    ? text.replace(/\b(?:DeepSeek Harness|DSH)\b/gi, 'ChipGO')
    : '';
}

// rc.4 still exposes the Host inventory, but no longer ships its settings tab.
export function LoadedComponents({inventory}) {
  const [snapshot, setSnapshot] = React.useState(null);
  const [filter, setFilter] = React.useState('');
  React.useEffect(() => {
    let active = true;
    inventory
      .list()
      .then((result) => {
        if (active) setSnapshot(result.ok ? result.value : false);
      })
      .catch(() => {
        if (active) setSnapshot(false);
      });
    return () => {
      active = false;
    };
  }, [inventory]);
  const groups = snapshot
    ? [{id: 'host', rows: snapshot.entries}, ...(snapshot.agentPresets || [])]
    : [];
  return (
    <section className="eda-feedback-settings" data-eda-components="">
      <h2>{lz('已加载组件', 'Loaded components')}</h2>
      <button
        type="button"
        className="eda-setting-launch"
        data-cm-plugin-link=""
        onClick={() => window.dispatchEvent(new Event('chipgo-open-plugins'))}
      >
        {lz('管理插件', 'Manage plugins')}
      </button>
      <input
        type="search"
        className="eda-input"
        aria-label={lz('搜索组件', 'Search components')}
        placeholder={lz('搜索组件', 'Search components')}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {snapshot === null && <p role="status">{lz('加载中…', 'Loading…')}</p>}
      {snapshot === false && (
        <p role="alert">{lz('无法读取组件清单', 'Component inventory unavailable')}</p>
      )}
      {groups.map((group) => {
        const items = group.rows
          .map((row, index) => {
            const title = display(row.meta?.title) || row.moduleName;
            const description =
              row.moduleName === '@deepseek-ai/dsh-tool-schedule'
                ? lz(
                    '创建、查看、更新和删除定时提醒。',
                    'Create, list, update, and delete scheduled reminders.',
                  )
                : display(row.meta?.description);
            if (
              ![title, description, row.moduleName]
                .join(' ')
                .toLowerCase()
                .includes(filter.trim().toLowerCase())
            )
              return null;
            return (
              <li key={index}>
                <strong>{title}</strong> ·{' '}
                {row.enabled === false ? lz('已禁用', 'Disabled') : row.fiberPhase}
                {description && <p>{description}</p>}
              </li>
            );
          })
          .filter(Boolean);
        return (
          items.length > 0 && (
            <details open key={group.id}>
              <summary>
                {group.name || group.id} ({items.length})
              </summary>
              <ul>{items}</ul>
            </details>
          )
        );
      })}
    </section>
  );
}
