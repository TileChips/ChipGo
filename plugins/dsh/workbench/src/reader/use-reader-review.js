import {useEffect} from 'react';

export function useReaderReview({
  viewport,
  setReviewBusy,
  report,
  current,
  pending,
  setCurrent,
  setReview,
  reviewBusy,
  review,
  read,
  active,
}) {
  const {adopt} = viewport;
  useEffect(() => {
    if (!active || !report.review) return;
    let alive = true;
    void report
      .review()
      .then((value) => {
        if (alive && value.status === 'ok')
          setReview((previous) => (previous?.text !== undefined ? previous : value));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [report, active]);
  const inspectReview = async () => {
    setReviewBusy(true);
    try {
      const result = await report.review({includeText: true});
      if (result.status === 'ok' && !result.hunks.some((hunk) => hunk.currentLine === current)) {
        const line = result.hunks[0]?.currentLine;
        if (line) {
          pending.current = {line};
          setCurrent(line);
        }
      }
      setReview(result);
      return {status: result.status, changeId: result.changeId, hunks: result.hunks};
    } finally {
      setReviewBusy(false);
    }
  };
  const decide = async (operation, hunkId) => {
    if (reviewBusy || !review?.changeId) return;
    setReviewBusy(true);
    try {
      const result = await report.review({operation, changeId: review.changeId, hunkId});
      setReview(await report.review({includeText: true}));
      if (operation === 'reject') adopt(await read({mode: 'document'}));
      return result;
    } finally {
      setReviewBusy(false);
    }
  };
  return {inspectReview, decide};
}
