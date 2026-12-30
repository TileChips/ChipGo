import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {getDeletedSessionIds} from '../eda-session.js';
import {sameSessionId} from '../../../shared/session-id.cjs';
import {runMatchesSession} from './loader.mjs';
import {errorMessage} from '../bridge.js';

export function useWorkbenchRuns({loadData, scopeId, executionFeed}) {
  const [data, setData] = useState(() => {
    const cached = loadData.peek?.({sessionId: scopeId});
    return cached ? {status: 'ready', ...cached} : {status: 'loading'};
  });
  const initialRuns = useRef(data.runs);
  const execution = useSyncExternalStore(executionFeed.subscribe, executionFeed.getSnapshot);
  const [tick, setTick] = useState(0);
  const [runOverride, setRunOverride] = useState(null);
  const loadedSelection = useRef(null);
  const manual = useRef(false);
  const refresh = useCallback(() => setTick((value) => value + 1), []);
  const rescan = useCallback(() => {
    manual.current = true;
    refresh();
  }, [refresh]);
  useEffect(() => loadData.subscribe?.(refresh), [loadData, refresh]);
  useEffect(() => {
    const selectionKey = JSON.stringify([runOverride]);
    if (loadedSelection.current === selectionKey) {
      loadedSelection.current = null;
      return;
    }
    let alive = true;
    setData((current) =>
      current.status === 'loading' ? current : {...current, status: 'refreshing'},
    );
    const force=manual.current;
    manual.current=false;
    loadData({sessionId: scopeId, runId: runOverride || undefined},{refresh:force})
      .then((value) => {
        if (alive) setData({status: 'ready', ...value});
      })
      .catch((error) => {
        if (!alive) return;
        if (error?.code === 'WORKBENCH_SELECTION_CHANGED') {
          refresh();
          return;
        }
        setData((current) => ({...current, status: 'error', error: errorMessage(error)}));
      });
    return () => {
      alive = false;
    };
  }, [loadData, scopeId, tick, runOverride, refresh]);
  useEffect(() => {
    if (data.status !== 'ready' && data.status !== 'error') return;
    const active = data.runs?.rows?.some(
      (row) => !row.stale && (row.live || ['running', 'starting'].includes(row.state)),
    );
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

  const runs = data.runs || {status: 'loading'};
  const deleted = getDeletedSessionIds();
  const sessions = Array.isArray(data.sessions)
    ? data.sessions.filter((row) => !deleted.some((id) => sameSessionId(row.id, id)))
    : [];
  const allRuns = runs.status === 'ok' ? runs.rows || [] : [];
  const effectiveSessionId = data.sessionId || null;
  const sessionRuns = effectiveSessionId
    ? allRuns.filter((row) => runMatchesSession(row, effectiveSessionId))
    : [];
  const defaultRun = sessionRuns[0] || null;
  const run =
    (data.selectedRunId && sessionRuns.find((row) => row.id === data.selectedRunId)) || defaultRun;
  const currentRunId = runs.sessions?.find((row) =>
    sameSessionId(row.id, effectiveSessionId),
  )?.currentRunId;
  const conversationRun = sessionRuns.find((row) => row.id === currentRunId) || defaultRun;
  const cachedRuns = data.runs === initialRuns.current;
  const handoffRun = sameSessionId(execution.sessionId, scopeId) ? execution.run : null;
  const headerRun = !runOverride && (cachedRuns || !data.runs) ? (handoffRun ?? run) : run;
  useEffect(() => {
    if (effectiveSessionId && data.status === 'ready' && runs.status === 'ok')
      executionFeed.syncWorkbench(effectiveSessionId, conversationRun, cachedRuns);
  }, [executionFeed, effectiveSessionId, data.status, runs.status, conversationRun, cachedRuns]);
  return {
    data,
    setData,
    runs,
    sessions,
    sessionRuns,
    run,
    effectiveSessionId,
    headerRun,
    runOverride,
    setRunOverride,
    loadedSelection,
    refresh: rescan,
  };
}
