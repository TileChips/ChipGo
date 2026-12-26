// This function is embedded in the pinned trajectory bundle by the client build.
export function handleTimelineKey(event, {
  cursor, model, selectedIndex, draft, range, domainStart, domainDuration,
  fullDuration, minimumDuration, setDraft, setCursor, setViewport, onRangeChange, onRecordSelect,
}) {
  if (event.target !== event.currentTarget || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const {key, shiftKey} = event;
  const move = ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key);
  const activate = key === 'Enter' || key === ' ';
  const zoom = ['+', '=', '-', '0'].includes(key);
  const pan = key === 'PageUp' || key === 'PageDown';
  const cancel = key === 'Escape' && (cursor.anchor !== null || range !== null);
  if (!move && !activate && !zoom && !pan && !cancel) return;
  event.preventDefault();
  event.stopPropagation();
  if (cancel) {
    if (cursor.anchor !== null) {
      cursor.anchor = null;
      setDraft(null);
    } else {
      onRangeChange(null);
    }
    return;
  }

  const spans = model.spans;
  const domainEnd = domainStart + domainDuration;
  const visible = span => span.end > domainStart && span.start < domainEnd;
  const current = spans.findIndex(span => span.index === (cursor.index ?? selectedIndex));
  const firstVisible = spans.findIndex(visible);
  const lastVisible = spans.findLastIndex(visible);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const updateViewport = (start, duration) => {
    const bounded = clamp(start, model.start, Math.max(model.start, model.end - duration));
    setViewport(duration >= fullDuration ? null : {start: bounded, end: bounded + duration});
  };
  if (pan) {
    updateViewport(domainStart + (key === 'PageUp' ? -0.75 : 0.75) * domainDuration, domainDuration);
    return;
  }
  if (zoom) {
    if (key === '0') {
      setViewport(null);
      return;
    }
    const duration = clamp(domainDuration * (key === '-' ? 1.25 : 0.8), Math.min(minimumDuration, fullDuration), fullDuration);
    const span = spans[current];
    const fraction = span && visible(span) ? clamp(((span.start + span.end) / 2 - domainStart) / domainDuration, 0, 1) : 0.5;
    updateViewport(domainStart + fraction * (domainDuration - duration), duration);
    return;
  }
  if (activate && cursor.anchor !== null && draft !== null) {
    cursor.anchor = null;
    setDraft(null);
    onRangeChange(draft);
    return;
  }

  const fallback = key === 'ArrowLeft' ? lastVisible : firstVisible;
  const start = current < 0 ? Math.max(0, fallback) : current;
  const step = current < 0 && !shiftKey ? 0 : key === 'ArrowLeft' ? -1 : 1;
  const next = key === 'Home' ? 0 : key === 'End' ? spans.length - 1
    : move ? clamp(start + step, 0, spans.length - 1) : start;
  const span = spans[next];
  if (!span) return;
  cursor.index = span.index;
  setCursor(span.index);
  if (!visible(span)) {
    updateViewport(span.start < domainStart ? span.start : span.end - domainDuration, domainDuration);
  }
  if (activate) {
    onRangeChange(null);
    onRecordSelect?.(span.index);
    return;
  }
  if (shiftKey) {
    const anchor = spans.find(item => item.index === cursor.anchor) ?? spans[start];
    cursor.anchor = anchor.index;
    const anchorTime = (anchor.start + anchor.end) / 2;
    const spanTime = (span.start + span.end) / 2;
    setDraft({start: Math.min(anchorTime, spanTime), end: Math.max(anchorTime, spanTime)});
  } else if (cursor.anchor !== null) {
    cursor.anchor = null;
    setDraft(null);
  }
}
