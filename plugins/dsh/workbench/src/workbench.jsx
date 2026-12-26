// EDA workbench page for the official DSH rendering kernel.
//
// This is the EDA-specific surface the product opens into: design task, flow
// control, violations, PPA/QoR, spec studio, artifacts and native actions in one
// page. It deliberately does not copy the upstream chat-first shell; it borrows the
// official runtime, components and slots while the page composition, visual
// language and information architecture are ours.
//
// Evidence rules: every number shown here comes from a host projection or a real
// report file. Missing evidence renders as unknown; the independent verifier remains
// the only acceptance authority.
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {useSyncExternalStore} from 'react';
import {createTwoFilesPatch} from 'diff';
import {hasOpenOverlay} from './keyboard.js';
import fileTreeRules from '../../../../desktop/src/file-tree-rules.cjs';
import {SurfacePicker} from './surface-picker.jsx';
import {CurrentProgress, useExecutionClock} from './execution-conversation.jsx';
import {ExecutionSwimlane} from './execution-swimlane.jsx';
import {executionEventTitle} from './execution-format.mjs';
import {getDeletedSessionIds, getSessionProject, subscribeActiveSession} from './eda-session.js';
import {visibleSessionCatalog, workbenchSessionChoices} from './session-choices.mjs';
import {createWorkbenchCache} from './workbench-cache.mjs';
import {PHYSICAL_CHECK_RECEIPT, PHYSICAL_CHECK_LOGS} from '../../agent/src/verification-log.mjs';
import {sameSessionId} from './session-id.mjs';
import {EdaBrandName, EdaVersionLabel} from './brand.jsx';
import {
  baseName,
  errorMessage,
  hasDesktopBridge,
  joinPath,
  loadBootstrap,
  openPath,
} from './bridge.js';
import * as optionalBridge from './bridge.js';
import {collectTreePages,readProjectTreeFile} from './project-file-source.mjs';
import {absolutePath, readRunSummary, readWholeJson, unwrap} from './runs.js';
import {resultSummary, runLabel, taskPrompt} from './design-model.mjs';
import {detailedPhysicalChecks, pipelineProgress, overviewProgress, finite, fmt, fmtDate, flowPresentation, gateChecks, issueList, isJsonEvidence, metricUnit, physicalViolationCount, requirementSummary, runDisplayName, statusBadgeLabel, violationCountLabel} from './format.mjs';
import {KpiGrid, ModeCards, StatusBanner, TaskLauncher} from './mission.jsx';
import {OverviewMetrics} from './overview-metrics.jsx';
import {getEnabledPanels, subscribeAppearance} from './appearance.js';
import {EnvironmentCheckCard} from './environment-check.jsx';
import {SshEvidence} from './ssh-evidence.jsx';
import {ManualLibraryCard} from './manual-library.jsx';
import {SurfaceHeaderActions} from './surface-header-actions.jsx';
import {lz} from './i18n.js';
import {EngineeringPanel, PhysicalLocations, DecisionMemory} from './engineering.jsx';
import {useLayoutInspection} from './layout-inspection.jsx';
import {markerIssueLocation,timingIssueEvidence} from './physical-locations.mjs';
import {ConstraintChecks, ConstraintView} from './constraint-view.jsx';
import {FileSidebar, FileSidebarContext, fileTabKey} from './file-sidebar.jsx';
import {registerWorkbenchController,settleView} from './presentation.js';
import {Optimization} from './optimization.jsx';
import {HeadingLabel, ProgressRing, WorkbenchTabPanel} from './surfaces.jsx';
import {WorkbenchSelect, openWorkbenchSelect, closeWorkbenchSelect, chooseWorkbenchOption, selectSnapshot} from './workbench-select.jsx';
import {openWorkbenchDetail, openWorkbenchDetailInSidebar, closeWorkbenchDetail, detailSnapshot, availableWorkbenchDetails} from './details.jsx';
import {canonicalWorkbenchTab, workbenchTabs} from './workbench-navigation.mjs';
import {missionPayload} from './mission-request.mjs';
import {getViewOptions,setViewOptions} from './view-options.js';
import {
  Card,
  AcceptanceRail,
  DeliveryPanel,
  FlowConsole,
  ReportModal,
  SpecStudio,
  StageRail,
  ViolationCenter,
} from './panels.jsx';
import {
  IconAlert,
  IconFlow,
  IconFile,
  IconOverview,
  IconPackage,
  IconPlus,
  IconSettings,
  IconShield,
  IconSpec,
  IconTrend,
} from './icons.jsx';

const TAB_ICONS = {
  overview: IconOverview, flow: IconFlow, issues: IconAlert,
  ppa: IconTrend, spec: IconSpec, history: IconSettings,
};
const TABS = workbenchTabs.map(id => ({id, labelKey: `workbench.tab.${id}`, icon: TAB_ICONS[id]}));

/** Keep card headings inside the workspace scrollport for UI and API jumps. */
function focusWorkbenchCard(target) {
  if (!target) return;
  const root=document.querySelector('[data-eda-workbench-scroll]');
  if (!root) return;
  const card=target.closest('.eda-card') || target;
  root.scrollTo({top:Math.max(0,root.scrollTop+card.getBoundingClientRect().top-root.getBoundingClientRect().top-16),behavior:'instant'});
}

/** Read a whole small text file through the line-window Remote. */
async function readWholeText(files, sessionId, filePath, signal, maxPages = 10) {
  const chunks = [];
  let offset = 1;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = unwrap(await files.read(sessionId, filePath, {offset, limit: 2000}, signal));
    const text = typeof page.text === 'string' ? page.text : '';
    if (text !== '') chunks.push(text);
    if (page.eof === true) return {text: chunks.join('\n'), truncated: false};
    const lines = text === '' ? 0 : text.split('\n').length;
    if (lines === 0) break;
    offset += lines;
  }
  return {text: chunks.join('\n'), truncated: true};
}

function missingEvidence(error) {
  return /not-found|ENOENT|不存在|does not exist/i.test(errorMessage(error));
}

const {treeEntries,visibleName}=fileTreeRules;
const validTreePath=value=>typeof value==='string'&&(value===''||value.split('/').every(visibleName));
const unavailableTreeBridge=result=>result?.code==='bridge-unavailable'||/no handler registered/i.test(result?.message??'');

/** Read the classic/DSH task requirement for one session, if the Host wrote it. */
export async function readSessionTask(remote, sessionId, workspaceRoot, stateDirHint = '') {
  const files = remote && typeof remote === 'object' ? remote.workspaceFiles : undefined;
  if (!files || typeof files.read !== 'function' || typeof sessionId !== 'string' || workspaceRoot === '') {
    return {status: 'unsupported'};
  }
  const candidates = [];
  if (typeof stateDirHint === 'string' && stateDirHint !== '') candidates.push(stateDirHint);
  candidates.push(`desktop/eda/.runtime/dsh/${sessionId}`);
  if (!String(sessionId).startsWith('session-')) candidates.push(`desktop/eda/.runtime/dsh/session-${sessionId}`);
  for (const stateDir of [...new Set(candidates)]) {
    try {
      const task = await readWholeJson(files, sessionId, absolutePath(workspaceRoot, `${stateDir.replace(/[\\/]+$/, '')}/task/task.json`));
      return {status: 'ok', task};
    } catch (error) { if (!missingEvidence(error)) throw error; }
  }
  return {status: 'empty'};
}

/** Does one projection run row belong to the given DSH Session? */
function runMatchesSession(row, sessionId) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.sessionId === 'string' && row.sessionId !== '') return sameSessionId(row.sessionId, sessionId);
  if (typeof row.sessionStateDir === 'string') {
    const tail = row.sessionStateDir.split('/').at(-1) || '';
    return sameSessionId(tail, sessionId);
  }
  return false;
}

function nativeWorkbenchFiles() {
  const failure = result => ({ok: false, error: {code: result?.code || 'workbench-native-error', message: result?.message || lz('桌面工作台读取失败', 'Workbench read failed')}});
  return {
    read: async (_sessionId, filePath, options = {}) => {
      const result = await optionalBridge.readWorkbenchFile(filePath, options);
      return result?.ok === true ? result : failure(result);
    },
    list: async (_sessionId, directoryPath) => {
      const result = await optionalBridge.listWorkbenchFiles(directoryPath);
      return result?.ok === true ? result : failure(result);
    },
    readBytes: async (_sessionId, filePath) => {
      const result = await optionalBridge.readWorkbenchBytes(filePath, {binary:true});
      if (result?.ok !== true) return failure(result);
      const encoded = result.value?.data;
      if (encoded instanceof Uint8Array) return result;
      // A renderer refreshed inside an older source window can still use its original preload.
      if (typeof encoded === 'string') return {ok:true,value:{...result.value,data:Uint8Array.fromBase64(encoded)}};
      return failure({code:'workbench-invalid-bytes',message:lz('桌面工作台返回了无效二进制数据','Workbench returned invalid binary data')});
    },
  };
}

/** Build the injected loader for the workbench page. */
export function createWorkbenchLoader(ctx, getSessionId, getWorkspaceFiles = () => undefined) {
  const read = async (selection = {}) => {
    // Archive/deletion state can change through another surface or the local API.
    // Re-read it instead of retaining the startup snapshot for this renderer.
    let bootstrap = await loadBootstrap({refresh: true});
    if (bootstrap?.error && hasDesktopBridge()) bootstrap = await loadBootstrap({refresh:true});
    const bootstrapWorkspace = bootstrap && typeof bootstrap.workspace === 'string' ? bootstrap.workspace : '';
    const catalog = ctx.sessions?.list?.getSnapshot();
    const archivedSnapshot = ctx.workspaces?.list?.getSnapshot()?.archivedSessionIds;
    const archived = Array.isArray(archivedSnapshot) ? archivedSnapshot : (bootstrap?.archivedSessionIds || []);
    const deleted = [...new Set([
      ...(Array.isArray(bootstrap?.deletedSessionIds) ? bootstrap.deletedSessionIds : []),
      ...getDeletedSessionIds(),
    ])];
    const requestedSession = selection.sessionId === undefined ? getSessionId() : selection.sessionId;
    const sessionId = visibleSessionCatalog(catalog, archived, deleted).find(row => sameSessionId(row.id, requestedSession))?.id || null;
    const rememberedProject = getSessionProject(sessionId);
    const catalogSession = catalog?.byId?.[sessionId];
    const selectedSession = catalogSession
      ? {id: sessionId, cwd: catalogSession.cwd, title: catalogSession.title || catalogSession.displayTitle}
      : null;
    const remote = {workspaceFiles:getWorkspaceFiles()};
    const nativeSummary = sessionId && typeof optionalBridge.readWorkbenchSummary === 'function'
      ? await optionalBridge.readWorkbenchSummary(sessionId, selectedSession?.cwd || rememberedProject || '', selection.runId || null)
      : {ok: false};
    const workspace = nativeSummary?.ok === true && typeof nativeSummary.workspace === 'string' && nativeSummary.workspace !== ''
      ? nativeSummary.workspace
      : bootstrapWorkspace;
    const nativeFiles = nativeSummary?.ok === true ? nativeWorkbenchFiles() : null;
    const effectiveRemote = nativeFiles ? {workspaceFiles: nativeFiles} : remote;
    const result = {
      bootstrap,
      health: typeof optionalBridge.workbenchHealth === 'function' ? await optionalBridge.workbenchHealth() : {ok:false},
      workspace,
      sessionId,
      // Conversation identity comes from the official catalog and must remain
      // available even when no EDA checkout has been selected. A missing EDA
      // workspace means runs cannot be read yet; it must not hide the user's
      // existing conversations or make the workbench report "未绑定对话".
      sessions: workbenchSessionChoices([], catalog, archived, sessionId, deleted),
      sessionCwd: rememberedProject || selectedSession?.cwd || '',
      sessionRunCount: 0,
      selectedRunId: null,
      runs: {status: 'unsupported'},
      task: {status: 'unsupported'},
      state: {status: 'empty'},
      memory: {status: 'empty', records: [], total: 0},
      layout: {status: 'empty', path: null, bytes: null},
      designInputs: {status: 'unsupported'},
      spec: {status: 'unsupported'},
      logTail: {status: 'empty', path: null, text: ''},
      readReportFile: null,
    };
    if (!workspace || !sessionId) return result;
    const emptyResult = {...result};
    const nativeRows = nativeSummary?.ok === true && nativeSummary.summary && Array.isArray(nativeSummary.summary.rows)
      ? nativeSummary.summary.rows
      : [];
    const nativeSession = nativeSummary?.ok === true && nativeSummary.summary && Array.isArray(nativeSummary.summary.sessions)
      ? nativeSummary.summary.sessions.find(row => sameSessionId(row?.id, sessionId))
      : null;
    const stateDirHint = nativeRows.find(row => runMatchesSession(row, sessionId))?.sessionStateDir
      || (nativeSession?.key ? `desktop/eda/.runtime/dsh/${nativeSession.key}` : '');
    const [runs, task] = await Promise.allSettled([
      nativeSummary?.ok === true ? Promise.resolve(nativeSummary.summary) : readRunSummary(effectiveRemote, sessionId, workspace),
      readSessionTask(effectiveRemote, sessionId, workspace, stateDirHint),
    ]);
    if (runs.status === 'fulfilled') result.runs = runs.value;
    else result.runs = {status: 'error', error: {message: errorMessage(runs.reason)}};
    if (task.status === 'fulfilled') result.task = task.value;
    else result.task = {status: 'error', error: errorMessage(task.reason)};
    result.sessions = workbenchSessionChoices(result.runs.sessions, ctx.sessions?.list?.getSnapshot(), archived, sessionId, deleted);
    if (!result.sessions.some(item => item.id === sessionId)) return {...emptyResult, sessionId:null, sessions:result.sessions};
    // The EDA checkout is shared, but a workbench opened from one conversation
    // must remain scoped to that conversation until the user switches conversations. This prevents evidence from a
    // sibling conversation being presented as the current result.
    const allRows = result.runs.status === 'ok' ? (result.runs.rows || []) : [];
    const sessionRows = allRows.filter(row => runMatchesSession(row, sessionId));
    const requested = selection.runId ? sessionRows.find(row => row.id === selection.runId) : null;
    const chosen = requested || sessionRows[0] || null;
    result.selectedRunId = chosen?.id || null;
    result.sessionRunCount = sessionRows.length;
    const projectionSession = result.sessions.find(item => item.id === sessionId);
    // A conversation may be created in the checkout root and later pointed at
    // a selected design directory by the EDA task launcher. The frozen task
    // sourceFolder is the authoritative project context for the workbench.
    const taskProject = result.task?.status === 'ok' && typeof result.task.task?.sourceFolder === 'string'
      ? result.task.task.sourceFolder
      : '';
    const sessionCwd = taskProject || rememberedProject || selectedSession?.cwd || projectionSession?.cwd || '';
    // The native adapter is the authoritative path for the shared EDA runtime.
    // Falling back to the DSH Remote here would re-introduce the per-session
    // workspace boundary and silently turn valid reports/layouts into blanks.
    const files = effectiveRemote && typeof effectiveRemote === 'object' ? effectiveRemote.workspaceFiles : undefined;
    // Host session state dirs use a sanitized session key; prefer the projected path.
    const projectedStateDir = typeof chosen?.sessionStateDir === 'string' && chosen.sessionStateDir !== ''
      ? chosen.sessionStateDir
      : `desktop/eda/.runtime/dsh/${sessionId}`;
    if (files && typeof files.read === 'function') {
      const stateDir = absolutePath(workspace, projectedStateDir);
      try {
        result.state = {status: 'ok', data: await readWholeJson(files, sessionId, `${stateDir}/session.json`)};
      } catch (error) { if (!missingEvidence(error)) result.state = {status: 'error', error: errorMessage(error)}; }
      try {
        const text = await readWholeText(files, sessionId, `${stateDir}/task/memory.jsonl`);
        const records = text.text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line));
        const counts = {};
        for (const record of records) counts[record.kind] = (counts[record.kind] || 0) + 1;
        result.memory = {status: 'ok', records: records.slice(-500), total: records.length, counts};
      } catch (error) { if (!missingEvidence(error)) result.memory = {status:'error', error:errorMessage(error)}; }
    }
    // Poll only the projected file revision. The canvas loads a new PNG when it changes.
    if (chosen?.layoutPath && files?.readBytes) {
      result.layout = {
        status:'ok', path:chosen.layoutPath, revision:chosen.layoutRevision, metadata:chosen.layoutMetadata,
        load:async () => {
          const payload = unwrap(await files.readBytes(sessionId, absolutePath(workspace, chosen.layoutPath), {}));
          return payload instanceof Uint8Array ? payload : payload?.data;
        },
      };
    }
    // Evidence log tail (host projection) + on-demand report text for the report viewer.
    const tail = chosen?.logTail;
    if (tail && typeof tail.text === 'string' && tail.text.trim() !== '') {
      result.logTail = {status: 'ok', path: typeof tail.path === 'string' ? tail.path : null, text: tail.text};
    } else if (typeof chosen?.logTailPath === 'string' && chosen.logTailPath !== '') {
      result.logTail = {status: 'path-only', path: chosen.logTailPath, text: ''};
    }
    // A renderer reload keeps the existing projection worker alive. Older workers
    // may still point at an empty verifier wrapper during an active physical check.
    const check = chosen?.verificationProgress;
    const checkLog = PHYSICAL_CHECK_LOGS.get(check?.stage);
    if (nativeFiles && chosen?.evidenceDir && chosen.live && chosen.currentStage === 'verify' &&
        result.logTail.status !== 'ok' && (!result.logTail.path || /\/verifier\.log$/.test(result.logTail.path)) &&
        Number.isSafeInteger(chosen.attempts) && chosen.attempts > 0 && checkLog &&
        typeof check.receipt === 'string' && PHYSICAL_CHECK_RECEIPT.test(check.receipt)) {
      const attempt = 'attempt-' + String(chosen.attempts).padStart(2, '0');
      const relative = attempt + '/' + check.receipt.replace(/physical-checks\.json$/, checkLog);
      try {
        const target = absolutePath(workspace, `${chosen.evidenceDir}/${relative}`);
        const preview = unwrap(await nativeFiles.read(sessionId, target, {preview:true}));
        if (preview.text.trim()) {
          result.logTail = preview.truncated ? {status:'open-only', path:relative, text:''} : {
            status:'ok', path:relative, text:preview.text.trimEnd().split(/\r?\n/).slice(-60).join('\n').slice(-12000),
          };
        }
      } catch { /* The check may not have opened its log yet. */ }
    }
    if (files && typeof files.read === 'function' && chosen?.evidenceDir) {
      result.readReportFile = async (relPath, evidenceRun = chosen) => {
        if (typeof relPath !== 'string' || !relPath || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relPath)) throw Error(lz('报告路径无效', 'Invalid report path'));
        if (!evidenceRun?.evidenceDir || !runMatchesSession(evidenceRun,sessionId)) throw Error(lz('报告不属于当前会话','Report does not belong to the current conversation'));
        const target = absolutePath(workspace, `${evidenceRun.evidenceDir}/${relPath}`);
        if (/\.pdf$/i.test(relPath)) {
          const scopeRoot=absolutePath(workspace,evidenceRun.evidenceDir);
          const bytes=unwrap(await optionalBridge.readWorkbenchBytes(target,{scopeRoot}));
          return {path:target,format:'pdf',encoded:bytes.data};
        }
        if (nativeFiles && evidenceRun.source !== 'external-project') {
          const {text, truncated} = unwrap(await nativeFiles.read(sessionId, target, {preview:true}));
          const readWindow=async reportWindow=>unwrap(await nativeFiles.read(sessionId,target,{reportWindow}));
          return {path:target, text, truncated,readWindow};
        }
        const reader = isJsonEvidence(relPath) && evidenceRun.source === 'external-project' ? remote?.workspaceFiles : files;
        if (typeof reader?.read !== 'function') throw Error(lz('文件读取服务未就绪', 'The file reader is not ready'));
        const page = await readWholeText(reader, sessionId, target, undefined, 2);
        return {path: target, text: page.text, truncated: page.truncated};
      };
    }
    // Project-level spec file + design input inventory through the desktop bridge.
    if (chosen?.evidenceDir) {
      result.readArtifactFile = async (relPath,snapshot) => {
        if (typeof relPath !== 'string' || !relPath || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relPath)) throw Error(lz('产物路径无效','Invalid artifact path'));
        const delivery=snapshot&&chosen.agentCore?.deliveryValid&&chosen.agentCore.delivery;
        if(snapshot&&(!delivery||delivery.snapshot!==snapshot||!/^dsh-[a-z0-9-]+$/i.test(delivery.tag)))throw Error('Invalid delivery');
        if (!Object.values(delivery?delivery.artifacts:chosen.artifacts || {}).some(entry => entry?.path === relPath)) throw Error(lz('产物不属于当前运行','Artifact does not belong to the selected run'));
        const target = absolutePath(workspace, `${delivery?'desktop/eda/.runtime/runs/'+delivery.tag:chosen.evidenceDir}/${relPath}`);
        const result = await optionalBridge.readWorkbenchFile(target, {preview:true});
        if (result?.ok !== true) throw Error(result?.message || lz('读取产物失败','Failed to read artifact'));
        const readWindow=async reportWindow=>unwrap(await nativeFiles.read(sessionId,target,{reportWindow}));
        return {...result.value, path:target,displayPath:relPath,runId:delivery?.runId??chosen.id,readWindow:nativeFiles?readWindow:undefined};
      };
    }
    if (sessionCwd) {
      const scopedFiles=getWorkspaceFiles();
      if(typeof scopedFiles?.list==='function'&&typeof scopedFiles?.read==='function'){
        result.projectTreeRemote={
          async list(directory){
            if(!validTreePath(directory))throw Error(lz('项目目录无效','Invalid project folder'));
            const page=unwrap(await scopedFiles.list(sessionId,directory||'.'));
            return {entries:treeEntries(page.entries,directory),truncated:page.truncated};
          },
          read(relative){
            if(!relative||!validTreePath(relative))throw Error(lz('项目文件路径无效','Invalid project file path'));
            return readWholeText(scopedFiles,sessionId,relative,undefined,2);
          },
        };
      }
      if (typeof optionalBridge.listDesignInputs === 'function') {
        try {
          const listed = await optionalBridge.listDesignInputs(sessionCwd, sessionId);
          result.designInputs = listed && listed.ok === true
            ? {status: 'ok', cwd: sessionCwd, sessionId, entries: Array.isArray(listed.entries) ? listed.entries : []}
            : {status: 'error', cwd: sessionCwd, error: listed?.message || listed?.error?.message || lz('读取项目文件失败', 'Failed to read project files')};
        } catch (error) {
          result.designInputs = {status: 'error', cwd: sessionCwd, error: errorMessage(error)};
        }
      }
      if (typeof optionalBridge.readSpec === 'function') {
        try {
          const read = await optionalBridge.readSpec(sessionCwd);
          if (read && read.ok === true) result.spec = {status: 'ok', path: read.path, spec: read.spec, bytes: read.bytes, sha256: read.sha256, mtime: read.mtime};
          else if (read && read.code === 'not-found') result.spec = {status: 'missing', path: read.path || null};
          else result.spec = {status: 'error', path: read?.path || null, error: read?.message || lz('读取规格文件失败', 'Failed to read spec file')};
        } catch (error) {
          result.spec = {status: 'error', path: null, error: errorMessage(error)};
        }
      }
    }
    result.sessionCwd = sessionCwd;
    return result;
  };
  const visible=()=>visibleSessionCatalog(ctx.sessions?.list?.getSnapshot(),ctx.workspaces?.list?.getSnapshot()?.archivedSessionIds || [],getDeletedSessionIds());
  const scope=(selection={})=>{
    const requested=selection.sessionId === undefined ? getSessionId() : selection.sessionId;
    const rows=visible();
    return requested ? rows.find(row=>sameSessionId(row.id,requested)) : null;
  };
  const keyOf=(selection={})=>{
    const row=scope(selection);
    return row ? JSON.stringify([row.id,selection.runId||null,getSessionProject(row.id),row.cwd||'',ctx.locale.getLocale().active]) : null;
  };
  const cache=createWorkbenchCache({read,keyOf,selectionChanged:()=>Error(lz('对话或项目已变化，请重试。','The conversation or project changed. Please retry.')),valid:(value,selection)=>{
    const row=scope(selection);
    return !!row && !value.bootstrap?.error && value.runs?.status!=='error' && sameSessionId(row.id,value.sessionId) && (!selection.runId || value.selectedRunId===selection.runId);
  }});
  // Freeze the requested conversation before async reads; an implicit active
  // selection must never drift to the next conversation while awaiting I/O.
  const resolve=(selection={})=>({...selection,sessionId:selection.sessionId === undefined ? scope(selection)?.id || null : selection.sessionId});
  const load=(selection={},options)=>cache(resolve(selection),options);
  load.peek=(selection={})=>{
    const value=cache.peek(resolve(selection));
    if(!value)return null;
    return {...value,sessions:workbenchSessionChoices(value.sessions,ctx.sessions?.list?.getSnapshot(),ctx.workspaces?.list?.getSnapshot()?.archivedSessionIds || [],value.sessionId,getDeletedSessionIds())};
  };
  load.prefetch=selection=>cache.prefetch(resolve(selection));
  load.prefetchState=()=>{
    const selection=resolve(),value=load.peek(selection);
    return {sessionId:selection.sessionId || null,ready:!!value,runId:value?.selectedRunId || null};
  };
  load.subscribe = listener => {
    const unsubscribers = [ctx.sessions?.list, ctx.workspaces?.list].map(store => store?.subscribe?.(listener));
    unsubscribers.push(subscribeActiveSession(listener));
    return () => { for (const unsubscribe of unsubscribers) unsubscribe?.(); };
  };
  return load;
}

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
  const sshEvidenceActions = useRef(null);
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
  const openReport = useCallback(async (relPath, title, evidenceRun, field, anchor) => {
    const request=++reportRequest.current;
    setReport({status: 'loading', title: title || baseName(relPath), path: relPath});
    try {
      if (typeof data.readReportFile !== 'function') throw Error(lz('文件读取服务未就绪', 'The file reader is not ready'));
      const loaded = await data.readReportFile(relPath,evidenceRun);
      if(request!==reportRequest.current)return;
      if(loaded.format==='pdf'){
        setReport(null);
        return showSidebarFile({...loaded,path:relPath,absolutePath:loaded.path,runId:evidenceRun?.id??data.selectedRunId});
      }
      setReport({status:'ok', title:title||baseName(relPath),path:loaded.path,displayPath:relPath,runId:evidenceRun?.id??data.selectedRunId,text:loaded.text??'',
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
      void prepare({cwd: sessionCwd, sessionId: effectiveSessionId, prompt: '当前任务尚未确认。先读取当前项目、既有任务与历史证据，整理功能、接口、时钟、工艺及验收范围，调用 task_propose 请求我确认。在我确认前只做读取与环境检查，不启动任何 EDA 流程，也不把历史运行视为已经获得授权。'}).then(() => conversation()).catch(error => setNote({kind:'error',text:errorMessage(error)}));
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
          ? lz(`核对 eda_status 当前运行 ID 必须为 ${run.id}，仅在匹配时调用 eda_cancel，随后确认真实终态；不删除证据。`, `Check eda_status: the current run ID must be ${run.id}. Only if it matches, call eda_cancel and verify the terminal state. Preserve evidence.`)
          : lz(`审查运行 ${run.id} 的失败、输入快照与任务契约，提出并执行受支持的恢复步骤；保持原验收条件，保留历史证据，不将重新执行声明为断点续跑。`, `Review run ${run.id}, its failure evidence, frozen inputs and task contract. Propose and perform supported recovery, preserving acceptance conditions and history. Do not describe a rerun as checkpoint resume.`);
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

  const openProjectTreeDocument=async (cwd,path,{first,last=first}={})=>{
    const read=reportWindow=>readProjectTreeFile(optionalBridge.projectFileTree,cwd,path,reportWindow);
    const initial=await optionalBridge.projectFileTree({cwd,path,mode:'read'});
    const legacy=unavailableTreeBridge(initial)&&data.projectTreeRemote;
    const preview=initial.ok?initial.value:legacy?{...await legacy.read(path),absolutePath:joinPath(cwd,path)}:null;
    if(!preview)throw Error(initial.message??lz('无法预览项目文件','Cannot preview project file'));
    if(first!==undefined){
      const total=legacy?(preview.text?preview.text.replace(/\r?\n$/,'').split('\n').length:0):(await read({mode:'document'})).total;
      if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first||last>total||last-first>=120)
        throw Error(lz('引用行号已超出文件范围。','Referenced lines are outside the file.'));
    }
    setReport(null);
    return showSidebarFile({...preview,path,kind:'code',readWindow:legacy?undefined:read,
      view:first===undefined?undefined:{range:last>first?[first,last]:null,line:first}});
  };

  const openSourceLocation = async ({path, first, last=first, symbol, previewOnly=false}) => {
    const inputs=data.designInputs;
    if(inputs?.status!=='ok'||!effectiveSessionId)throw Error(lz('当前会话没有可用的设计输入。','No design inputs are available for this conversation.'));
    const normalize=value=>String(value??'').replaceAll('\\','/').replace(/^\.\//,'');
    const requested=normalize(path);
    if(!previewOnly&&!symbol&&/\.(?:rpt|log)$/i.test(requested)){
      for(const candidate of sessionRuns){
        if(!candidate.evidenceDir)continue;
        const root=normalize(absolutePath(workspace,candidate.evidenceDir)).replace(/\/$/,'');
        const relative=requested.startsWith(root+'/')?requested.slice(root.length+1):candidate===run?requested:'';
        if(!relative)continue;
        const loaded=await data.readReportFile(relative,candidate).catch(()=>null);
        if(!loaded)continue;
        const extent=await loaded.readWindow?.({mode:'document'});
        if(!extent||first<1||last<first||last>extent.total||last-first>=120)break;
        setReport(null);
        return showSidebarFile({...loaded,path:relative,absolutePath:loaded.path,runId:candidate.id,
          displayPath:relative,kind:'report',view:{range:[first,last],line:first}});
      }
      throw Error(lz('当前会话找不到该报告行。','The report line is unavailable for this conversation.'));
    }
    const entries=previewOnly?inputs.entries.filter(entry=>entry.participation!=='missing'):inputs.entries.filter(entry=>/\.(?:svh?|vh?|sdc|tcl)$/i.test(entry.relPath));
    const eligible=symbol?entries.filter(entry=>/\.(?:svh?|vh?)$/i.test(entry.relPath)):
      entries.filter(entry=>[entry.relPath,entry.name,joinPath(inputs.cwd,entry.relPath)].map(normalize).includes(requested));
    if(eligible.length>80)throw Error(lz('请指定 RTL 文件后再定位符号。','Specify an RTL file to locate the symbol.'));
    const candidates=[];
    for(let cursor=0;cursor<eligible.length;cursor+=4){
      const group=await Promise.allSettled(eligible.slice(cursor,cursor+4).map(async entry=>{
        const readWindow=async options=>unwrap(await optionalBridge.readDesignInput(inputs.cwd,entry.relPath,effectiveSessionId,options));
        if(!symbol)return [{entry,readWindow,line:first}];
        const index=await readWindow({mode:'document'});
        const declarations=index.symbols?.filter(item=>['module','instance'].includes(item.kind)&&item.name===symbol)??[];
        if(declarations.length)return declarations.map(item=>({entry,readWindow,line:item.line}));
        // A timing endpoint can be an exact port declaration. Synthesized names
        // without a source map are deliberately left unresolved.
        const result=await readWindow({mode:'search',query:`(?:^|[(,])\\s*(?:input|output|inout)\\b[^;()/]*\\b${symbol}\\b`,regex:true,caseSensitive:true});
        return (result.marks??[]).map(item=>({entry,readWindow,line:item.line}));
      }));
      for(const item of group)if(item.status==='fulfilled')candidates.push(...item.value);
      if(candidates.length>1)break;
    }
    if(!candidates.length&&!symbol&&!previewOnly&&/\.(?:svh?|vh?|sdc|tcl)$/i.test(requested)){
      const root=normalize(inputs.cwd).replace(/\/$/,'');
      const relative=requested.startsWith(root+'/')?requested.slice(root.length+1):requested;
      if(!/^(?:[a-z]:|\/)/i.test(relative))return openProjectTreeDocument(inputs.cwd,relative,{first,last});
    }
    if(candidates.length!==1)throw Error(candidates.length?lz('存在多个 RTL 定义，无法唯一定位。','Several RTL definitions match this location.'):lz('没有对应的 RTL 源码位置。','No matching RTL source location was found.'));
    const {entry,readWindow,line}=candidates[0];
    const preview=await unwrap(await optionalBridge.readDesignInput(inputs.cwd,entry.relPath,effectiveSessionId));
    const extent=previewOnly?null:await readWindow({mode:'document'});
    const end=symbol?line:last;
    if(!previewOnly&&(!Number.isSafeInteger(line)||!Number.isSafeInteger(end)||line<1||end<line||end>extent.total||end-line>=120))
      throw Error(lz('引用行号已超出文件范围。','Referenced lines are outside the file.'));
    const review=async(request={})=>{
      const result=await optionalBridge.reviewDesignInput({sessionId:effectiveSessionId,file:entry.relPath,
        absolutePath:preview.absolutePath,operation:request.operation??'inspect',changeId:request.changeId,hunkId:request.hunkId,includeText:request.includeText});
      if(!result.ok)throw Error(result.message??lz('文件审阅不可用','File review is unavailable'));
      return result.value;
    };
    setReport(null);
    return showSidebarFile({...preview,readWindow,review,path:entry.relPath,kind:'code',view:previewOnly?undefined:{range:end>line?[line,end]:null,line}});
  };
  const crossProbe = symbol => {
    if(!/^[A-Za-z_]\w*$/.test(symbol??''))throw Error(lz('这个网表名称没有可验证的 RTL 映射。','This netlist name has no verifiable RTL mapping.'));
    return openSourceLocation({symbol});
  };
  const compareReport = async document => {
    const relative=document.displayPath;
    const index=sessionRuns.findIndex(item=>item.id===document.runId);
    const prior=index>=0?sessionRuns[index+1]:null;
    if(!relative||!prior)throw Error(lz('没有上一轮运行的同名报告。','No corresponding report from the prior run.'));
    let previous;
    try{previous=await data.readReportFile(relative,prior);}
    catch{throw Error(lz('没有上一轮运行的同名报告。','No corresponding report from the prior run.'));}
    const expand=async entry=>{
      if(!entry.truncated)return entry.text;
      const meta=await entry.readWindow?.({mode:'document'});
      if(!meta||meta.truncated||meta.total>12000)throw Error(lz('该报告超出逐行对比范围。','This report exceeds the line comparison limit.'));
      const lines=[];
      for(let offset=0;offset<meta.total;offset+=400){
        const part=await entry.readWindow({mode:'lines',offset,limit:400});
        if(part.revision!==meta.revision)throw Error(lz('报告正在更新，请重试。','The report is changing. Try again.'));
        lines.push(...part.rows.map(row=>row.text));
      }
      return lines.join('\n');
    };
    const [oldText,newText]=await Promise.all([expand(previous),expand(document)]);
    const patch=createTwoFilesPatch(`${prior.id}/${relative}`,`${document.runId}/${relative}`,oldText,newText,'','',{context:4,timeout:1000});
    if(!patch)throw Error(lz('报告比较超过时间限制。','Report comparison exceeded its time limit.'));
    setReport(null);
    return showSidebarFile({path:`${relative}.diff`,kind:'diff',text:patch});
  };

  const readerOptions=(document,sidebar=false)=>{
    const evidenceRun=sessionRuns.find(item=>item.id===document.runId);
    const config={live:evidenceRun?.live===true,breadcrumbRoot:baseName(sessionCwd),
      referencedLines:referenceRecords.filter(entry=>entry.path===(document.absolutePath??document.path)).map(entry=>entry.range)};
    if(document.kind==='diff')return config;
    if(evidenceRun?.evidenceDir){
      const root=absolutePath(workspace,evidenceRun.evidenceDir);
      const list=async directory=>{
        if(typeof directory!=='string'||/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(directory))
          throw Error(lz('目录不属于当前运行','Folder is outside the current run'));
        const folder=absolutePath(workspace,[evidenceRun.evidenceDir,directory].filter(Boolean).join('/'));
        const result=await collectTreePages(async offset=>{
          const response=await optionalBridge.listWorkbenchFiles(folder,root,offset);
          if(!response?.ok)throw Error(response?.message??lz('无法读取目录','Cannot read folder'));
          return response.value;
        });
        return {rows:treeEntries(result.entries,directory).sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name,undefined,{numeric:true})),truncated:result.truncated};
      };
      config.browseFiles=async directory=>(await list(directory)).rows.filter(item=>item.kind==='file'&&item.previewable!==false).map(({name,path})=>({name,path}));
      config.openSibling=async relative=>{
        if(!sidebar)return openReport(relative,baseName(relative),evidenceRun);
        const loaded=await data.readReportFile(relative,evidenceRun);
        return showSidebarFile({...loaded,path:relative,absolutePath:loaded.path,displayPath:relative,runId:evidenceRun.id,
          kind:/\.(?:svh?|vh?|sdc|tcl)$/i.test(relative)?'code':'report'});
      };
      config.treeSource={key:root,absoluteRoot:root,label:baseName(root),list,open:config.openSibling};
    }else if(document.kind==='code'&&data.designInputs?.status==='ok'){
      const {cwd,entries}=data.designInputs;
      const list=async directory=>{
        const prefix=directory?directory+'/':'';
        const result=await collectTreePages(async offset=>{
          const response=await optionalBridge.projectFileTree({cwd,path:directory,mode:'list',offset});
          if(response.ok)return response.value;
          if(unavailableTreeBridge(response)&&data.projectTreeRemote)return data.projectTreeRemote.list(directory);
          if(response.code==='project-tree-folder-missing')return {entries:[]};
          throw Error(response.message??lz('无法读取项目目录','Cannot read project folder'));
        });
        const children=new Map(result.entries.map(entry=>[entry.name,entry]));
        for(const entry of entries){
          const path=entry.relPath.replaceAll('\\','/');
          if(entry.participation==='missing'||!path.startsWith(prefix))continue;
          const [name,...rest]=path.slice(prefix.length).split('/');
          if(visibleName(name)&&!children.has(name))children.set(name,{name,path:prefix+name,kind:rest.length?'directory':'file'});
        }
        return {rows:[...children.values()].sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name,undefined,{numeric:true})),truncated:result.truncated};
      };
      const open=async path=>{
        if(/\.(pdf|md|markdown)$/i.test(path))return openProjectTreeDocument(cwd,path);
        if(entries.some(item=>item.relPath===path&&item.participation!=='missing'))return openSourceLocation({path,previewOnly:true});
        return openProjectTreeDocument(cwd,path);
      };
      config.browseFiles=async directory=>(await list(directory)).rows.filter(item=>item.kind==='file'&&item.previewable!==false).map(({name,path})=>({name,path}));
      config.openSibling=open;
      config.browseBreadcrumbRoot=true;
      config.treeSource={key:`${effectiveSessionId}:${cwd}`,absoluteRoot:cwd,label:baseName(cwd)||lz('项目文件','Project files'),list,open};
    }
    return config;
  };

  const openExecutionEvidence = event => openReport(event.evidencePath, executionEventTitle(event));
  const openExecutionCall = async event => {
    try {
      await navigation.openToolCall(effectiveSessionId, event.callId);
    } catch (error) {
      setNote({kind:'error', text:errorMessage(error)});
    }
  };
  const openExecutionEvent = event => {
    if (event.evidencePath) return openExecutionEvidence(event);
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
    navigate:async (args,loaded,{revalidate=false}={})=>{
      if(args.tab && !TABS.some(item=>item.id===canonicalWorkbenchTab(args.tab)))throw Error('Unknown workbench tab');
      // Tab-only navigation mirrors a human tab press. Explicit identities and
      // refresh still read fresh evidence and validate conversation ownership.
      if (!loaded && args.tab && !args.sessionId && !args.runId && !args.baselineRunId) {
        setTab(canonicalWorkbenchTab(args.tab));
        if(args.tab==='delivery') {await settleView();focusWorkbenchCard(document.querySelector('[data-eda-acceptance]'));}
        return;
      }
      const next=loaded || await loadData({sessionId:args.sessionId||effectiveSessionId,runId:args.runId||undefined});
      if(args.sessionId && !sameSessionId(next.sessionId,args.sessionId))throw Error('Session is not visible');
      if(args.runId && next.selectedRunId!==args.runId)throw Error('Run is not owned by the selected session');
      if(args.baselineRunId && !next.runs?.rows?.some(row=>row.id===args.baselineRunId && sameSessionId(row.sessionId,next.sessionId)))throw Error('Baseline is not owned by the selected session');
      // An unqualified warm entry follows the latest run after revalidation;
      // only an explicit run selection may pin a historical cached run.
      const nextRunOverride=revalidate && !args.runId ? null : next.selectedRunId;
      if (revalidate) {loadedSelection.current=null;refresh();}
      else if (runOverride!==nextRunOverride) loadedSelection.current=JSON.stringify([nextRunOverride]);
      setRunOverride(nextRunOverride);setData({status:'ready',...next});
      if(args.tab)setTab(canonicalWorkbenchTab(args.tab));
      if(args.baselineRunId)setComparisonBaseline(args.baselineRunId);
      if(args.tab==='delivery') { await settleView(); focusWorkbenchCard(document.querySelector('[data-eda-acceptance]')); }
    },
    action:async args=>{
      switch(args.action){
        case 'layout-load-checkpoint':await layoutInspection.loadCheckpoint();return {loaded:true};
        case 'layout-open':return showLayout();
        case 'layout-focus':return showLayout(args.kind,['marker','path'].includes(args.kind) ? args.index : args.value);
        case 'issue-locate': {
          const issue = tab === 'issues' && issues.find(row=>row.id===args.issueId);
          const location = issue && (['setup','hold'].includes(issue.id) ? timingIssueEvidence(run,issue.id,issue.metric).locate
            : markerIssueLocation(run?.engineering?.markers,issue));
          if (!location || !layoutInspection.available) throw Error('Issue has no available layout location');
          return showLayout(location.kind,location.value);
        }
        case 'layout-layer':
          layoutInspection.setLayer(args.value,args.visible);
          return layoutInspection.snapshot();
        case 'layout-layers':
          layoutInspection.setLayersOpen(args.expanded);
          return layoutInspection.snapshot();
        case 'layout-overlays':
          layoutInspection.setOverlayOpen(args.expanded);
          return layoutInspection.snapshot();
        case 'layout-layer-preset':
          layoutInspection.setLayerPreset(args.value);
          return layoutInspection.snapshot();
        case 'layout-search':
          return layoutInspection.search(args.value || '');
        case 'layout-heatmap':
          layoutInspection.setHeatmap(args.value);
          return layoutInspection.snapshot();
        case 'layout-clear':
          layoutInspection.clear();
          return layoutInspection.snapshot();
        case 'layout-preview':
          layoutInspection.preview();
          return layoutInspection.snapshot();
        case 'layout-window':
          if (args.windowAction !== 'open') return optionalBridge.layoutWindow(args.windowAction);
          if (!openLayoutWindow.current) throw Error('Open the layout card first');
          return openLayoutWindow.current();
        case 'optimization-select':
        case 'optimization-pin':
        case 'optimization-expand':
        case 'optimization-compare-failure':
        case 'optimization-parameters-open':
        case 'optimization-parameter-edit':
        case 'optimization-parameters-reset':
        case 'optimization-stage':
        case 'optimization-source':
          if(tab !== 'ppa' || !optimizationActions.current) throw Error('Open Optimization first');
          return optimizationActions.current(args);
        case 'history-filter':
        case 'history-sort':
        case 'history-select':
        case 'history-open':
        case 'history-compare':
          throw Error(lz('项目运行记录控件已移除。','Project run history controls have been removed.'));
        case 'manual-search':
        case 'manual-open':
        case 'manual-close':
          if(tab!=='history' || !manualActions.current)throw Error(lz('请先打开配置页','Open Configuration first'));
          return manualActions.current(args);
        case 'environment-run':
        case 'environment-export':
        case 'environment-repair':
          if(tab!=='history' || !environmentActions.current)throw Error(lz('请先打开配置页','Open Configuration first'));
          return environmentActions.current(args.action.slice('environment-'.length));
        case 'spec-state':
        case 'spec-edit':
        case 'spec-save':
        case 'spec-sources':
          if(tab !== 'spec' || !specActions.current) throw Error('Open Specification first');
          return specActions.current(args);
        case 'execution-event-open': {
          if(tab!=='flow')throw Error('Execution events are available in the flow page');
          const timeline=run?.executionTimeline;
          const event=timeline?.events?.find(item => item.id === args.eventId) ??
            timeline?.untimedEvents?.find(item => item.id === args.eventId);
          if(!event)throw Error('Unknown execution event for this run');
          if(args.destination==='call'){
            if(!event.callId)throw Error('This event has no tool call');
            await navigation.openToolCall(effectiveSessionId,event.callId);
          } else if(args.destination==='evidence'){
            if(!event.evidencePath)throw Error('This event has no evidence');
            await openExecutionEvidence(event);
          } else await openExecutionEvent(event);
          return {event};
        }
        case 'flow-cancel-stop':return cancelFlowStop();
        case 'ssh-evidence-open':
          if(tab!=='flow' || !sshEvidenceActions.current)throw Error(lz('请先打开 SSH 运行的流程页','Open the SSH run in the Flow page first'));
          return sshEvidenceActions.current();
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
        case 'report-open': {
          if(typeof args.path!=='string' || !args.path || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(args.path))throw Error('Report path must be relative to the selected run');
          const loaded=await openReport(args.path,args.title,undefined,undefined,args.anchor);if(loaded?.error)throw Error(loaded.error);return loaded;
        }
        case 'report-filter':
        case 'report-external':
        case 'report-view-state':
        case 'report-reveal':
        case 'report-dismiss':
        case 'report-jump':
        case 'report-wrap':
        case 'report-match':
        case 'report-copy':
        case 'report-tools':
        case 'report-cite': {
          const action=args.viewer==='sidebar'?sidebarActions.current:args.viewer==='report'?reportActions.current:reportActions.current??sidebarActions.current;
          if(!action)throw Error(lz('请先打开文件','Open a file first'));
          return action(args);
        }
        case 'source-open':return openSourceLocation({path:args.path,first:args.line,last:args.endLine});
        case 'file-tab': {
          const file=fileTabs.files[args.index];
          if(!fileSidebarOpen||!file)throw Error(lz('文件标签不可用','File tab is unavailable'));
          const key=fileTabKey(file);
          if(args.tabAction==='close')closeFileTab(key);
          else selectFileTab(key);
          return {path:file.path,closed:args.tabAction==='close'};
        }
        case 'report-close': reportRequest.current++;setReport(null);return {closed:true};
        case 'task-prepare': await prepare(args.task||{});return {prepared:true,submitted:false};
        case 'task-open': if(!['spec','rtl','repair','ppa'].includes(args.mode))throw Error('Unknown task mode');setLauncher(args.mode);return {opened:true};
        case 'task-section': {
          if (!taskSections.current) throw Error('Open a new task with structured fields first');
          return taskSections.current(args.group, args.expanded);
        }
        case 'task-close': setLauncher(null);return {closed:true};
        case 'scroll-section':
        case 'focus-section': {
          const targets={pipeline:'[data-eda-pipeline]',top:'[data-eda-workbench-scope]',comparison:'[data-eda-run-comparison]',layout:'[data-eda-workbench-implementation]',metrics:'[data-eda-overview-metrics]',engineering:'[data-eda-engineering]',memory:'[data-eda-scroll=memory]', 'design-inputs':'[data-eda-design-inputs] > .eda-file-list','design-requirements':'.eda-spec-form',artifacts:'[data-eda-workbench-artifacts]',reports:'[data-eda-report-files]',acceptance:'[data-eda-acceptance]',paths:'[data-eda-scroll=paths]',evidence:'[data-eda-scroll=evidence]',timing:'[data-eda-scroll=timing]'};
          const additionalTargets={'qor-stages':'[data-eda-opt-matrix]','optimization-parameters':'[data-eda-opt-parameters]',pareto:'[data-eda-opt-pareto]',constraints:'[data-eda-constraint-view]','run-log':'[data-eda-run-log]',
            environment:'[data-eda-environment-check]',
            'execution-timeline':'[data-eda-execution-timeline]','slack-histogram':'[data-eda-slack-histogram]'};
          const selector=targets[args.section] || additionalTargets[args.section];if(!selector)throw Error('Unknown section');
          const targetTab = args.section === 'engineering' && tab === 'flow' ? 'history' : tab;
          if (targetTab !== tab) {
            setTab(targetTab);
            // The frame fallback in settleView can fire before React commits a
            // heavy panel in a background window. Wait for the selected panel.
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline && document.getElementById('eda-page-'+targetTab)?.hidden) {
              await settleView();
            }
          }
          await settleView();
          if(args.action==='focus-section' && args.section==='top'){
            document.querySelector('[data-eda-workbench-scroll]')?.scrollTo({top:0,behavior:'instant'});
            document.querySelectorAll(`#eda-page-${tab}:not([hidden]) :is(.eda-scroll-region,.eda-file-list,.eda-activity)`).forEach(element=>element.scrollTo({top:0,left:0,behavior:'instant'}));
            return {section:'top'};
          }
          const target=document.querySelector(`#eda-page-${targetTab}:not([hidden]) ${selector}`) || (args.section==='top'?document.querySelector(selector):null);
          if(!target)throw Error(`Section ${args.section} is unavailable in ${targetTab}`);
          if(args.action==='scroll-section'){
            if(args.section==='design-requirements'){
              const root=target.closest('[data-eda-workbench-scroll]');
              focusWorkbenchCard(target);
              const start=root.scrollTop;
              root.scrollTo({top:start+(args.top ?? 0),behavior:'instant'});
              return {section:args.section,top:root.scrollTop-start,scrollHeight:target.scrollHeight,clientHeight:root.clientHeight};
            }
            const area=args.section==='constraints' ? target.querySelector('.eda-sdc-lines')
              : args.section==='qor-stages' ? target.querySelector('.eda-opt-matrix-scroll')
              : ['design-inputs','paths','reports','evidence','memory','timing'].includes(args.section) ? target : null;
            if(!area)throw Error('Section has no independent scroll area');
            area.scrollTo({top:args.top ?? 0,behavior:'instant'});
            return {section:args.section,top:area.scrollTop,scrollHeight:area.scrollHeight,clientHeight:area.clientHeight};
          }
          for(let parent=target.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS')parent.open=true;
          focusWorkbenchCard(target);
          return {section:args.section};
        }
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
      {[task, state, memory].filter(item => item.status === 'error').map((item, i) => <p key={i} className="eda-alert" role="alert">{lz('证据读取失败：', 'Evidence read failed: ')}{item.error}</p>)}
      {run?.state === 'timed-out' && <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={async () => { try { await prepare({cwd: sessionCwd, sessionId: effectiveSessionId, prompt: `恢复当前对话的超时运行 ${run.id}。读取并审查当前失败证据，根据阶段耗时和日志进展选择更充足的执行时限（30–86400 秒），用 eda_configure 保存，再用 eda_begin(timeout, recovery_reason) 冻结同一设计并继续到独立验收。保留历史证据、功能、时钟与验收要求；无需重启应用，不修改设计规格来适应执行时限。`}); } catch (error) { setNote({kind: 'error', text: errorMessage(error)}); } }}>{lz('审查耗时并恢复', 'Review timeout and resume')}</button>}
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
      {!run && <div className="eda-missions">
        <div className="eda-wb-section-title"><h2><HeadingLabel icon={IconPlus}>{lz('选择设计起点', 'Choose a starting point')}</HeadingLabel></h2></div>
        <ModeCards onLaunch={launchMission} />
      </div>}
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
        <Card title={lz('证据与报告', 'Evidence and reports')} icon={IconFile}>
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
          <p>{lz('停止所选运行？会保留会话、产物和历史证据。','Stop the selected run? Conversation, artifacts and evidence are preserved.')}</p>
          <div className="eda-row">
            <button autoFocus className="eda-btn" onClick={cancelFlowStop}>{lz('返回','Back')}</button>
            <button className="eda-btn eda-btn-primary eda-danger-action" onClick={async()=>{setStopPending(false);setNote({kind:'info',text:lz('正在请求停止，请等待真实终态…','Requesting stop; waiting for the actual terminal state…')});const result=await optionalBridge.stopWorkbenchRun({sessionId:effectiveSessionId,cwd:sessionCwd,runId:run.id});setNote({kind:result.ok?'info':'error',text:result.ok ? `${lz('运行状态：','Run state: ')}${result.run?.status || result.run?.state || 'unknown'}` : result.message || result.error?.message || lz('停止失败','Stop failed')});refresh();}}>{lz('确认停止此运行','Confirm stop for this run')}</button>
          </div>
        </div>}
        {run && <ExecutionSwimlane key={run.id} run={run} onEvent={openExecutionEvent}
          onEvidence={openExecutionEvidence} onCall={openExecutionCall} />}
      </FlowConsole>
      {run?.sshEvidence && run.sessionId && <SshEvidence key={run.id} runId={run.id} sessionId={run.sessionId} actions={sshEvidenceActions}/>}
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
          const evidenceRun = sessionRuns.find(item=>item.id===row.runId);
          if(!evidenceRun) throw Error(lz('运行不属于当前会话','Run does not belong to the current conversation'));
          return openReport(source.path,undefined,evidenceRun,source.field);
        }} onOpenDirectory={(row,relative) => {
          const evidenceRun = sessionRuns.find(item=>item.id===row.runId);
          if(!evidenceRun?.evidenceDir || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relative)) throw Error(lz('目录不属于当前会话','Directory does not belong to the current conversation'));
          return openPath(absolutePath(workspace,`${evidenceRun.evidenceDir}/${relative}`));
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
