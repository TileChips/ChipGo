// Native deletion of one DSH conversation (Session) directory.
//
// DSH keeps each Session under `<dshHome>/sessions/<projectKey>/<sessionId>/`.
// The host API only archives a Session (hides it), so the product deletes the
// durable directory itself and lets the official client drop the archived row.
//
// This module is deliberately pure Node (no Electron imports) and validates the
// id shape and containment before any recursive removal, so a malicious or stale
// renderer value can never escape the sessions root.
const fs = require('node:fs');
const path = require('node:path');

/** DSH emits both `session-<uuid>` and bare UUIDs for imported/orphan rows. */
const SESSION_ID_PATTERN = /^(?:session-)?[A-Za-z0-9][A-Za-z0-9._-]{7,119}$/;
const RETRYABLE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

function failure(code, message, extra = {}) {
  return {ok: false, code, message, ...extra};
}

function sessionIdentity(value) {
  return String(value || '').replace(/^session-/i, '').toLowerCase();
}

/** Resolve the sessions root; a missing directory is a clean "not found", not a throw. */
function sessionsRoot(dshHome) {
  if (typeof dshHome !== 'string' || !path.isAbsolute(dshHome)) {
    return {error: failure('invalid-dsh-home', '会话根目录无效')};
  }
  const root = path.join(dshHome, 'sessions');
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch {
    return {error: failure('sessions-root-missing', '会话目录不存在')};
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return {error: failure('sessions-root-invalid', '会话目录不是普通目录')};
  }
  return {root: fs.realpathSync(root)};
}

/**
 * Find the one durable directory owned by this Session id.
 *
 * DSH normally stores `<root>/<projectKey>/<sessionId>`, but a no-cwd session can
 * sit directly at `<root>/<sessionId>`. Both shapes are accepted; anything else
 * (nested deeper, symlinked, ambiguous duplicate) rejects.
 */
function locateSession(root, sessionId) {
  let entries;
  try {
    entries = fs.readdirSync(root, {withFileTypes: true});
  } catch {
    return {error: failure('sessions-root-unreadable', '无法读取会话目录')};
  }
  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (sessionIdentity(entry.name) === sessionIdentity(sessionId)) {
      matches.push(path.join(root, entry.name));
      continue;
    }
    let children;
    try { children = fs.readdirSync(path.join(root, entry.name), {withFileTypes: true}); } catch { continue; }
    for (const child of children) {
      if (!child.isDirectory() || child.isSymbolicLink() || sessionIdentity(child.name) !== sessionIdentity(sessionId)) continue;
      const candidate = path.join(root, entry.name, child.name);
      const relative = path.relative(root, candidate);
      const parts = relative.split(path.sep);
      if (parts.length !== 2 || parts.some(part => part === '' || part === '..' || part === '.')) continue;
      matches.push(candidate);
    }
  }
  if (matches.length === 0) return {error: failure('session-not-found', '未找到该对话的本地记录')};
  if (matches.length > 1) return {error: failure('session-ambiguous', '该对话在磁盘上出现多次，已取消删除')};
  return {target: matches[0]};
}

/** Remove stale catalog/cache references after the durable log is gone. */
function purgeSessionReferences(dshHome, sessionId) {
  const identity = sessionIdentity(sessionId);
  const cacheFile = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  const candidates = new Set([cacheFile]);
  try {
    const cacheDir = path.dirname(cacheFile);
    for (const name of fs.readdirSync(cacheDir)) {
      if (sessionIdentity(name.replace(/\.json$/i, '')) === identity) candidates.add(path.join(cacheDir, name));
    }
  } catch {}
  for (const file of candidates) {
    try { fs.rmSync(file, {force: true}); } catch {}
  }
  const workspaceFile = path.join(dshHome, 'storages', 'workspace.json');
  try {
    const data = JSON.parse(fs.readFileSync(workspaceFile, 'utf8'));
    const same = value => sessionIdentity(value) === identity;
    if (Array.isArray(data.global?.archivedSessionIds)) data.global.archivedSessionIds = data.global.archivedSessionIds.filter(value => !same(value));
    if (Array.isArray(data.global?.pinnedSessionIds)) data.global.pinnedSessionIds = data.global.pinnedSessionIds.filter(value => !same(value));
    for (const row of Object.values(data.tables?.workspaces || {})) {
      if (Array.isArray(row.sessionIds)) row.sessionIds = row.sessionIds.filter(value => !same(value));
    }
    const temporary = `${workspaceFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(temporary, workspaceFile);
  } catch {}
}

/** Persist a tombstone that survives Host/session-list caches and restarts. */
function markDeletedSession(dshHome, sessionId) {
  const value = String(sessionId || '').trim();
  if (!value) return;
  const directory = path.join(dshHome, 'eda-agent-api', 'deleted-sessions');
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = path.join(directory, value + '.json');
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({deletedAt: new Date().toISOString(), sessionId: value}) + '\n', {mode: 0o600});
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    // Windows does not replace an existing destination atomically. A second
    // caller (the queued API worker) may be persisting the same tombstone.
    if (!['EEXIST', 'EPERM', 'EACCES'].includes(error?.code)) throw error;
    try { fs.rmSync(file, {force: true}); } catch {}
    fs.renameSync(temporary, file);
  }
}

/**
 * Resolve the one durable directory owned by this Session id.
 * Shared with the trajectory exporter, so both features validate identically.
 * @param {string} dshHome - DSH home directory.
 * @param {string} sessionId - Session identity.
 * @returns {{ok: true, dir: string, root: string} | {ok: false, code: string, message: string}}
 */
function locateSessionDirectory(dshHome, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (!SESSION_ID_PATTERN.test(id)) return failure('invalid-session-id', '对话 ID 无效');
  const rootResult = sessionsRoot(dshHome);
  if (rootResult.error) return rootResult.error;
  const located = locateSession(rootResult.root, id);
  if (located.error) return located.error;
  return {ok: true, dir: located.target, root: rootResult.root};
}

/**
 * Permanently remove one Session directory.
 * @param {{dshHome: string, sessionId: string}} input - DSH home and the Session to delete.
 * @returns {{ok: true, removedSessionId: string, removed: 1} | {ok: false, code: string, message: string, retryable?: boolean}}
 */
function deleteSession({dshHome, sessionId, workspace} = {}) {
  const located = locateSessionDirectory(dshHome, sessionId);
  if (!located.ok && (!workspace || !['session-not-found','sessions-root-missing'].includes(located.code))) return located;
  let removedEvidencePaths = [];
  try {
    if (workspace) {
      removedEvidencePaths = require('../../plugins/dsh/agent/src/session-cleanup.cjs').purgeSessionEvidence(workspace,[sessionId],true).paths;
    }
    if (located.ok) fs.rmSync(located.dir, {recursive: true, force: true, maxRetries:4, retryDelay:100});
  } catch (error) {
    return failure(error.code === 'EDA_RUN_ACTIVE' ? 'eda-run-active' : 'session-cleanup-failed',
      `无法删除对话或其产物 / Unable to delete conversation or its artifacts: ${error?.message || error}`, {
      retryable: RETRYABLE_CODES.has(error?.code),
    });
  }
  if (located.ok && fs.existsSync(located.dir)) {
    return failure('session-busy', '对话文件仍被占用，请重启应用后重试', {retryable: true});
  }
  purgeSessionReferences(dshHome, sessionId);
  // Keep a durable tombstone after the directory is gone. The official Host can
  // retain an in-memory session list until its next refresh; the tombstone lets
  // every projection filter that stale row immediately and across restarts.
  try { markDeletedSession(dshHome, sessionId); } catch (error) {
    return failure('delete-tombstone-failed', `无法保存删除记录 / Unable to persist deletion: ${error.message}`);
  }
  return {ok: true, removedSessionId: sessionId, removed: located.ok ? 1 : 0, ...(workspace ? {removedEvidencePaths} : {})};
}

/** Existing registered sessions that the startup UI may safely reopen. */
function startupSessionIds(dshHome) {
  try {
    const registry=JSON.parse(fs.readFileSync(path.join(dshHome,'storages','workspace.json'),'utf8'));
    const archived=new Set((registry.global?.archivedSessionIds||[]).map(sessionIdentity));
    const deleted=new Set();
    try {for(const name of fs.readdirSync(path.join(dshHome,'eda-agent-api','deleted-sessions')))if(name.endsWith('.json'))deleted.add(sessionIdentity(name.slice(0,-5)));} catch {}
    const ids=[];
    const seen=new Set();
    for(const workspaceId of registry.global?.workspaceIds||Object.keys(registry.tables?.workspaces||{})){
      const row=registry.tables?.workspaces?.[workspaceId];
      for(const id of row?.sessionIds||[]){
        const key=sessionIdentity(id);
        if(seen.has(key)||archived.has(key)||deleted.has(key)||!locateSessionDirectory(dshHome,id).ok)continue;
        seen.add(key);ids.push(id);
      }
    }
    return ids;
  } catch {return [];}
}

module.exports = {SESSION_ID_PATTERN, sessionIdentity, locateSessionDirectory, deleteSession, purgeSessionReferences, markDeletedSession, startupSessionIds};
