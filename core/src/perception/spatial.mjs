// Liang-Barsky clipping also handles zero-width DBU paths.
export function clips([x, y], [u, v], [l, b, r, t]) {
  let lo = 0,
    hi = 1;
  for (const [p, q] of [
    [x - u, x - l],
    [u - x, r - x],
    [y - v, y - b],
    [v - y, t - y],
  ]) {
    if (!p && q < 0) return false;
    if (p < 0) lo = Math.max(lo, q / p);
    if (p > 0) hi = Math.min(hi, q / p);
  }
  return lo <= hi;
}
export function polygonHit(points, a, b) {
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const p = points[j],
      q = points[i];
    if (
      cross(a, b, p) * cross(a, b, q) <= 0 &&
      cross(p, q, a) * cross(p, q, b) <= 0 &&
      clips(a, b, [
        Math.min(p[0], q[0]),
        Math.min(p[1], q[1]),
        Math.max(p[0], q[0]),
        Math.max(p[1], q[1]),
      ])
    )
      return true;
    if (
      p[1] > a[1] !== q[1] > a[1] &&
      a[0] < ((q[0] - p[0]) * (a[1] - p[1])) / (q[1] - p[1]) + p[0]
    )
      inside = !inside;
  }
  return inside;
}
export function intersectsPolygon(points, [x, y, u, v]) {
  return (
    [
      [
        [x, y],
        [u, y],
      ],
      [
        [u, y],
        [u, v],
      ],
      [
        [u, v],
        [x, v],
      ],
      [
        [x, v],
        [x, y],
      ],
    ].some(([a, b]) => polygonHit(points, a, b)) ||
    points.some(([i, j]) => i >= x && i <= u && j >= y && j <= v)
  );
}
export function density(nodes, [l, b, r, t]) {
  const area = (r - l) * (t - b);
  if (area <= 0) return null;
  let total = 0,
    count = 0;
  for (const n of nodes) {
    if (n.kind !== 'instance' || !n.box || n.source !== 'OpenDB') continue;
    const [x, y, u, v] = n.box;
    const overlap =
      Math.max(0, Math.min(u, r) - Math.max(x, l)) * Math.max(0, Math.min(v, t) - Math.max(y, b));
    if (overlap) {
      total += overlap;
      count++;
    }
  }
  return count
    ? {count, areaDBU2: total, ratio: total / area, method: 'sum of clipped instance bounds'}
    : null;
}
