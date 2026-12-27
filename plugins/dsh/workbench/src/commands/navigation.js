import {sameSessionId} from '../../../shared/session-id.cjs';
import {focusWorkbenchCard} from './sections.js';
import {settleView} from '../presentation.js';
import {canonicalWorkbenchTab, workbenchTabs} from '../workbench-navigation.mjs';

export function workbenchNavigation({
  setTab,
  loadData,
  effectiveSessionId,
  loadedSelection,
  refresh,
  runOverride,
  setRunOverride,
  setData,
  setComparisonBaseline,
}) {
  return async (args, loaded, {revalidate = false} = {}) => {
    if (args.tab && !workbenchTabs.includes(canonicalWorkbenchTab(args.tab)))
      throw Error('Unknown workbench tab');
    // Tab-only navigation mirrors a human tab press. Explicit identities and
    // refresh still read fresh evidence and validate conversation ownership.
    if (!loaded && args.tab && !args.sessionId && !args.runId && !args.baselineRunId) {
      setTab(canonicalWorkbenchTab(args.tab));
      if (args.tab === 'delivery') {
        await settleView();
        focusWorkbenchCard(document.querySelector('[data-eda-acceptance]'));
      }
      return;
    }
    const next =
      loaded ||
      (await loadData({
        sessionId: args.sessionId || effectiveSessionId,
        runId: args.runId || undefined,
      }));
    if (args.sessionId && !sameSessionId(next.sessionId, args.sessionId))
      throw Error('Session is not visible');
    if (args.runId && next.selectedRunId !== args.runId)
      throw Error('Run is not owned by the selected session');
    if (
      args.baselineRunId &&
      !next.runs?.rows?.some(
        (row) => row.id === args.baselineRunId && sameSessionId(row.sessionId, next.sessionId),
      )
    )
      throw Error('Baseline is not owned by the selected session');
    // An unqualified warm entry follows the latest run after revalidation;
    // only an explicit run selection may pin a historical cached run.
    const nextRunOverride = revalidate && !args.runId ? null : next.selectedRunId;
    if (revalidate) {
      loadedSelection.current = null;
      refresh();
    } else if (runOverride !== nextRunOverride)
      loadedSelection.current = JSON.stringify([nextRunOverride]);
    setRunOverride(nextRunOverride);
    setData({status: 'ready', ...next});
    if (args.tab) setTab(canonicalWorkbenchTab(args.tab));
    if (args.baselineRunId) setComparisonBaseline(args.baselineRunId);
    if (args.tab === 'delivery') {
      await settleView();
      focusWorkbenchCard(document.querySelector('[data-eda-acceptance]'));
    }
  };
}
