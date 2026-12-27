import {sessionIdentity} from '../../shared/session-id.cjs';
// Cross-surface EDA session selection.
//
// The official client has session-scoped slots (composer dock, right tab, header)
// and root-scoped pages (`main`). The EDA workbench is a root-scoped page, so the
// session-scoped contributions publish the session they are rendering here and the
// workbench page reads the latest one. This is presentation state only; it grants
// no authority and never becomes durable host state.

let activeSessionId = null;
const listeners = new Set();
const projectPaths = new Map();
const DELETED_SESSIONS_STORAGE_KEY = 'eda-client:deleted-sessions';

function loadDeletedSessionIds() {
  try {
    const value = JSON.parse(localStorage.getItem(DELETED_SESSIONS_STORAGE_KEY) || '[]');
    return new Set(Array.isArray(value) ? value.filter(item => typeof item === 'string' && item !== '') : []);
  } catch {
    return new Set();
  }
}

const deletedSessionIds = loadDeletedSessionIds();

function projectKey(sessionId) {
  return `eda-session-project:${sessionId}`;
}

/** Publish the session currently visible in an EDA surface. */
export function setActiveSession(sessionId) {
  if ((sessionId !== null && (typeof sessionId !== 'string' || sessionId === '')) || sessionId === activeSessionId) return;
  activeSessionId = sessionId;
  for (const listener of listeners) listener();
}

/** Latest published session id, or null before any EDA surface rendered. */
export function getActiveSession() {
  return activeSessionId;
}

/** Mark a session deleted in the current renderer before the Host catalog catches up. */
export function markDeletedSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return;
  const key = sessionIdentity(sessionId);
  if (deletedSessionIds.has(key)) return;
  deletedSessionIds.add(key);
  try { localStorage.setItem(DELETED_SESSIONS_STORAGE_KEY, JSON.stringify([...deletedSessionIds])); } catch {}
  for (const listener of listeners) listener();
}

/** Return renderer-local deletion tombstones for workbench projections. */
export function getDeletedSessionIds() {
  return [...deletedSessionIds];
}

/** Remember the design directory chosen for a conversation's EDA task. */
export function setSessionProject(sessionId, projectPath) {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof projectPath !== 'string' || projectPath === '') return;
  projectPaths.set(sessionId, projectPath);
  try { localStorage.setItem(projectKey(sessionId), projectPath); } catch {}
}

/** Read the last design directory selected for a conversation in this profile. */
export function getSessionProject(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return '';
  if (projectPaths.has(sessionId)) return projectPaths.get(sessionId);
  try {
    const value = localStorage.getItem(projectKey(sessionId));
    if (value) {
      projectPaths.set(sessionId, value);
      return value;
    }
  } catch {}
  return '';
}

/** Subscribe to changes of the published session id. */
export function subscribeActiveSession(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
