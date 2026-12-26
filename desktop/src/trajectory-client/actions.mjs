function useTrajectoryAction(ref, action) {
  (0, react.useLayoutEffect)(() => {
    const node = ref.current;
    if (!node) return;
    const invoke = event => {
      event.detail.result = Promise.resolve().then(() => action(event.detail.args));
    };
    node.addEventListener('chipgo-trajectory-action', invoke);
    return () => node.removeEventListener('chipgo-trajectory-action', invoke);
  });
}

function trajectoryTimelineAction(args, {model, mode, range, domainStart, domainDuration, onRangeChange, setViewport}) {
  if (args.action === 'state') return {
    mode, range, bounds: model ? {start:model.start, end:model.end} : null,
    viewport: model ? {start:domainStart, end:domainStart+domainDuration} : null,
    records: model?.spans.slice(0,1000).map(({index,kind,start,end,callId})=>({index,kind,start,end,callId})) ?? [],
    truncated: (model?.spans.length ?? 0)>1000,
  };
  const next = args.range;
  if (next && (!model || next.start < model.start || next.end > model.end || next.start >= next.end))
    throw Error('Range must be within the loaded trajectory domain');
  if (args.action === 'range') onRangeChange(next);
  else setViewport(next);
  return {range:next};
}
