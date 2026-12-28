import {getActiveSession, getDeletedSessionIds, setActiveSession, subscribeActiveSession} from './eda-session.js';
import {visibleSessionCatalog} from './session-choices.mjs';
import {sameSessionId} from '../../shared/session-id.cjs';

export const WORKBENCH_ID = 'eda-workbench';
const navigationTimeoutMs = 12000;

export function createSurfaceNavigation(ctx) {
  const selection = ctx.uiWorkspace.selection;
  const panel = ctx.layout.panelInfo;
  const workspaceText = ctx.locale.bind('workspace');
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

  // The workbench can mount before the first Host catalog arrives. A pending
  // snapshot is not an empty profile, and archived entries must stay hidden.
  async function resolveSessionId(id) {
    const stores = [ctx.sessions.list, ctx.workspaces.list];
    const pending = () => stores.some(store => store.getSnapshot().phase === 'pending');
    if (pending()) {
      await new Promise((resolve, reject) => {
        const off = [];
        const finish = error => {
          clearTimeout(timer);
          for (const stop of off) stop();
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => finish(Error('Session catalog is not ready')), navigationTimeoutMs);
        const check = () => { if (!pending()) finish(); };
        for (const store of stores) off.push(store.subscribe(check));
        check();
      });
    }
    // A Host session/create reply can precede its live event in this renderer.
    // Reconcile missing identities once, never opening a session to discover it.
    const catalog = ctx.sessions.list.getSnapshot();
    if (!Object.keys(catalog.byId || {}).some(key => sameSessionId(key, id))) {
      await ctx.sessions.refresh();
    }
    const row = visibleSession(id);
    if (!row) throw Error('Session is not visible');
    return row.id;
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
    const selectedId = selection?.getSnapshot().sessionId;
    const selected = visibleSession(selectedId);
    const row = workbench ? visibleSession(getActiveSession()) : selected;
    const sessionId = row?.id || null;
    const bound = workbench ? null : header(sessionId);
    if (headerStore !== bound?.store) {
      offHeader?.();
      headerStore = bound?.store;
      offHeader = headerStore?.subscribe(observe);
    }
    // Remember the restored selection during bootstrap without publishing it
    // as visible. Hydrating that same row must not supersede a navigation.
    const identity = ctx.sessions.list.getSnapshot().phase === 'pending' ? selectedId ?? null : sessionId;
    if (!workbench && identity !== previousSession && !sameSessionId(identity, previousSession)) {
      previousSession = identity;
      if (pendingSession === undefined || (identity && !sameSessionId(pendingSession, identity))) {
        pendingSession = undefined;
        resetChat = !!identity;
        request++;
      }
    }
    if (!workbench && resetChat && bound) {
      resetChat = false;
      bound.select('chat');
    }
    const view = workbench ? 'workbench' : bound?.store.getSnapshot().view || 'chat';
    // Use the sidebar's session labels. A blank session's displayTitle can
    // contain the working directory, which is not its conversation title.
    const title = !row ? '' : row.blank ? workspaceText('session.new')
      : row.title?.trim() || workspaceText('session.untitled');
    if (view !== snapshot.view || sessionId !== snapshot.sessionId || title !== snapshot.title) {
      snapshot = {view, sessionId, title};
      for (const listener of listeners) listener();
    }
    if (!openingWorkbench && getActiveSession() !== sessionId) setActiveSession(sessionId);
  }

  function start() {
    const scope = ctx.slots.hostFace().scope('session')?.current;
    const stores = [selection, panel, ctx.sessions.list, ctx.workspaces.list, ctx.locale, scope].filter(store => store?.subscribe);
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
        const deadline = Date.now() + navigationTimeoutMs;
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

  return {start, openWorkbench, select, openToolCall, resolveSessionId, isHistoryLocationVisible:id=>!id || !!visibleSession(id), getSnapshot: () => snapshot, getRevision: () => request,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }};
}
