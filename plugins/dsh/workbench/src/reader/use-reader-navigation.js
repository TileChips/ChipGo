import React, {useLayoutEffect} from 'react';
import {MAX_VIEW} from './reader-model.mjs';

export function useReaderNavigation({
  viewport,
  setFollowing,
  pending,
  setCurrent,
  setFilter,
  folded,
  setFolded,
  setBatch,
  active,
  following,
  scroll,
  lastPosition,
}) {
  const {meta, indexAt, section, virtual, filtered, start, lineCount, count} = viewport;
  const reveal = (line, normal = false) => {
    setFollowing(false);
    pending.current = {line, normal};
    setCurrent(line);
    if (normal) setFilter(false);
    const covering = Object.entries(folded).filter(([a, b]) => Number(a) < line && line <= b);
    if (covering.length)
      setFolded((previous) =>
        Object.fromEntries(
          Object.entries(previous).filter(([a, b]) => !(Number(a) < line && line <= b)),
        ),
      );
    const index = indexAt(line);
    if (index >= 0 && Math.floor(index / MAX_VIEW) !== section)
      setBatch(Math.floor(index / MAX_VIEW));
    else if (index >= 0 && virtual.scrollElement && !covering.length && !(normal && filtered)) {
      virtual.scrollToIndex(index - start, {align: 'center'});
      pending.current = null;
    }
  };
  useLayoutEffect(() => {
    if (!active || following || !pending.current || !virtual.scrollElement) return;
    const {line, normal} = pending.current;
    if (normal && filtered) return;
    const index = indexAt(line);
    if (index < 0) return;
    if (Math.floor(index / MAX_VIEW) !== section) {
      setBatch(Math.floor(index / MAX_VIEW));
      return;
    }
    virtual.scrollToIndex(index - start, {align: 'center'});
    pending.current = null;
  });
  useLayoutEffect(() => {
    if (!active || following) return;
    const element = scroll.current;
    if (!element) return;
    let previousHeight = element.clientHeight;
    const resize = new ResizeObserver(() => {
      const height = element.clientHeight;
      if (height && height !== previousHeight && !pending.current) {
        const index = indexAt(lastPosition.current);
        if (index >= start && index < start + MAX_VIEW)
          virtual.scrollToIndex(index - start, {align: 'center'});
      }
      previousHeight = height;
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, [active, following, start, filtered, folded, meta?.revision]);
  // Pin the scrollport to the rendered end, including changes in measured row
  // height after a wrapped line loads and changes in available sidebar height.
  useLayoutEffect(() => {
    if (!active || !following || !scroll.current) return;
    pending.current = null;
    setCurrent(Math.max(1, lineCount));
    const lastSection = Math.floor(Math.max(0, count - 1) / MAX_VIEW);
    if (section !== lastSection) {
      setBatch(lastSection);
      return;
    }
    const el = scroll.current;
    const pin = () => {
      el.scrollTop = el.scrollHeight;
    };
    pin();
    const resize = new ResizeObserver(pin);
    resize.observe(el);
    resize.observe(el.querySelector('[data-eda-report-text]'));
    return () => resize.disconnect();
  }, [active, following, lineCount, count, section]);
  return reveal;
}
