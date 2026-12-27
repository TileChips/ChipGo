import {useEffect} from 'react';
import {errorMessage} from '../bridge.js';

export function useReaderDocument({
  viewport,
  setRange,
  saved,
  setCurrent,
  fieldLine,
  setReview,
  setPanel,
  setMenu,
  setWatch,
  setFollowing,
  setFolded,
  previousScroll,
  autoStarted,
  read,
  pending,
  report,
  setNotice,
  active,
  autoFollow,
  watch,
}) {
  const {meta, revision, adopt} = viewport;
  useEffect(() => {
    let alive = true;
    adopt(null);
    setRange(saved?.range ?? null);
    setCurrent(saved?.line ?? fieldLine ?? 1);
    setReview(null);
    setPanel(null);
    setMenu(null);
    setWatch(false);
    setFollowing(false);
    setFolded({});
    previousScroll.current = null;
    autoStarted.current = null;
    void read({mode: 'document'})
      .then(async (next) => {
        if (!alive) return;
        const line = saved?.line ?? saved?.range?.[0] ?? fieldLine;
        if (line) pending.current = {line};
        adopt(next);
        if (!line && report.anchor) {
          const result = await read({mode: 'search', anchor: report.anchor});
          if (alive && result.anchorLine) {
            pending.current = {line: result.anchorLine};
            setCurrent(result.anchorLine);
          }
        }
      })
      .catch((error) => {
        if (alive) setNotice({error: true, text: errorMessage(error)});
      });
    return () => {
      alive = false;
    };
  }, [report]);
  useEffect(() => {
    if (!active || !autoFollow || !meta || autoStarted.current === report) return;
    autoStarted.current = report;
    setWatch(true);
    if (
      saved?.following === false ||
      (saved?.following !== true && (report.anchor || saved?.range || fieldLine))
    )
      return;
    setFollowing(true);
  }, [active && autoFollow, Boolean(meta), report]);
  useEffect(() => {
    if (!watch || !active || !meta) return;
    let alive = true,
      busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const signal = await read({mode: 'watch'});
        if (!alive || signal.revision === revision.current) return;
        const next = await read({mode: 'document'});
        if (!alive) return;
        adopt(next);
      } catch (error) {
        if (alive) setNotice({error: true, text: errorMessage(error)});
      } finally {
        busy = false;
      }
    }, 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [watch, active, Boolean(meta), report]);
}
