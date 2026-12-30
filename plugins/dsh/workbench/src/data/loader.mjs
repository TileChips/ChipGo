import fileTreeRules from '../../../shared/file-tree-rules.cjs';
import * as optionalBridge from '../bridge.js';
import {getDeletedSessionIds, getSessionProject, subscribeActiveSession} from '../eda-session.js';
import {visibleSessionCatalog, workbenchSessionChoices} from '../session-choices.mjs';
import {createWorkbenchCache, workbenchSelectionKey} from '../workbench-cache.mjs';
import {PHYSICAL_CHECK_RECEIPT, PHYSICAL_CHECK_LOGS} from '../../../shared/verification-log.mjs';
import {sameSessionId} from '../../../shared/session-id.cjs';
import {absolutePath, readRunSummary, readWholeJson, unwrap} from '../runs.js';
import {isJsonReport} from '../format.mjs';
import {lz} from '../i18n.js';

const {errorMessage, hasDesktopBridge, loadBootstrap} = optionalBridge;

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

function missingArtifact(error) {
  return /not-found|ENOENT|不存在|does not exist/i.test(errorMessage(error));
}

const {treeEntries,visibleName}=fileTreeRules;
const validTreePath=value=>typeof value==='string'&&(value===''||value.split('/').every(visibleName));
export const unavailableTreeBridge=result=>result?.code==='bridge-unavailable'||/no handler registered/i.test(result?.message??'');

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
    } catch (error) { if (!missingArtifact(error)) throw error; }
  }
  return {status: 'empty'};
}

/** Does one projection run row belong to the given DSH Session? */
export function runMatchesSession(row, sessionId) {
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
async function attachRunFiles(result, {chosen, files, sessionId, workspace, nativeFiles, remote}) {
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
    result.readReportFile = async (relPath, reportRun = chosen) => {
      if (typeof relPath !== 'string' || !relPath || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relPath)) throw Error(lz('报告路径无效', 'Invalid report path'));
      if (!reportRun?.evidenceDir || !runMatchesSession(reportRun,sessionId)) throw Error(lz('报告不属于当前会话','Report does not belong to the current conversation'));
      const target = absolutePath(workspace, `${reportRun.evidenceDir}/${relPath}`);
      if (/\.pdf$/i.test(relPath)) {
        const scopeRoot=absolutePath(workspace,reportRun.evidenceDir);
        const bytes=unwrap(await optionalBridge.readWorkbenchBytes(target,{scopeRoot}));
        return {path:target,format:'pdf',encoded:bytes.data};
      }
      if (nativeFiles && reportRun.source !== 'external-project') {
        const {text, truncated} = unwrap(await nativeFiles.read(sessionId, target, {preview:true}));
        const readWindow=async reportWindow=>unwrap(await nativeFiles.read(sessionId,target,{reportWindow}));
        return {path:target, text, truncated,readWindow};
      }
      const reader = isJsonReport(relPath) && reportRun.source === 'external-project' ? remote?.workspaceFiles : files;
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
}

async function attachProjectFiles(result, {sessionId, sessionCwd, getWorkspaceFiles, workspace, refresh}) {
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
        const listed = await optionalBridge.listDesignInputs(sessionCwd, sessionId, {background:!refresh,workspace});
        result.designInputs = listed && listed.ok === true
          ? {status: 'ok', cwd: sessionCwd, sessionId, entries: Array.isArray(listed.entries) ? listed.entries : []}
          : {status: 'error', cwd: sessionCwd, error: listed?.message || listed?.error?.message || lz('读取项目文件失败', 'Failed to read project files')};
      } catch (error) {
        result.designInputs = {status: 'error', cwd: sessionCwd, error: errorMessage(error)};
      }
    }
    if (typeof optionalBridge.readSpec === 'function') {
      try {
        const read = await optionalBridge.readSpec(sessionCwd, {background:!refresh});
        if (read && read.ok === true) result.spec = {status: 'ok', path: read.path, spec: read.spec, bytes: read.bytes, sha256: read.sha256, mtime: read.mtime};
        else if (read && read.code === 'not-found') result.spec = {status: 'missing', path: read.path || null};
        else result.spec = {status: 'error', path: read?.path || null, error: read?.message || lz('读取规格文件失败', 'Failed to read spec file')};
      } catch (error) {
        result.spec = {status: 'error', path: null, error: errorMessage(error)};
      }
    }
  }
  result.sessionCwd = sessionCwd;
}

export function createWorkbenchLoader(ctx, getSessionId, getWorkspaceFiles = () => undefined) {
  const read = async (selection = {}, {refresh=false}={}) => {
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
      } catch (error) { if (!missingArtifact(error)) result.state = {status: 'error', error: errorMessage(error)}; }
      try {
        const text = await readWholeText(files, sessionId, `${stateDir}/task/memory.jsonl`);
        const records = text.text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line));
        const counts = {};
        for (const record of records) counts[record.kind] = (counts[record.kind] || 0) + 1;
        result.memory = {status: 'ok', records: records.slice(-500), total: records.length, counts};
      } catch (error) { if (!missingArtifact(error)) result.memory = {status:'error', error:errorMessage(error)}; }
    }
    await attachRunFiles(result, {chosen, files, sessionId, workspace, nativeFiles, remote});
    await attachProjectFiles(result, {sessionId, sessionCwd, getWorkspaceFiles, workspace, refresh});
    return result;
  };
  const visible=()=>visibleSessionCatalog(ctx.sessions?.list?.getSnapshot(),ctx.workspaces?.list?.getSnapshot()?.archivedSessionIds || [],getDeletedSessionIds());
  const scope=(selection={})=>{
    const requested=selection.sessionId === undefined ? getSessionId() : selection.sessionId;
    const rows=visible();
    return requested ? rows.find(row=>sameSessionId(row.id,requested)) : null;
  };
  const keyOf=(selection={},locale=ctx.locale.getLocale().active)=>{
    const row=scope(selection);
    return row ? workbenchSelectionKey(row,selection.runId,getSessionProject(row.id),locale) : null;
  };
  const cache=createWorkbenchCache({read,keyOf,selectionChanged:()=>Error(lz('对话或项目已变化，请重试。','The conversation or project changed. Please retry.')),valid:(value,selection)=>{
    const row=scope(selection);
    return !!row && !value.bootstrap?.error && value.runs?.status!=='error' && sameSessionId(row.id,value.sessionId) && (!selection.runId || value.selectedRunId===selection.runId);
  }});
  // Freeze the requested conversation before async reads; an implicit active
  // selection must never drift to the next conversation while awaiting I/O.
  const resolve=(selection={})=>({...selection,sessionId:selection.sessionId === undefined ? scope(selection)?.id || null : selection.sessionId});
  const load=async (selection={},options)=>{
    const request=resolve(selection);
    const locale=ctx.locale.getLocale().active;
    const key=keyOf(request,locale);
    try {
      return await cache(request,options);
    } catch(error) {
      // Re-read once if only the language changed. Never follow another
      // project, a removed session, or a new implicit selection across I/O.
      if(error?.code!=='WORKBENCH_SELECTION_CHANGED' || !key ||
         ctx.locale.getLocale().active===locale || keyOf(request,locale)!==key)throw error;
      return cache(request,options);
    }
  };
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
