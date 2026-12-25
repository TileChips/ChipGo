import {useEffect, useState, useSyncExternalStore} from 'react';
import {IconPanelLeftOutlineRegular} from '@deepseek-ai/dsh-client-ui-primitives';
import {errorMessage, workbenchHealth} from './bridge.js';
import {lz} from './i18n.js';
import {IconPlus} from './icons.jsx';
import {TrajectoryExportButton} from './trajectory-export.jsx';

export function SidebarToggle({open, onToggle, disabled, className = ''}) {
  const label = open ? lz('关闭右侧栏', 'Close right sidebar') : lz('打开右侧栏', 'Open right sidebar');
  return <button type="button" className={`eda-surface-control eda-surface-icon-control ${className}`}
    data-eda-sidebar-toggle aria-label={label} title={label} aria-expanded={open} disabled={disabled} onClick={onToggle}>
    <IconPanelLeftOutlineRegular size={15} className="eda-right-panel-icon"/>
  </button>;
}

export function ConversationSidebarToggle({sidebar, className}) {
  const {open} = useSyncExternalStore(sidebar.subscribe, sidebar.getSnapshot);
  return <SidebarToggle open={open} onToggle={sidebar.toggle} className={className}/>;
}

export function SurfaceHeaderActions({sessionId, t, connected, onNewTask, sidebarOpen, onToggleSidebar, sidebarDisabled, variant = 'header'}) {
  const [hostConnected, setHostConnected] = useState();
  const [note, setNote] = useState('');
  useEffect(() => {
    if (typeof connected === 'boolean') return;
    let active = true;
    let timer;
    const refresh = async () => {
      const health = await workbenchHealth().catch(() => ({ok:false}));
      if (!active) return;
      setHostConnected(health.ok === true);
      timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [connected]);
  const serviceReady = connected ?? hostConnected;
  const label = lz('后台服务未就绪', 'Background service not ready');
  const taskLabel = t('workbench.header.newTask');
  async function launchTask() {
    setNote('');
    try { await onNewTask(); }
    catch (error) { setNote(errorMessage(error)); }
  }
  return <div className="eda-surface-actions eda-wb-header-actions" data-eda-shared-header-actions>
    {serviceReady === false && <span className="eda-surface-control" data-eda-runtime="waiting" role="status" title={label} aria-label={label}>
      <i className="eda-dot is-warn" aria-hidden="true"/>
      <span className="eda-surface-action-label">{label}</span>
    </span>}
    <TrajectoryExportButton sessionId={sessionId} t={t} variant={variant}/>
    <button type="button" className="eda-surface-control" data-eda-workbench-action="new-task"
      aria-label={taskLabel} title={taskLabel} onClick={() => void launchTask()}>
      <IconPlus size={15}/><span className="eda-surface-action-label">{taskLabel}</span>
    </button>
    <SidebarToggle open={sidebarOpen} onToggle={onToggleSidebar} disabled={sidebarDisabled}/>
    {note && <span className="eda-surface-error" role="alert">{note}</span>}
  </div>;
}

export function ConversationHeaderActions({sessionId, t, sidebar, openTask}) {
  const {open} = useSyncExternalStore(sidebar.subscribe, sidebar.getSnapshot);
  return <SurfaceHeaderActions sessionId={sessionId} t={t} onNewTask={() => openTask(sessionId)}
    sidebarOpen={open} onToggleSidebar={sidebar.toggle}/>;
}
