// Read-only EDA run summary through the official Host workspace-files Remote.
//
// There is no EDA-specific Remote API yet (see desktop/evidence/DSH-CLIENT-PLUGIN-NOTES.md).
// The documented read-only path that needs no host change is `ctx.remote.workspaceFiles`,
// the browser face of @deepseek-ai/dsh-api-workspace-files: file reads accept an
// absolute path, so the classic run index is readable without a custom Remote, a native
// file dialog, or any write capability.

import {tr} from './i18n.js';

/** Classic desktop run index, relative to the EDA checkout. */
export const RUN_INDEX_PATH = 'desktop/eda/.runtime/desktop-index.json';
/** Classic run directories, relative to the EDA checkout. */
export const RUNS_DIR_PATH = 'desktop/eda/.runtime/runs';
/** Host-plugin projection of live/durable EDA run state (read-only, non-authoritative). */
export const CLIENT_STATE_PATH = 'desktop/eda/.runtime/dsh-client-state.json';

/** Join a workspace root and a checkout-relative path for the Remote's absolute form. */
export function absolutePath(root, relative) {
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(String(relative || ''))) return String(relative).replaceAll('\\', '/');
  const normalizedRoot = String(root || '').replace(/[\\/]+$/, '');
  if (normalizedRoot === '') return '';
  return `${normalizedRoot.replaceAll('\\', '/')}/${relative}`;
}

/** Normalize an unknown remote failure into a compact `{code, message}` pair. */
function failureOf(error) {
  if (!error || typeof error !== 'object') return {code: 'unknown', message: String(error ?? tr('wbpanel.unknown.error', 'Unknown error'))};
  return {
    code: typeof error.code === 'string' ? error.code : 'unknown',
   message: typeof error.message === 'string' ? error.message : tr('wbpanel.unknown.error', 'Unknown error'),
  };
}

/** Extract the successful value of a generated Remote result, or throw its typed failure. */
export function unwrap(result) {
  if (!result || typeof result !== 'object' || !('ok' in result)) throw new Error(tr('wbpanel.runs.invalidRemote', 'Remote returned an invalid result'));
  if (!result.ok) throw Object.assign(new Error(result.error?.message || tr('wbpanel.runs.remoteFailed', 'Remote call failed')), {remote: failureOf(result.error)});
  return result.value;
}

/**
 * Sort index rows newest first using the recorded creation time, then the identity.
 * @param {Array<{id: string, title: string, created?: string, imported?: boolean}>} rows
 * @returns {typeof rows}
 */
function newestFirst(rows) {
  return rows.slice().sort((left, right) => {
    const leftTime = typeof left.created === 'string' ? left.created : '';
    const rightTime = typeof right.created === 'string' ? right.created : '';
    if (leftTime !== rightTime) return rightTime.localeCompare(leftTime);
    return right.id.localeCompare(left.id);
  });
}

/**
 * Read a whole small JSON file through the line-window Remote. `read` is a
 * line page (limit is capped by the Host's maxLines), so multi-page files are
 * joined page by page instead of requesting an oversized window.
 */
export async function readWholeJson(files, sessionId, filePath, signal) {  const chunks = [];
  let offset = 1;
  for (let pageIndex = 0; pageIndex < 12; pageIndex++) {
    const page = unwrap(await files.read(sessionId, filePath, {offset, limit: 4000}, signal));
    const text = typeof page.text === 'string' ? page.text : '';
    if (text !== '') chunks.push(text);
    if (page.eof === true) break;
    const lines = text === '' ? 0 : text.split('\n').length;
    if (lines === 0) break;
    offset += lines;
  }
  return JSON.parse(chunks.join('\n'));
}

/** Copy only the display-safe projection fields from a host read-model row. */
function pickProjected(live) {
  const out = {};
  for (const key of ['state', 'stale', 'benchmark', 'currentStage', 'attempts', 'verdictPassed', 'resultStatus', 'metrics', 'physicalDetails', 'gdsPath', 'layoutPath', 'summary', 'power', 'artifacts', 'tag', 'source', 'evidenceDir', 'sessionId', 'sessionStateDir', 'live', 'heartbeatAt', 'lastError', 'updatedAt', 'title',
    // 0.13.0 evidence projection: attempts, supervisor actions, report index and log tail.
    'attemptRows', 'actions', 'activity', 'lifecycleNote', 'startedAt', 'completedAt', 'reportFiles', 'logTailPath', 'latestLogPath', 'logTail', 'externalVerdict',
    'verificationPolicy', 'implementationPlatform', 'lvsPass', 'tokenUsage', 'modelCalls', 'overviewMetrics', 'stageDirectories', 'sshHostUsage','remoteExecution']) {
    if (live[key] !== undefined) out[key] = live[key];
  }
  return out;
}

/** Newest-first ordering for merged projection rows (updatedAt wins over created). */
function newestFirstRuns(rows) {
  return rows.slice().sort((left, right) => {
    const leftTime = typeof left.updatedAt === 'string' ? left.updatedAt : (typeof left.created === 'string' ? left.created : '');
    const rightTime = typeof right.updatedAt === 'string' ? right.updatedAt : (typeof right.created === 'string' ? right.created : '');
    if (leftTime !== rightTime) return rightTime.localeCompare(leftTime);
    return left.id.localeCompare(right.id);
  });
}

/**
 * Read the classic run index and the run directory count for one Session workspace.
 * @param remote - the Client Remote root (`ctx.remote`); guarded because the EDA panel
 *   must render in profiles where the workspace-files namespace is unavailable.
 * @param sessionId - authorizing Session identity carried by the slot scope.
 * @param workspaceRoot - native-bridge EDA checkout path used for absolute read targets.
 * @param signal - panel-lifetime cancellation.
 * @returns a settled summary the panel renders without throwing.
 */
export async function readRunSummary(remote, sessionId, workspaceRoot, signal) {
  let files;
  try {
    files = remote && typeof remote === 'object' ? remote.workspaceFiles : undefined;
  } catch {
    files = undefined;
  }
  if (!files || typeof files.read !== 'function') {
    return {status: 'unsupported', error: {code: 'remote-unavailable', message: tr('wbpanel.runs.remoteUnavailable', 'This host provides no workspaceFiles Remote')}};
  }
  if (typeof workspaceRoot !== 'string' || workspaceRoot === '') {
    return {status: 'error', error: {code: 'no-workspace', message: tr('wbpanel.runs.noWorkspace', 'The desktop bridge provided no EDA workspace path')}};
  }
  const indexPath = absolutePath(workspaceRoot, RUN_INDEX_PATH);
  const runsDir = absolutePath(workspaceRoot, RUNS_DIR_PATH);
  const summary = {status: 'ok', indexPath, runsDir, indexed: 0, total: 0, rows: [], error: null, dirsError: null};
  // The index names historical runs; a missing file is empty state, not a transport failure.
  try {
    const page = unwrap(await files.read(sessionId, indexPath, {offset: 1, limit: 4000}, signal));
    let index;
    try {
      index = JSON.parse(page.text);
    } catch {
      index = null;
    }
    if (index && typeof index === 'object' && !Array.isArray(index)) {
      summary.rows = newestFirst(Object.keys(index).map(id => {
        const value = index[id] && typeof index[id] === 'object' ? index[id] : {};
        return {
          id,
          title: typeof value.title === 'string' && value.title ? value.title : id,
          created: typeof value.created === 'string' ? value.created : undefined,
          imported: value.imported === true,
        };
      }));
      summary.indexed = summary.rows.length;
    }
  } catch (error) {
    if (signal?.aborted) return summary;
    const failure = failureOf(error.remote || error);
    if (failure.code !== 'workspace-file/not-found') {
      summary.status = 'error';
      summary.error = failure;
    }
  }
  // The host EDA plugin maintains a versioned read-model projection with current
  // state, verdict and metrics. It is a projection (authoritative:false): merge it
  // for display and keep the classic index as the historical fallback.
  summary.readModel = {available: false, updatedAt: null, totals: null};
  try {
    const model = await readWholeJson(files, sessionId, absolutePath(workspaceRoot, CLIENT_STATE_PATH), signal);
    if (model && model.schemaVersion === 1 && model.projection === true) {
      const projected = Array.isArray(model.runs) ? model.runs : [];
      const byId = new Map(projected.filter(row => row && typeof row.id === 'string').map(row => [row.id, row]));
      const seen = new Set();
      summary.rows = summary.rows.map(row => {
        const live = byId.get(row.id);
        if (!live) return row;
        seen.add(row.id);
        return {...row, ...pickProjected(live)};
      });
      for (const live of projected) {
        if (!live || typeof live.id !== 'string' || seen.has(live.id)) continue;
        summary.rows.push({id: live.id, title: typeof live.title === 'string' && live.title ? live.title : live.id, ...pickProjected(live)});
      }
      summary.rows = newestFirstRuns(summary.rows);
      summary.indexed = summary.rows.length;
      summary.total = Number.isInteger(model.totals?.runs) ? model.totals.runs : summary.rows.length;
      summary.sessions = Array.isArray(model.sessions) ? model.sessions : [];
      summary.readModel = {available: true, updatedAt: typeof model.updatedAt === 'string' ? model.updatedAt : null, totals: model.totals || null};
    }
  } catch (error) {
    if (signal?.aborted) return summary;
    // A missing read-model is normal (classic-only checkout).
  }
  // The index is hand-maintained metadata; the run directories are the durable evidence
  // count the host EDA plugin itself uses (`eda_runs`). Directory listing is workspace
  // scoped, so it can be refused while absolute file reads still work; that is soft.
  if (typeof files.list === 'function' && !summary.readModel.available) {
    try {
      const listing = unwrap(await files.list(sessionId, runsDir, signal));
      if (Array.isArray(listing.entries)) summary.total = listing.entries.filter(entry => entry.type === 'directory').length;
    } catch (error) {
      if (signal?.aborted) return summary;
      summary.dirsError = failureOf(error.remote || error);
    }
  }
  return summary;
}
