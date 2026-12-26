import {sameSessionId} from './session-id.mjs';

// Evidence directories outlive conversations. Only the official current-profile
// catalog may make a conversation selectable; evidence is metadata, not identity.
export function visibleSessionCatalog(catalog, archivedSessionIds = [], deletedSessionIds = []) {
  const key = value => String(value || '').replace(/^session-/, '').toLowerCase();
  const archived = new Set(archivedSessionIds.map(key));
  const deleted = new Set(deletedSessionIds.map(key));
  return Object.values(catalog?.byId || {}).filter((row) => {
    if (!row?.id || archived.has(key(row.id)) || deleted.has(key(row.id))) return false;
    return row.deleted !== true && row.removed !== true && row.archived !== true && row.hidden !== true
      && row.status !== 'deleted' && row.lifecycle !== 'deleted';
  });
}

export function workbenchSessionChoices(projected, catalog, archivedSessionIds = [], selectedId, deletedSessionIds = []) {
  const visibleRows = visibleSessionCatalog(catalog, archivedSessionIds, deletedSessionIds);
  const visible = new Map(visibleRows.map((row) => [row.id, row]));
  const visibleByIdentity = new Map(visibleRows.map((row) => [String(row.id).replace(/^session-/, '').toLowerCase(), row]));
  const choices = new Map();
  for (const row of projected || []) {
    const current = visible.get(row.id) || visibleByIdentity.get(String(row.id || '').replace(/^session-/, '').toLowerCase());
    if (!current) continue;
    choices.set(current.id, {
      ...row,
      id: current.id,
      cwd: current.cwd || row.cwd,
      title: current.title || current.displayTitle || row.title,
    });
  }
  // The official catalog is the source of truth for selectable conversations.
  // A new conversation may not have an EDA runtime directory or a refreshed
  // read-model row yet, but it must still appear in the workbench. Retained
  // evidence never creates a phantom choice because only visible catalog rows
  // are considered here.
  for (const current of visible.values()) {
    if (choices.has(current.id)) continue;
    choices.set(current.id, {
      id: current.id,
      cwd: current.cwd,
      title: current.title || current.displayTitle || current.id,
    });
  }
  return [...choices.values()];
}

export function chooseVisibleSession(catalog, archived, requested, active, deletedSessionIds = []) {
  const visible = visibleSessionCatalog(catalog, archived, deletedSessionIds);
  for (const id of [requested, active]) {
    const match = visible.find(row => row.id === id || sameSessionId(row.id, id));
    if (match) return match.id;
  }
  return visible[0]?.id || null;
}
