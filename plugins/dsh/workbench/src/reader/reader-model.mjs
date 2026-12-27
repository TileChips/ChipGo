// Map virtual rows back to evidence lines without materializing a whole file.
export const CHUNK = 160;
export const MAX_VIEW = 500000;

function visibleSegments(total, folded) {
  let from = 1,
    index = 0;
  const intervals = [];
  for (const [line, last] of Object.entries(folded)) {
    const end = Number(line);
    if (end < from) continue;
    intervals.push({from, index, count: end - from + 1});
    index += end - from + 1;
    from = last + 1;
  }
  if (from <= total) intervals.push({from, index, count: total - from + 1});
  return {intervals, count: intervals.length ? intervals.at(-1).index + intervals.at(-1).count : 0};
}
function floorItem(items, value, key) {
  let lo = 0,
    hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid][key] <= value) lo = mid + 1;
    else hi = mid;
  }
  return items[lo - 1];
}

export function lineIndex(lineCount, folded, hits) {
  const filtered = Boolean(hits);
  const segments = visibleSegments(lineCount, folded);
  const count = filtered ? hits.total : segments.count;
  const lineAt = (index) => {
    if (filtered) return hits.marks[index]?.line;
    const part = floorItem(segments.intervals, index, 'index');
    return part ? part.from + index - part.index : null;
  };
  const indexAt = (line) => {
    if (filtered) return hits.marks.findIndex((item) => item.line === line);
    const part = floorItem(segments.intervals, line, 'from');
    return part ? part.index + Math.min(line - part.from, part.count - 1) : -1;
  };
  return {count, lineAt, indexAt};
}

export function overviewMarks(meta, hits) {
  const bins = new Map();
  const entries = [
    ...(meta?.diagnostics ?? []),
    ...(hits?.marks ?? []).map((hit) => ({...hit, severity: 'match'})),
  ];
  for (const item of entries) {
    const position = Math.min(99.4, ((item.line - 1) / Math.max(1, meta?.total - 1)) * 99.4);
    const key = `${item.severity}:${Math.round(position * 2)}`;
    if (!bins.has(key)) bins.set(key, {...item, position});
  }
  return [...bins.values()];
}

export async function matchTarget(hits, match, direction, lookup) {
  if (!hits?.marks.length) return null;
  if (hits.marksLimited) {
    const targetOccurrence = match
      ? (match.index + direction + hits.occurrences) % hits.occurrences
      : direction > 0
        ? 0
        : hits.occurrences - 1;
    const row = hits.marks.find(
      (item) => targetOccurrence >= item.index && targetOccurrence < item.index + item.count,
    );
    if (!row) return lookup(targetOccurrence);
    return {
      line: row.line,
      index: targetOccurrence,
      within: targetOccurrence - row.index,
      rowIndex: hits.marks.indexOf(row),
      positions: row.positions,
    };
  }
  const rows = hits.marks,
    index = rows.findIndex((row) => row.line === match?.line),
    row = rows[index];
  let within = (match?.within ?? 0) + direction,
    target = row;
  if (!row || within < 0 || within >= row.count) {
    const at =
      index < 0
        ? direction > 0
          ? 0
          : rows.length - 1
        : (index + direction + rows.length) % rows.length;
    target = rows[at];
    within = direction > 0 ? 0 : target.count - 1;
  }
  return {line: target.line, index: target.index + within, within};
}
