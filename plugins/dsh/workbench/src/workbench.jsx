import * as optionalBridge from './bridge.js';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {hasOpenOverlay} from './keyboard.js';
import {SurfacePicker} from './surface-picker.jsx';
import {CurrentProgress, useExecutionClock} from './execution-conversation.jsx';
import {ExecutionSwimlane} from './execution-swimlane.jsx';
import {executionEventTitle} from './execution-format.mjs';
import {getDeletedSessionIds} from './eda-session.js';
import {sameSessionId} from '../../shared/session-id.cjs';
import {EdaBrandName, EdaVersionLabel} from './brand.jsx';
import {absolutePath} from './runs.js';
import {resultSummary, runLabel, taskPrompt} from './design-model.mjs';
import {detailedPhysicalChecks, pipelineProgress, overviewProgress, finite, fmt, fmtDate, flowPresentation, gateChecks, issueList, metricUnit, physicalViolationCount, requirementSummary, runDisplayName, statusBadgeLabel, violationCountLabel} from './format.mjs';
import {KpiGrid, StatusBanner, TaskLauncher} from './mission.jsx';
import {OverviewMetrics} from './overview-metrics.jsx';
import {getEnabledPanels, subscribeAppearance} from './appearance.js';
import {EnvironmentCheckCard} from './environment-check.jsx';
import {SshArtifacts} from './ssh-artifacts.jsx';
import {ManualLibraryCard} from './manual-library.jsx';
import {SurfaceHeaderActions} from './surface-header-actions.jsx';
import {lz} from './i18n.js';
import {EngineeringPanel, PhysicalLocations, DecisionMemory} from './engineering.jsx';
import {useLayoutInspection} from './layout-inspection.jsx';
import {layoutCommand} from './commands/layout.js';
import {fileCommand} from './commands/files.js';
import {focusWorkbenchCard, sectionCommand} from './commands/sections.js';
import {ConstraintChecks, ConstraintView} from './constraint-view.jsx';
import {FileSidebar, FileSidebarContext, fileTabKey} from './file-sidebar.jsx';
import {registerWorkbenchController, settleView} from './presentation.js';
import {Optimization} from './optimization.jsx';
import {HeadingLabel, ProgressRing, WorkbenchTabPanel} from './surfaces.jsx';
import {WorkbenchSelect, openWorkbenchSelect, closeWorkbenchSelect, chooseWorkbenchOption, selectSnapshot} from './workbench-select.jsx';
import {openWorkbenchDetail, openWorkbenchDetailInSidebar, closeWorkbenchDetail, detailSnapshot, availableWorkbenchDetails} from './details.jsx';
import {workbenchTabs} from './workbench-navigation.mjs';
import {missionPayload} from './mission-request.mjs';
import {getViewOptions, setViewOptions} from './view-options.js';
import {IconAlert, IconFlow, IconFile, IconOverview, IconPackage, IconSettings, IconShield, IconSpec, IconTrend} from './icons.jsx';
import {runMatchesSession} from './data/loader.mjs';
import {Card} from './panels/card.jsx';
import {AcceptanceRail, FlowConsole, StageRail, ViolationCenter} from './panels/flow.jsx';
import {DeliveryPanel} from './panels/delivery.jsx';
import {ReportModal} from './panels/report.jsx';
import {SpecStudio} from './panels/specification.jsx';
import {workbenchDocuments} from './reader/documents.js';
import {workbenchNavigation} from './commands/navigation.js';
import {panelCommand} from './commands/panels.js';
import {openTimelineEvent} from './commands/timeline.js';

const {baseName, errorMessage, openPath} = optionalBridge;

const TAB_ICONS = {
  overview: IconOverview, flow: IconFlow, issues: IconAlert,
  ppa: IconTrend, spec: IconSpec, history: IconSettings,
};
const TABS = workbenchTabs.map(id => ({id, labelKey: `workbench.tab.${id}`, icon: TAB_ICONS[id]}));

/** Keep card headings inside the workspace scrollport for UI and API jumps. */
/** Top-level guard: a malformed host row must never blank the whole main page. */
class WorkbenchBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {error: null};
  }

  static getDerivedStateFromError(error) {
    return {error};
  }

  render() {
    if (this.state.error) {
      return (
        <div className="eda-workbench" data-eda-workbench data-eda-workbench-status="error">
          <div className="eda-workbench-error eda-alert" role="alert">
            {lz('EDA 工作台渲染失败：', 'Workbench render failed: ')}{String(this.state.error?.message || this.state.error)}
            <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" style={{marginLeft: 10}} onClick={() => this.setState({error: null})}>{lz('重试', 'Retry')}</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Inline safe bytes label for compact report rows. */
function fmtBytesInline(bytes) {
  if (!finite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${fmt(bytes / 1024, 1)} KB`;
  return `${fmt(bytes / 1048576, 1)} MB`;
}

/** Build a Spec→GDSII mission prompt from the saved spec file. */
function specMissionPrompt({cwd, spec, specPath}) {
  return [
    taskPrompt('spec', {
      cwd,
      spec,
      files: specPath ? [specPath] : [],
      details: [
        specPath && `${lz('结构化规格文件：', 'Specification file: ')}${JSON.stringify(specPath)}${lz('。先读取该文件，确认功能、接口、时钟、复位、源文件与验收条件。', '. Read the file first and confirm behavior, interfaces, clocks, reset, source files and acceptance criteria.')}`,
        spec?.top && `${lz('顶层模块：', 'Top module: ')}${spec.top}`,
        spec?.clock && `${lz('时钟：', 'Clock: ')}${spec.clock}`,
        finite(spec?.periodNs) && `${lz('目标周期：', 'Target period: ')}${spec.periodNs} ns`,
        finite(spec?.targets?.maxAreaUm2) && `${lz('面积上限：', 'Area limit: ')}${spec.targets.maxAreaUm2} ${metricUnit('um2')}`,
        finite(spec?.targets?.maxPowerMw) && `${lz('功耗上限：', 'Power limit: ')}${spec.targets.maxPowerMw} mW`,
        spec?.sources?.length && `${lz('已校验并展开的项目源文件：', 'Validated and expanded project sources: ')}${JSON.stringify(spec.sources)}`,
      ].filter(Boolean).join('\n'),
    }),
    lz('规格文件是任务输入。冻结任务要求后补充 RTL 和测试台，按所选平台执行验证与实现，明确报告验收范围。','Use the specification as task input. Once requirements are frozen, complete the RTL and testbench, verify and implement for the selected platform, and state the acceptance scope in the report.'),
  ].join('\n\n');
}

function PipelineProgressBadge({step, visible}) {
  const {label, elapsed, startedAt} = step;
  const duration = useExecutionClock(startedAt, elapsed, visible);
  return <span className="eda-pipeline-progress" data-eda-pipeline-progress title={duration ? `${label} (${duration})` : label}>
    <span className="eda-pipeline-progress-step">{label}</span>
    {duration && <span className="eda-pipeline-progress-time">{duration}</span>}
  </span>;
}

function ProgressHeading({title, progress, live}) {
  return <span className="eda-progress-heading">
    <span>{title}</span>
    <ProgressRing label={title} percent={progress.percent} size={20}
      caption={progress.tone === 'bad' ? `${statusBadgeLabel('fail')}: ${progress.caption}` : progress.caption}
      breathing={live && progress.active && progress.tone === 'active'}
      className={`eda-heading-progress is-${progress.tone}`}/>
  </span>;
}

function alignProgressBreathing(event) {
  if (event.animationName !== 'eda-progress-breathe') return;
  const workbench = event.currentTarget;
  const track = workbench.querySelector('.eda-wb-header .eda-current-track');
  const clock = track?.getAnimations({subtree:true}).find(animation => animation.animationName === event.animationName);
  const phase = clock?.currentTime;
  if (phase == null) return;
  // A ring gets a new CSS animation when Overview becomes visible again.
  // Match the header's phase, including while the side panels pause the pulse.
  for (const ring of workbench.querySelectorAll('.eda-stage-progress-breath')) {
    const animation = ring.getAnimations().find(item => item.animationName === event.animationName);
    if (animation && animation.currentTime !== phase) animation.currentTime = phase;
  }
}

/** Page body: EDA-specific layout over the official runtime data and native bridge. */
function WorkbenchPageBody({t, loadData, prepareTask, appendFileReference, navigation, executionFeed, scopeId, picoTutorial}) {
  const tx = useCallback((key, fallback = key) => {
    try {
      const value = typeof t === 'function' ? t(key) : '';
      return typeof value === 'string' && value !== '' && value !== key ? value : fallback;
    } catch {
      return fallback;
    }
  }, [t]);
  const [data, setData] = useState(() => {
    const cached=loadData.peek?.({sessionId:scopeId});
    return cached ? {status:'ready',...cached} : {status:'loading'};
  });
  const initialRuns = useRef(data.runs);
  const enabledPanels = useSyncExternalStore(subscribeAppearance, getEnabledPanels);
  const execution = useSyncExternalStore(executionFeed.subscribe, executionFeed.getSnapshot);
  const [tick, setTick] = useState(0);
  const [note, setNote] = useState(null);
  const [runOverride, setRunOverride] = useState(null);
  const [tab, setTab] = useState('overview');
  const pageScroll = useRef(null);
  const tabScroll = useRef({});
  useLayoutEffect(() => {
    pageScroll.current?.scrollTo({top: tabScroll.current[tab] ?? 0, behavior:'instant'});
  }, [tab]);
  const [scrolled, setScrolled] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  useLayoutEffect(() => { setScrolled((pageScroll.current?.scrollTop ?? 0) > 2); }, [tab]);
  // Alt+1..6 switches workbench pages from anywhere in the window; holding Alt
  // reveals the digit on each tab. Text fields keep their own Alt shortcuts.
  useEffect(() => {
    const editable = target => target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], dialog[open]');
    const onKey = event => {
      if (event.key === 'Alt') { setAltHeld(event.type === 'keydown'); return; }
      if (event.type !== 'keydown' || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = Number(event.code?.startsWith('Digit') ? event.code.slice(5) : event.key) - 1;
      if (event.defaultPrevented || event.isComposing || event.repeat || !Number.isInteger(index) || index < 0 || index >= TABS.length || editable(event.target)) return;
      if (hasOpenOverlay()) return;
      if (!document.querySelector('[data-eda-workbench]')?.getClientRects().length) return;
      event.preventDefault();
      setAltHeld(false);
      setTab(TABS[index].id);
    };
    const release = () => setAltHeld(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', release);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKey); window.removeEventListener('blur', release); };
  }, []);
  const [issueFocus,setIssueFocus] = useState(null);
  const [stopPending,setStopPending] = useState(false);
  const [comparisonBaseline,setComparisonBaseline]=useState('');
  const optimizationActions = useRef(null);
  const environmentActions = useRef(null);
  const sshArtifactActions = useRef(null);
  const manualActions = useRef(null);
  const specActions = useRef(null);
  const loadedSelection = useRef(null);
  useEffect(()=>{setStopPending(false);setIssueFocus(null);},[data.sessionId,data.selectedRunId]);
  const [launcher, setLauncher] = useState(null);
  const taskSections = useRef(null);
  const [fileSidebarOpen, setFileSidebarOpen] = useState(false);
  const [fileTabs,setFileTabs] = useState({files:[],active:null});
  const sidebarFile = fileTabs.files.find(file=>fileTabKey(file)===fileTabs.active) ?? null;
  const sidebarActions = useRef(null);
  const [fileFullscreen, setFileFullscreen] = useState(false);
  const showSidebarFile = useCallback(file => {
    const active=fileTabKey(file);
    setFileTabs(current=>{
      const existing=current.files.find(item=>fileTabKey(item)===active);
      const files=existing ? current.files.map(item=>item===existing&&(file.view||file.text!==existing.text) ? file : item)
        : [...current.files,file];
      return {active, files};
    });
    setFileSidebarOpen(true);
    return {opened:true,path:file.path};
  }, []);
  const selectFileTab=active=>setFileTabs(current=>({...current,active}));
  const closeFileTab=key=>setFileTabs(current=>{
    const index=current.files.findIndex(file=>fileTabKey(file)===key);
    const files=current.files.filter(file=>fileTabKey(file)!==key);
    return {files,active:current.active===key ? (files.length ? fileTabKey(files[Math.min(index,files.length-1)]) : null) : current.active};
  });
  const closeSidebarFile = () => {
    const restoreFocus = document.activeElement?.closest('[data-eda-file-sidebar]');
    setFileSidebarOpen(false);setFileFullscreen(false);
    if (restoreFocus) requestAnimationFrame(() => document.querySelector('.eda-wb-header [data-eda-sidebar-toggle]')?.focus());
  };
  const [report, setReport] = useState(null);
  const reportActions = useRef(null);
  const reportRequest=useRef(0);
  useEffect(()=>{reportRequest.current++;setReport(null);closeWorkbenchDetail();closeWorkbenchSelect();},[data.sessionId,data.selectedRunId,tab]);
  const refresh = useCallback(() => setTick(value => value + 1), []);
  useEffect(() => loadData.subscribe?.(refresh), [loadData, refresh]);
  useEffect(() => {
    const selectionKey = JSON.stringify([runOverride]);
    if (loadedSelection.current===selectionKey) {loadedSelection.current=null;return;}
    let alive = true;
    setData(current => (current.status === 'loading' ? current : {...current, status: 'refreshing'}));
    loadData({sessionId:scopeId,runId:runOverride || undefined})
      .then(value => {
        if (alive) setData({status: 'ready', ...value});
      })
      .catch(error => {
        if (!alive) return;
        if (error?.code==='WORKBENCH_SELECTION_CHANGED') {refresh();return;}
        setData(current => ({...current, status: 'error', error: errorMessage(error)}));
      });
    return () => {
      alive = false;
    };
  }, [loadData, scopeId, tick, runOverride, refresh]);
  useEffect(() => {
    if (data.status !== 'ready' && data.status !== 'error') return;
    const active = data.runs?.rows?.some(row => !row.stale && (row.live || ['running', 'starting'].includes(row.state)));
    // Schedule from the last finished read to avoid interrupting slow scans.
    const delay = active ? 1000 : data.runs?.rows?.length ? 3000 : 10000;
    let timer;
    const poll = () => {
      if (document.visibilityState === 'visible') refresh();
      else timer = setTimeout(poll, delay);
    };
    timer = setTimeout(poll, delay);
    return () => clearTimeout(timer);
  }, [refresh, data.status, data.runs]);

  const bootstrap = data.bootstrap || {};
  const workspace = data.workspace || bootstrap.workspace || '';
  const runs = data.runs || {status: 'loading'};
  const task = data.task || {status: 'unsupported'};
  const state = data.state || {status: 'empty'};
  const memory = data.memory || {status: 'empty', records: [], total: 0};
  const layout = data.layout || {status: 'empty', path: null};
  const designInputs = data.designInputs || {status: 'unsupported'};
  const spec = data.spec || {status: 'unsupported'};
  const logTail = data.logTail || {status: 'empty', path: null, text: ''};
  const deleted = getDeletedSessionIds();
  const sessions = Array.isArray(data.sessions) ? data.sessions.filter(row => !deleted.some(id => sameSessionId(row.id, id))) : [];
  const allRuns = runs.status === 'ok' ? (runs.rows || []) : [];
  const effectiveSessionId = data.sessionId || null;
  const sessionRuns = effectiveSessionId ? allRuns.filter(row => runMatchesSession(row, effectiveSessionId)) : [];
  const defaultRun = sessionRuns[0] || null;
  const run = (data.selectedRunId && sessionRuns.find(row => row.id === data.selectedRunId)) || defaultRun;
  useEffect(() => picoTutorial?.observeRun(effectiveSessionId, run), [effectiveSessionId, picoTutorial, run]);
  const layoutInspection = useLayoutInspection(run, workspace, !!run && (tab==='overview' || tab==='issues'));
  const openLayoutWindow = useRef(null);
  const showLayout = async (kind, value) => {
    const inline = tab === 'issues' && kind && layoutInspection.available;
    if (!inline) setTab('overview');
    const operation = kind ? layoutInspection.locate(kind, value, {explore:!inline}) : layoutInspection.open();
    await Promise.all([operation, settleView().then(()=>{
      if (inline) document.querySelector('#eda-page-issues:not([hidden]) [data-eda-path-layout]')?.scrollIntoView({block:'nearest',behavior:'instant'});
      else focusWorkbenchCard(document.querySelector('#eda-page-overview:not([hidden]) [data-eda-workbench-implementation]'));
    })]);
    await settleView();
    return layoutInspection.snapshot();
  };
  const locateFromIssue = layoutInspection.available ? (kind,value)=>{
    setNote(null);
    void showLayout(kind,value).catch(error=>setNote({kind:'error',text:errorMessage(error)}));
  } : null;
  const currentRunId = runs.sessions?.find(row => sameSessionId(row.id, effectiveSessionId))?.currentRunId;
  const conversationRun = sessionRuns.find(row => row.id === currentRunId) || defaultRun;
  const cachedRuns = data.runs === initialRuns.current;
  const handoffRun = sameSessionId(execution.sessionId, scopeId) ? execution.run : null;
  const headerRun = !runOverride && (cachedRuns || !data.runs) ? handoffRun ?? run : run;
  useEffect(() => {
    if (effectiveSessionId && data.status === 'ready' && runs.status === 'ok')
      executionFeed.syncWorkbench(effectiveSessionId, conversationRun, cachedRuns);
  }, [executionFeed, effectiveSessionId, data.status, runs.status, conversationRun, cachedRuns]);
  const progress = pipelineProgress(run);
  const completion = run ? overviewProgress(run) : null;
  const liveProgress = run?.live === true && !run.stale;
  const pipelineTitle = lz('设计流水线','Design pipeline');
  const acceptanceTitle = run?.verificationPolicy==='physical-signoff'
    ? lz('物理验收','Physical acceptance')
    : lz('独立验收','Independent acceptance');
  const sessionCwd = data.sessionCwd || '';
  const requirement = requirementSummary(task);
  // Not memoized: the labels inside are localized at call time, so a locale switch must
  // rebuild them on the next render instead of serving stale-language rows.
  const issues = issueList(run);
  const physicalViolations = physicalViolationCount(run);
  const hasBlockingIssues = issues.some(issue => issue.severity === 'error');
  const issueBadgeDescription = physicalViolations > 0 ? violationCountLabel(physicalViolations, {physical:true})
    : issues.length > 0 ? lz('有待处理的问题分组','Issue groups need attention') : undefined;
  const sessionChoices = useMemo(() => sessions.map(item => ({
    id: item.id,
    label: item.title || baseName(item.cwd) || tx('session.blank', 'Session'),
  })), [sessions, tx]);
  const runChoices = sessionRuns.map((item,index) => ({
    shortLabel: runDisplayName(item, lz('设计运行','Design run')) + lz(' · 运行 ',' · Run ') + (sessionRuns.length-index),
    meta: [item.startedAt || item.updatedAt ? fmtDate(item.startedAt ?? item.updatedAt) : null,
      item.attempts ? lz('尝试 '+item.attempts,'Attempt '+item.attempts) : null,runLabel(item)].filter(Boolean).join(' · '),
    id: item.id,
    label: [runDisplayName(item,lz(`设计运行 ${sessionRuns.length-index}`,`Design run ${sessionRuns.length-index}`)),
      item.startedAt || item.updatedAt ? fmtDate(item.startedAt ?? item.updatedAt) : null, runLabel(item)].filter(Boolean).join(lz('，', ', ')),
  }));
  const runDir = run?.evidenceDir && workspace ? absolutePath(workspace, run.evidenceDir) : '';
  const runtimeOk = data.health?.ok;
  const [citationVersion,setCitationVersion]=useState(0);
  const citationKey=effectiveSessionId?`chipgo.file-citations.${effectiveSessionId}`:null;
  const referenceRecords=useMemo(()=>{
    try{return citationKey?JSON.parse(sessionStorage.getItem(citationKey)??'[]'):[];}catch{return [];}
  },[citationKey,citationVersion]);

  const conversation = () => {
    void navigation.select('chat',effectiveSessionId).catch(error => {
      setNote({kind: 'error', text: errorMessage(error)});
    });
  };
  const citeFile = appendFileReference && effectiveSessionId ? async reference=>{
    await appendFileReference(effectiveSessionId,reference);
    try{sessionStorage.setItem(citationKey,JSON.stringify([...referenceRecords.slice(-199),{path:reference.path,range:[reference.first,reference.last]}]));}catch{}
    setCitationVersion(value=>value+1);
    reportRequest.current++;
    setReport(null);
    await navigation.select('chat',effectiveSessionId);
  } : undefined;
  const openReport = useCallback(async (relPath, title, reportRun, field, anchor) => {
    const request=++reportRequest.current;
    setReport({status: 'loading', title: title || baseName(relPath), path: relPath});
    try {
      if (typeof data.readReportFile !== 'function') throw Error(lz('文件读取服务未就绪', 'The file reader is not ready'));
      const loaded = await data.readReportFile(relPath,reportRun);
      if(request!==reportRequest.current)return;
      if(loaded.format==='pdf'){
        setReport(null);
        return showSidebarFile({...loaded,path:relPath,absolutePath:loaded.path,runId:reportRun?.id??data.selectedRunId});
      }
      setReport({status:'ok', title:title||baseName(relPath),path:loaded.path,displayPath:relPath,runId:reportRun?.id??data.selectedRunId,text:loaded.text??'',
        kind:/\.(?:svh?|vh?|sdc|tcl)$/i.test(relPath)?'code':'report',
        truncated:loaded.truncated===true,field,anchor,readWindow:loaded.readWindow});
      return {path:loaded.path,text:loaded.text,truncated:loaded.truncated};
    } catch (error) {
      if(request!==reportRequest.current)return;
      setReport({status: 'error', title: title || baseName(relPath), path: relPath, error: errorMessage(error)});
      return {error:errorMessage(error)};
    }
  }, [data.readReportFile,showSidebarFile]);
  const prepare = async payload => {
    if (typeof prepareTask !== 'function') throw Error(lz('任务服务未就绪', 'The task service is not ready'));
    return prepareTask(payload);
  };
  const launchMission = mode => setLauncher(mode);
  const focusMetric=(target,metric)=>{setIssueFocus(metric);setTab(target);};
  const handleStatusAction = action => {
    if (action === 'confirm') {
      void prepare({cwd: sessionCwd, sessionId: effectiveSessionId, prompt: '当前任务尚未确认。先读取当前项目、既有任务与历史记录，整理功能、接口、时钟、工艺及验收范围，调用 task_propose 请求我确认。在我确认前只做读取与环境检查，不启动任何 EDA 流程，也不把历史运行视为已经获得授权。'}).then(() => conversation()).catch(error => setNote({kind:'error',text:errorMessage(error)}));
    } else if (action === 'start') launchMission('spec');
    else if (action === 'issues') setTab('issues');
    else if (action === 'delivery') { setTab('overview'); void settleView().then(()=>focusWorkbenchCard(document.querySelector('[data-eda-acceptance]'))); }
    else if (action === 'ppa') setTab('ppa');
    else if (action === 'flow') setTab('flow');
  };
  const prepareSpecTask = async (payload, specPath, directory) => {
    const cwd = directory || sessionCwd;
    const prompt = specMissionPrompt({cwd, spec: payload, specPath});
    await prepare({cwd, sessionId: null, prompt});
  };
  const copyText = run ? resultSummary(run, requirement ? {version: requirement.version} : null) : '';
  const openRunDir = () => (runDir ? void openPath(runDir) : undefined);
  const openStageDirectory = async stage => {
    const directory = run?.stageDirectories?.[stage];
    if (!directory) throw Error(lz('当前运行尚无该阶段目录','This run has no folder for this stage'));
    await openPath(directory);
    return {stage, directory};
  };

  const cancelFlowStop = () => {setStopPending(false);return {cancelled:true,submitted:false};};
  const controlFlow = async action => {
    if(action==='delivery') {handleStatusAction('delivery');return {action,submitted:false};}
    if(action==='issues') {setTab('issues');return {action,submitted:false};}
    if(action==='ppa') {setTab('ppa');return {action,submitted:false};}
    if(action==='conversation') {conversation();return {action,submitted:false};}
    if(action==='none')return {action,submitted:false};
        if (action==='stop' && run?.source==='dsh-durable') {
          setStopPending(true);
          return {action,confirmationRequired:true,submitted:false};
        }
        const prompt = action === 'stop'
          ? lz(`核对 eda_status 当前运行 ID 必须为 ${run.id}，仅在匹配时调用 eda_cancel，随后确认真实终态；不删除运行记录。`, `Check eda_status: the current run ID must be ${run.id}. Only if it matches, call eda_cancel and verify the terminal state. Preserve run records and artifacts.`)
          : lz(`审查运行 ${run.id} 的失败、输入快照与任务契约，提出并执行受支持的恢复步骤；保持原验收条件，保留历史记录，不将重新执行声明为断点续跑。`, `Review run ${run.id}, its failure logs, frozen inputs and task contract. Propose and perform supported recovery, preserving acceptance conditions and history. Do not describe a rerun as checkpoint resume.`);
        await prepare({cwd: sessionCwd, sessionId: effectiveSessionId, prompt});
        return {action,prepared:true,submitted:false};

  };

  const reportInSidebar = view => {
    if(report?.status !== 'ok') throw Error('The file preview is not ready');
    const saved=view ?? reportActions.current?.({action:'report-view-state'});
    const result=showSidebarFile({...report,path:report.displayPath,absolutePath:report.path,view:saved});
    setReport(null);
    return {...result,path:report.path};
  };

  const {openSourceLocation,crossProbe,compareReport,readerOptions} = workbenchDocuments({data, setReport, showSidebarFile, effectiveSessionId, sessionRuns, workspace, run, sessionCwd, referenceRecords, openReport});

  const openExecutionReport = event => openReport(event.evidencePath, executionEventTitle(event));
  const openExecutionCall = async event => {
    try {
      await navigation.openToolCall(effectiveSessionId, event.callId);
    } catch (error) {
      setNote({kind:'error', text:errorMessage(error)});
    }
  };
  const openExecutionEvent = event => {
    if (event.evidencePath) return openExecutionReport(event);
    if (event.callId) return openExecutionCall(event);
  };

  useEffect(()=>registerWorkbenchController({
    scopeId,
    rightSidebar(action) {
      if(action==='state')return;
      if(action==='open'){setFileSidebarOpen(true);return;}
      if(action==='close'){closeSidebarFile();return;}
      if(!fileSidebarOpen)throw Error('Open the right sidebar first');
      if(action==='fullscreen')setFileFullscreen(true);
      if(action==='restore'){
        if(document.querySelector('[data-eda-file-sidebar-narrow]'))closeSidebarFile();
        else setFileFullscreen(false);
      }
    },
    snapshot:()=>({status:data.status,sessionId:effectiveSessionId,runId:run?.id||null,tab,baselineRunId:comparisonBaseline||null,detail:detailSnapshot(),select:selectSnapshot(),availableDetails:availableWorkbenchDetails(),report:report?{status:report.status,path:report.path,error:report.error}:null,
      fileTabs:{open:fileSidebarOpen,active:fileTabs.active,files:fileTabs.files.map(file=>({path:file.path,absolutePath:fileTabKey(file)}))},sessions:sessionChoices,runs:runChoices,metrics:run?.metrics||null,accepted:run?.verdictPassed===true,viewOptions:getViewOptions(),layout:layoutInspection.snapshot(),flow:{...flowPresentation(run),stopConfirmation:stopPending,
      log:{path:logTail.path,status:logTail.status}},
    }),
    navigate:workbenchNavigation({setTab,loadData,effectiveSessionId,loadedSelection,refresh,runOverride,setRunOverride,setData,setComparisonBaseline}),
    action:async args=>{
      if (args.action === 'issue-locate' || args.action?.startsWith('layout-'))
        return layoutCommand(args, {layoutInspection,showLayout,tab,issues,run,openLayoutWindow});
      if (args.action === 'source-open' || args.action === 'file-tab' || args.action?.startsWith('report-'))
        return fileCommand(args, {
          openReport, sidebarActions, reportActions, openSourceLocation, fileTabs, fileSidebarOpen,
          closeFileTab, selectFileTab, reportRequest, setReport,
        });
      const dispatchPanel = panelCommand(args, {tab,optimizationActions,manualActions,environmentActions,specActions});
      if (dispatchPanel) return dispatchPanel();
      switch(args.action){
        case 'execution-event-open':
          return openTimelineEvent(args,{tab,run,navigation,effectiveSessionId,openExecutionReport,openExecutionEvent});
        case 'flow-cancel-stop':return cancelFlowStop();
        case 'ssh-evidence-open':
          if(tab!=='flow' || !sshArtifactActions.current)throw Error(lz('请先打开 SSH 运行的流程页','Open the SSH run in the Flow page first'));
          return sshArtifactActions.current();
        case 'flow-next':if(tab!=='flow')throw Error('Flow action is only available in the flow page');return controlFlow(flowPresentation(run).action);
        case 'stage-open':
          if(tab!=='overview')throw Error(lz('请先打开工作台总览','Open the workbench overview first'));
          return openStageDirectory(args.stage);
        case 'set-view-options': {
          const options=args.options||{};
          for(const key of ['attemptBaseline','attemptCandidate'])if(options[key]!==undefined && options[key]!=='' && !run?.attemptRows?.some(row=>row.n===options[key]))throw Error('Attempt does not exist in the selected run');
          return {viewOptions:setViewOptions(options)};
        }
        case 'result-summary':return {text:copyText};
        case 'metric-focus':focusMetric(['area','power'].includes(args.metric)?'ppa':'issues',args.metric==='all'?null:args.metric);return {metric:args.metric};
        case 'mission-prepare':{
          const incoming=args.mission || {};
          if(['repair','ppa'].includes(args.mode) && incoming.cwd && incoming.cwd.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase()!==sessionCwd.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase())throw Error('Continuing tasks must use the current project');
          const payload=missionPayload(args.mode,{...incoming,cwd:incoming.cwd || sessionCwd,run,task:requirement?task:null,sessionId:effectiveSessionId});
          await prepare(payload);return {prepared:true,submitted:false,mode:args.mode};
        }
        case 'preview-in-sidebar':return detailSnapshot() ? openWorkbenchDetailInSidebar() : reportInSidebar();
        case 'detail-open': {
          const legacyInput = args.detail?.startsWith('input:overview:');
          const detailTab = legacyInput ? 'spec' : args.detail === 'runtime-tools' && tab === 'flow' ? 'history' : tab;
          if (detailTab !== tab) {
            setTab(detailTab);
            await settleView();
          }
          return openWorkbenchDetail(legacyInput ? 'input:spec:' + args.detail.slice('input:overview:'.length) : args.detail);
        }
        case 'detail-close':closeWorkbenchDetail();return {closed:true};
        case 'select-open':return openWorkbenchSelect(args.control);
        case 'select-close':closeWorkbenchSelect();return {closed:true};
        case 'select-option':return chooseWorkbenchOption(args.control,args.value);
        case 'refresh': {const next=await loadData({sessionId:effectiveSessionId,runId:run?.id});setData({status:'ready',...next});return {refreshed:true,sessionId:next.sessionId,runId:next.selectedRunId};}
        case 'task-prepare': await prepare(args.task||{});return {prepared:true,submitted:false};
        case 'task-open': if(!['spec','rtl','repair','ppa'].includes(args.mode))throw Error('Unknown task mode');setLauncher(args.mode);return {opened:true};
        case 'task-section': {
          if (!taskSections.current) throw Error('Open a new task with structured fields first');
          return taskSections.current(args.group, args.expanded);
        }
        case 'task-close': setLauncher(null);return {closed:true};
        case 'scroll-section':
        case 'focus-section': return sectionCommand(args, tab, setTab);
        default: throw Error('Unknown workbench action');
      }
    },
  }),[data,run,tab,comparisonBaseline,report,loadData,openReport,stopPending,runOverride,fileSidebarOpen,fileTabs,showSidebarFile,layoutInspection]);

  const pageIntro = (id, title) => (
    <header className="eda-page-head">
      <h1><HeadingLabel icon={TAB_ICONS[id]}>{tx(`workbench.tab.${id}`, title)}</HeadingLabel></h1>
    </header>
  );

  const overview = (
    <div className="eda-page">
      {pageIntro('overview', 'Design overview')}
      {!effectiveSessionId && <p className="eda-empty" data-eda-empty-conversation>{lz('从左侧选择对话，或新建对话开始设计。','Choose a conversation in the sidebar or create one to start designing.')}</p>}
      <StatusBanner run={run} task={task} issues={issues} onAction={handleStatusAction} />
      {[task, state, memory].filter(item => item.status === 'error').map((item, i) => <p key={i} className="eda-alert" role="alert">{lz('运行记录读取失败：', 'Could not read run data: ')}{item.error}</p>)}
      {run?.state === 'timed-out' && <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={async () => { try { await prepare({cwd: sessionCwd, sessionId: effectiveSessionId, prompt: `恢复当前对话的超时运行 ${run.id}。读取并审查当前失败日志，根据阶段耗时和日志进展选择更充足的执行时限（30–86400 秒），用 eda_configure 保存，再用 eda_begin(timeout, recovery_reason) 冻结同一设计并继续到独立验收。保留历史记录、功能、时钟与验收要求；无需重启应用，不修改设计规格来适应执行时限。`}); } catch (error) { setNote({kind: 'error', text: errorMessage(error)}); } }}>{lz('审查耗时并恢复', 'Review timeout and resume')}</button>}
      {run && <KpiGrid run={run} task={task} onMetric={focusMetric} marker />}
      {run && <div data-accepted={run.verdictPassed===true || undefined} className={`eda-grid eda-engineering-checks${gateChecks(run).some(gate=>gate.external)?' is-external':''}${detailedPhysicalChecks(run)?' is-physical':''}`}>
        <Card className="eda-progress-card" title={<ProgressHeading title={pipelineTitle} progress={completion.pipeline} live={liveProgress}/>} icon={IconFlow}
          extra={progress && <PipelineProgressBadge key={JSON.stringify([run.id, run.attempts, run.currentStage, progress.id])} step={progress} visible={tab === 'overview'} />}>
          <StageRail run={run} onOpenStage={stage => void openStageDirectory(stage).catch(error => setNote({kind:'error',text:errorMessage(error)}))}/>
        </Card>
        <Card data-eda-acceptance className="eda-progress-card" title={<ProgressHeading title={acceptanceTitle} progress={completion.acceptance} live={liveProgress}/>} icon={IconShield}
          extra={completion.acceptance.active && progress && <span className="eda-pipeline-progress" title={progress.label}><span className="eda-pipeline-progress-step">{progress.label}</span></span>}>
          <AcceptanceRail run={run}/>
        </Card>
      </div>}
      {run && enabledPanels.includes('metrics') && <OverviewMetrics run={run} task={task}/>}
      {run && <DeliveryPanel run={run} layout={layout} workspace={workspace} onRefresh={refresh} readArtifactFile={data.readArtifactFile}
        inspection={layoutInspection} openLayoutWindow={openLayoutWindow} visible onOpenReport={openReport}
        onLocations={()=>{setTab('issues');void settleView().then(()=>focusWorkbenchCard(document.querySelector('[data-eda-physical-locations]')));}} />}
    </div>
  );

  const issuesPage = (
    <div className="eda-page">
      {pageIntro('issues', 'Violations')}
      <ViolationCenter
        focus={issueFocus}
        run={run}
        issues={issues}
        onRepair={() => launchMission('repair')}
        onAcceptance={() => handleStatusAction('delivery')}
        onOpenReport={openReport}
        onOpenRunDir={openRunDir}
        onLocate={locateFromIssue}
      />
      {run && <EngineeringPanel run={run} onOpenReport={openReport} mode="diagnostics" />}
      <ConstraintChecks id="constraints:issues" checks={run?.engineering?.constraintChecks} onOpenReport={openReport}/>
      <PhysicalLocations run={run} onOpenReport={openReport} onLocate={locateFromIssue} inspection={layoutInspection} active={tab==='issues'}/>
      <div className="eda-stack">
        <Card title={lz('产物与报告', 'Artifacts and reports')} icon={IconFile}>
          {Array.isArray(run?.reportFiles) && run.reportFiles.length > 0 ? (
            <ul tabIndex={0} className="eda-file-list" data-eda-report-files>
              {run.reportFiles.map(reportFile => (
                <li key={reportFile.relPath} className="eda-file-row">
                  <span className="eda-file-icon"><IconPackage size={13} /></span>
                  <button type="button" className="eda-file-name" title={reportFile.relPath} onClick={() => void openReport(reportFile.relPath, reportFile.name)}>{reportFile.relPath}</button>
                  <span className="eda-file-meta">{fmtBytesInline(reportFile.bytes)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="eda-empty"><strong>{lz('没有可浏览的报告', 'No reports to browse')}</strong></div>
          )}
        </Card>
      </div>
    </div>
  );

  const flowPage = (
    <div className="eda-page">
      {pageIntro('flow', 'Flow console')}
      <FlowConsole run={run} logTail={logTail} onOpenRunDir={openRunDir}
        onOpenLog={logTail.path ? () => openReport(logTail.path) : null}
        onOpenLogLine={line=>openReport(logTail.path,undefined,undefined,undefined,line)}
        onControl={action=>void controlFlow(action).catch(error=>setNote({kind:'error',text:errorMessage(error)}))}>
        {stopPending && <div className="eda-card" role="alert">
          <p>{lz('停止所选运行？会保留会话、产物和历史记录。','Stop the selected run? Conversation history, artifacts and logs will be kept.')}</p>
          <div className="eda-row">
            <button autoFocus className="eda-btn" onClick={cancelFlowStop}>{lz('返回','Back')}</button>
            <button className="eda-btn eda-btn-primary eda-danger-action" onClick={async()=>{setStopPending(false);setNote({kind:'info',text:lz('正在请求停止，请等待真实终态…','Requesting stop; waiting for the actual terminal state…')});const result=await optionalBridge.stopWorkbenchRun({sessionId:effectiveSessionId,cwd:sessionCwd,runId:run.id});setNote({kind:result.ok?'info':'error',text:result.ok ? `${lz('运行状态：','Run state: ')}${result.run?.status || result.run?.state || 'unknown'}` : result.message || result.error?.message || lz('停止失败','Stop failed')});refresh();}}>{lz('确认停止此运行','Confirm stop for this run')}</button>
          </div>
        </div>}
        {run && <ExecutionSwimlane key={run.id} run={run} onEvent={openExecutionEvent}
          onOpenReport={openExecutionReport} onCall={openExecutionCall} />}
      </FlowConsole>
      {run?.sshEvidence && run.sessionId && <SshArtifacts key={run.id} runId={run.id} sessionId={run.sessionId} actions={sshArtifactActions}/>}
      {memory.records?.length > 0 && <DecisionMemory memory={memory} run={run} onOpenReport={openReport}/>}
    </div>
  );

  const specPage = (
    <div className="eda-page">
      {pageIntro('spec', 'Specification studio')}
      <SpecStudio
        cwd={sessionCwd}
        key={sessionCwd}
        sessionId={effectiveSessionId}
        spec={spec}
        task={task}
        designInputs={designInputs}
        onPrepareTask={prepareSpecTask}
        onRefresh={refresh}
        constraints={(inputs,current)=> <ConstraintView run={current?run:null} designInputs={inputs} readArtifactFile={current?data.readArtifactFile:null}/>}
        actions={specActions}
      />
    </div>
  );

  const configurationPage = (
    <div className="eda-page">
      {pageIntro('history', 'Configuration')}
      <div className="eda-grid eda-grid-2 eda-configuration-grid">
        <EnvironmentCheckCard key={effectiveSessionId || 'local'} sessionId={effectiveSessionId} active={tab==='history'}
          prepare={prompt=>prepare({cwd:sessionCwd || workspace,sessionId:null,prompt})} actions={environmentActions}/>
        <ManualLibraryCard active={tab==='history'} actions={manualActions} onOpen={showSidebarFile} onClose={closeSidebarFile}/>
      </div>
      {run && <EngineeringPanel run={run} onOpenReport={openReport} />}
      {enabledPanels.includes('run-details') && <Card title={lz('详细信息','Details')} icon={IconFile} data-eda-run-sources>
        <dl className="eda-defs">
          <div><dt>{lz('EDA 目录', 'EDA directory')}</dt><dd className="is-mono">{workspace || '—'}</dd></div>
          <div><dt>{lz('设计目录', 'Design directory')}</dt><dd className="is-mono">{sessionCwd || lz('未选择', 'not selected')}</dd></div>
          <div><dt>{lz('运行 ID', 'Run ID')}</dt><dd className="is-mono">{run?.id || '—'}</dd></div>
          <div><dt>{lz('会话 ID', 'Conversation ID')}</dt><dd className="is-mono">{effectiveSessionId || '—'}</dd></div>
          <div><dt>{lz('软件版本', 'App version')}</dt><dd>{bootstrap.version || '—'}</dd></div>
          <div><dt>{lz('数据更新时间', 'Data updated')}</dt><dd>{fmtDate(runs.readModel?.updatedAt)}</dd></div>
        </dl>
      </Card>}
    </div>
  );

  const ppaPage = (
    <div className="eda-page">
      {pageIntro('ppa', 'PPA / QoR optimization')}
      {!run ? <div className="eda-empty"><strong>{lz('先建立设计基线', 'Create a design baseline first')}</strong><button className="eda-btn eda-btn-primary" onClick={() => launchMission('rtl')}>{lz('建立基线', 'Create baseline')}</button></div> : <>
      <Optimization key={effectiveSessionId} run={run} runs={sessionRuns} task={task} spec={spec.spec} active={tab==='ppa'}
        scope={{sessionId:effectiveSessionId,cwd:sessionCwd}} baselineRunId={comparisonBaseline} actions={optimizationActions}
        onOpen={async (row,source) => {
          const reportRun = sessionRuns.find(item=>item.id===row.runId);
          if(!reportRun) throw Error(lz('运行不属于当前会话','Run does not belong to the current conversation'));
          return openReport(source.path,undefined,reportRun,source.field);
        }} onOpenDirectory={(row,relative) => {
          const reportRun = sessionRuns.find(item=>item.id===row.runId);
          if(!reportRun?.evidenceDir || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relative)) throw Error(lz('目录不属于当前会话','Directory does not belong to the current conversation'));
          return openPath(absolutePath(workspace,`${reportRun.evidenceDir}/${relative}`));
        }}/>
      </>}
    </div>
  );

  const pages = {overview, issues: issuesPage, flow: flowPage, ppa: ppaPage, spec: specPage, history: configurationPage};
  const badgeFor = id => {
    if (id === 'issues') return physicalViolations > 0 ? fmt(physicalViolations, 0) : issues.length > 0 ? '•' : null;
    if (id === 'flow' && run && ['running', 'starting'].includes(run.state)) return '•';
    return null;
  };

  return (
    <FileSidebarContext.Provider value={showSidebarFile}>
    <div className={`eda-workbench eda-workbench-${data.status}`} data-eda-workbench data-eda-workbench-status={data.status} data-eda-alt-held={altHeld ? '' : undefined} data-eda-session-id={effectiveSessionId || ''} data-eda-session-cwd={sessionCwd || ''} onAnimationStart={alignProgressBreathing}>
      <div className="eda-wb-shell">
        <header className="eda-wb-header">
          <SurfacePicker navigation={navigation} />
          <SurfaceHeaderActions sessionId={effectiveSessionId} t={t} connected={runtimeOk} variant="button"
            onNewTask={() => launchMission('spec')} sidebarOpen={fileSidebarOpen}
            onToggleSidebar={() => fileSidebarOpen ? closeSidebarFile() : setFileSidebarOpen(true)}/>
          {headerRun && <CurrentProgress key={headerRun.id} run={headerRun} />}
        </header>
        <div className="eda-wb-workspace" data-eda-workspace-island data-eda-scrolled={scrolled ? '' : undefined}>
        <div className="eda-wb-chrome" data-eda-workbench-scope>
        <nav className="eda-workbench-tabs" role="tablist" aria-label={lz('设计工作区', 'Design workspace')}>
          {TABS.map((item, index) => {
            const Icon = item.icon;
            const badge = badgeFor(item.id);
            const badgeDescription = item.id === 'issues' ? issueBadgeDescription : undefined;
            return (
              <button
                key={item.id}
                type="button"
                id={`eda-tab-${item.id}`}
                role="tab"
                className="eda-wb-tab"
                aria-controls={`eda-page-${item.id}`}
                aria-selected={tab === item.id}
                tabIndex={tab === item.id ? 0 : -1}
                data-eda-tab={item.id}
                data-eda-shortcut={index + 1}
                aria-keyshortcuts={`Alt+${index + 1}`}
                title={`${tx(item.labelKey, item.id)}${badgeDescription ? ` (${badgeDescription})` : ''} (Alt+${index + 1})`}
                aria-description={badgeDescription}
                onClick={() => setTab(item.id)}
                onKeyDown={event => {
                  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
                  setTab(TABS[next].id);
                  document.getElementById(`eda-tab-${TABS[next].id}`)?.focus();
                }}
              >
                <Icon size={14} />
                <span>{tx(item.labelKey, item.id)}</span>
                {badge !== null && <em className={`eda-wb-tab-count${item.id === 'issues' && (physicalViolations > 0 || hasBlockingIssues) ? ' is-alert' : ''}`} aria-hidden="true">{badge}</em>}
              </button>
            );
          })}
        </nav>
        <WorkbenchSelect id="page" className="eda-wb-page-select" value={tab} onChange={setTab}
          label={lz('切换工作台页面','Switch workbench page')}
          options={TABS.map((item,index)=>({id:item.id, label:tx(item.labelKey,item.id), meta:'Alt+'+(index+1)}))}/>
        <WorkbenchSelect id="run" className="eda-wb-run-select" label={tx('workbench.context.run', 'Run')}
          value={run?.id || ''} placeholder={tx('workbench.context.noRun', 'No run')}
          options={runChoices} onChange={setRunOverride} />
        </div>
        <div className="eda-wb-scroll" data-eda-workbench-scroll ref={pageScroll} role="region" tabIndex={0}
          aria-label={lz('工作台页面内容', 'Workbench page content')}
          onScroll={event => { const top = event.currentTarget.scrollTop; tabScroll.current[tab] = top; if ((top > 2) !== scrolled) setScrolled(top > 2); }}>
        {['invalid-explicit', 'ambiguous-detected'].includes(bootstrap.workspaceBinding?.reason) &&
          <p role="status" className="eda-hint" data-eda-workspace-binding>
            {tx('wbpanel.settings.binding.' + bootstrap.workspaceBinding.reason)}
          </p>}
        {bootstrap.workspaceBinding?.reason === 'shared-runtime-owner' &&
          <p role="status" className="eda-hint" data-eda-workspace-binding title={bootstrap.workspaceBinding.workspace}>
            {tx('wbpanel.workspace.runtimeOwner', 'The selected checkout links to another workspace’s EDA data. The app uses the original workspace so existing conversations can reopen.')}
          </p>}
        {note && <p role="status" className={note.kind === 'error' ? 'eda-alert' : 'eda-hint'} style={{marginTop: 12}}>{note.text}</p>}
        {data.error && <p className="eda-alert" role="alert" style={{marginTop: 12}}>{lz('工作台数据读取失败：', 'Failed to read workbench data: ')}{data.error}</p>}
        {data.status === 'loading' && <p className="eda-hint" style={{marginTop: 12}}>{lz('正在读取设计运行状态…', 'Loading design run state…')}</p>}
        <div className="eda-wb-pages">
          {TABS.map(item => (
            <WorkbenchTabPanel key={item.id} id={item.id} active={tab === item.id}>
              {pages[item.id]}
            </WorkbenchTabPanel>
          ))}
        </div>
        </div>
        <footer className="eda-workbench-status eda-workbench-status-version">
          <EdaBrandName />
          <EdaVersionLabel version={bootstrap.version} />
        </footer>
        </div>
      </div>
      {launcher && (
        <TaskLauncher
          sections={taskSections}
          initialMode={launcher}
          cwd={sessionCwd}
          sessionId={effectiveSessionId}
          run={run}
          task={requirement ? task : null}
          spec={spec.status==='ok'?spec.spec:undefined}
          onClose={() => setLauncher(null)}
          onPrepare={prepare}
        />
      )}
      {report && <ReportModal report={report} actions={reportActions} onClose={() => setReport(null)} onOpenSidebar={reportInSidebar} onCite={citeFile} onProbe={crossProbe}
        onCompare={report.runId?compareReport:undefined} readerOptions={readerOptions(report)}/>}
      {fileSidebarOpen && <FileSidebar files={fileTabs.files} file={sidebarFile} fullscreen={fileFullscreen} onToggleFullscreen={setFileFullscreen} onClose={closeSidebarFile}
        actions={sidebarActions} onCite={citeFile} onProbe={crossProbe} onCompare={sidebarFile?.runId?compareReport:undefined} onSelect={selectFileTab} onCloseTab={closeFileTab}
        readerOptions={document=>readerOptions(document,true)}/>}
    </div>
    </FileSidebarContext.Provider>
  );
}

/** Page entry: render the workbench behind a crash boundary. */
export function EdaWorkbenchPage(props) {
  const scope = useSyncExternalStore(props.navigation.subscribe, props.navigation.getSnapshot);
  return (
    <WorkbenchBoundary>
      <WorkbenchPageBody key={scope.sessionId || 'empty'} {...props} scopeId={scope.sessionId} />
    </WorkbenchBoundary>
  );
}
