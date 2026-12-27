import * as optionalBridge from '../bridge.js';
import {markerIssueLocation, timingIssueEvidence} from '../physical-locations.mjs';

export async function layoutCommand(
  args,
  {layoutInspection, showLayout, tab, issues, run, openLayoutWindow},
) {
  switch (args.action) {
    case 'layout-load-checkpoint':
      await layoutInspection.loadCheckpoint();
      return {loaded: true};
    case 'layout-open':
      return showLayout();
    case 'layout-focus':
      return showLayout(
        args.kind,
        ['marker', 'path'].includes(args.kind) ? args.index : args.value,
      );
    case 'issue-locate': {
      const issue = tab === 'issues' && issues.find((row) => row.id === args.issueId);
      const location =
        issue &&
        (['setup', 'hold'].includes(issue.id)
          ? timingIssueEvidence(run, issue.id, issue.metric).locate
          : markerIssueLocation(run?.engineering?.markers, issue));
      if (!location || !layoutInspection.available)
        throw Error('Issue has no available layout location');
      return showLayout(location.kind, location.value);
    }
    case 'layout-layer':
      layoutInspection.setLayer(args.value, args.visible);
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
    default:
      throw Error('Unknown layout action');
  }
}
