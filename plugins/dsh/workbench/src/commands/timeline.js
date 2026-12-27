export async function openTimelineEvent(
  args,
  {tab, run, navigation, effectiveSessionId, openExecutionReport, openExecutionEvent},
) {
  if (tab !== 'flow') throw Error('Execution events are available in the flow page');
  const timeline = run?.executionTimeline;
  const event =
    timeline?.events?.find((item) => item.id === args.eventId) ??
    timeline?.untimedEvents?.find((item) => item.id === args.eventId);
  if (!event) throw Error('Unknown execution event for this run');
  if (args.destination === 'call') {
    if (!event.callId) throw Error('This event has no tool call');
    await navigation.openToolCall(effectiveSessionId, event.callId);
  } else if (args.destination === 'evidence') {
    if (!event.evidencePath) throw Error('This event has no linked report');
    await openExecutionReport(event);
  } else await openExecutionEvent(event);
  return {event};
}
