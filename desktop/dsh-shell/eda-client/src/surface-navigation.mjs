import {getActiveSession, getDeletedSessionIds, setActiveSession, subscribeActiveSession} from './eda-session.js';
import {visibleSessionCatalog} from './session-choices.mjs';
import {sameSessionId} from './session-id.mjs';

export const WORKBENCH_ID = 'eda-workbench';

export function createSurfaceNavigation(ctx) {
  const selection = ctx.uiWorkspace.selection;
  const panel = ctx.layout.panelInfo;
  const listeners = new Set();
  let snapshot = {view: 'chat', sessionId: null, title: ''};
  let headerStore = null;
  let offHeader;
  let previousSession = null;
  let previousPanel;
  let request = 0;
  let pendingSession;
  let openingWorkbench = false;
  let resetChat = false;

  function visibleSession(id) {
    if (!id) return null;
    return visibleSessionCatalog(ctx.sessions.list.getSnapshot(),
      ctx.workspaces.list.getSnapshot().archivedSessionIds || [], getDeletedSessionIds())
      .find(row => sameSessionId(row.id, id)) || null;
  }

  function header(sessionId) {
    if (panel.getSnapshot().activePanelId || !sameSessionId(selection?.getSnapshot().sessionId, sessionId)) return null;
    const host = ctx.slots.hostFace();
    const binding = host.scope('session')?.current.getSnapshot();
    const entry = ctx.slots.entriesOfSlot('conversation.session.header')[0];
    if (!entry || !sessionId || !sameSessionId(binding?.key, sessionId)) return null;
    const store = host.storeOf(entry, binding);
    return {store, select: view => entry.inject(binding.key, store.actions).selectView(view)};
  }

  function observe() {
    const panelId = panel.getSnapshot().activePanelId;
    const workbench = panelId === WORKBENCH_ID;
    if (panelId !== previousPanel) {
      previousPanel = panelId;
      if (pendingSession === undefined && !openingWorkbench) request++;
    }
    const selected = visibleSession(selection?.getSnapshot().sessionId);
    const row = workbench ? visibleSession(getActiveSession()) : selected;
    const sessionId = row?.id || null;
    const bound = workbench ? null : header(sessionId);
    if (headerStore !== bound?.store) {
      offHeader?.();
      headerStore = bound?.store;
      offHeader = headerStore?.subscribe(observe);
    }
    if (!workbench && sessionId !== previousSession) {
      previousSession = sessionId;
      if (pendingSession === undefined || (sessionId && !sameSessionId(pendingSession, sessionId))) {
        pendingSession = undefined;
        resetChat = !!sessionId;
        request++;
      }
    }
    if (!workbench && resetChat && bound) {
      resetChat = false;
      bound.select('chat');
    }
    const view = workbench ? 'workbench' : bound?.store.getSnapshot().view || 'chat';
    const title = row?.displayTitle || row?.title || '';
    if (view !== snapshot.view || sessionId !== snapshot.sessionId || title !== snapshot.title) {
      snapshot = {view, sessionId, title};
      for (const listener of listeners) listener();
    }
    if (!openingWorkbench && getActiveSession() !== sessionId) setActiveSession(sessionId);
  }

  function start() {
    const scope = ctx.slots.hostFace().scope('session')?.current;
    const stores = [selection, panel, ctx.sessions.list, ctx.workspaces.list, scope].filter(store => store?.subscribe);
    const off = stores.map(store => store.subscribe(observe));
    off.push(subscribeActiveSession(observe));
    observe();
    return () => { offHeader?.(); off.forEach(dispose => dispose()); };
  }

  function openWorkbench(sessionId = snapshot.sessionId) {
    const row = visibleSession(sessionId);
    if (sessionId && !row) throw Error('Session is not visible');
    request++;
    pendingSession = undefined;
    openingWorkbench = true;
    try {
      setActiveSession(row?.id || null);
      ctx.layout.selectPanel(WORKBENCH_ID);
    } finally {
      openingWorkbench = false;
    }
    observe();
    return true;
  }

  async function select(view, sessionId = snapshot.sessionId) {
    if (view === 'workbench') { openWorkbench(sessionId); return snapshot; }
    const row = visibleSession(sessionId);
    if (sessionId && !row) throw Error('Session is not visible');
    if (!row && view === 'trajectory') throw Error('Open a conversation before viewing its trajectory');
    const revision = ++request;
    pendingSession = row?.id || null;
    resetChat = false;
    try {
      if (!row) ctx.uiWorkspace.startSession();
      else if (panel.getSnapshot().activePanelId || !sameSessionId(selection?.getSnapshot().sessionId, row.id)) {
        ctx.uiWorkspace.openSession(row.id);
      }
      if (row) {
        const deadline = Date.now() + 12000;
        let bound;
        while (revision === request && Date.now() < deadline && !(bound = header(row.id))) {
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        if (revision !== request) throw Error('Navigation was superseded');
        if (!bound) throw Error('Conversation header is not ready');
        bound.select(view);
      }
      observe();
      return snapshot;
    } finally {
      if (revision === request) pendingSession = undefined;
    }
  }

  async function openToolCall(sessionId, callId,tab) {
    await select('trajectory', sessionId);
    const host = ctx.slots.hostFace();
    const binding = host.scope('session')?.current.getSnapshot();
    const entry = ctx.slots.entriesOfSlot('conversation.session')[0];
    if (!sameSessionId(binding?.key, sessionId) || !entry) throw Error('Conversation is no longer active');
    const store = host.storeOf(entry, binding);
    entry.inject(binding.key, store.actions).openView('trajectory', {kind:'tool-call',callId,tab});
  }

  return {start, openWorkbench, select, openToolCall, isHistoryLocationVisible:id=>!id || !!visibleSession(id), getSnapshot: () => snapshot, getRevision: () => request,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }};
}
