import React, {useState, useSyncExternalStore} from 'react';
import {EdaWorkbenchTitleIcon} from './brand.jsx';
import {IconActivity, IconChat} from './icons.jsx';
import {lz} from './i18n.js';
import {focusSurface} from './keyboard.js';

export function surfaceViewOptions(sessionId) {
  return [
    {id: 'chat', label: lz('对话', 'Chat'), Icon: IconChat},
    {id: 'trajectory', label: lz('轨迹', 'Trajectory'), Icon: IconActivity, disabled: !sessionId},
    {id: 'workbench', label: lz('工作台', 'Workbench'), Icon: EdaWorkbenchTitleIcon},
  ];
}

export function SurfacePicker({navigation}) {
  const {view, sessionId, title} = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot);
  const [error, setError] = useState('');
  const [focusedView, setFocusedView] = useState(null);
  if (!sessionId && view !== 'workbench') return null;
  const options = surfaceViewOptions(sessionId);
  const tabStop = options.some(option => option.id === focusedView && !option.disabled) ? focusedView : view;

  function moveFocus(event) {
    if (event.altKey || event.ctrlKey || event.metaKey ||
      !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]:enabled')];
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
      (index + offset + tabs.length) % tabs.length;
    tabs[next].focus();
  }

  function activate(next, event) {
    if (next === view) return;
    const button = event.currentTarget;
    const fromKeyboard = event.detail === 0;
    setError('');
    void navigation.select(next).then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (navigation.getSnapshot().view === next &&
          (fromKeyboard || document.activeElement === document.body || document.activeElement === button)) focusSurface();
      }));
    }, () => setError(lz('暂时无法切换视图，请重试。', 'Could not switch views. Try again.')));
  }

  return <div className="eda-surface-identity">
    <div className="eda-surface-tabs" role="tablist" aria-label={lz('切换视图', 'Switch view')}
      onKeyDown={moveFocus} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedView(null);
      }}>
      {options.map(({id, label, Icon, disabled}) =>
        <button key={id} type="button" role="tab" data-eda-surface-tab={id} aria-selected={view === id}
          disabled={disabled} tabIndex={tabStop === id ? 0 : -1}
          onFocus={() => setFocusedView(id)} onClick={event => activate(id, event)}>
          <span aria-hidden="true"><Icon size={16} /></span>{label}
        </button>
      )}
    </div>
    {title && <span className="eda-surface-title" title={title}>{title}</span>}
    {error && <span className="eda-surface-error" role="alert">{error}</span>}
  </div>;
}
