// Every arc must be witnessed by DEF connectivity or a common owning cell.
// Coordinates and proximity alone cannot establish the origin of a timing arc.
const DOMINANT_SHARE = 0.65;
const MIN_LOGIC_DEPTH = 4;
const DETOUR_RATIO = 1.5;

function links(graph, id, type) {
  return (graph.edges.get(id) ?? []).filter((e) => e.type === type).map((e) => e.to);
}

function arc(graph, from, to) {
  if (!Number.isFinite(to.incrementNs) || to.incrementNs < 0 || from.pin === to.pin) return;
  const left = 'pin:' + from.pin;
  const right = 'pin:' + to.pin;
  const owner = links(graph, left, 'on');
  const next = links(graph, right, 'on');
  if (owner.length !== 1 || next.length !== 1) return;
  const delayNs = to.incrementNs;
  if (owner[0] === next[0]) {
    const cell = graph.nodes.get(owner[0]);
    if (!cell) return;
    return {kind: 'cell', id: owner[0], delayNs, origins: (cell.origins ?? []).slice(0, 8)};
  }
  const nets = links(graph, left, 'connects');
  const targets = links(graph, right, 'connects');
  if (nets.length !== 1 || targets.length !== 1 || nets[0] !== targets[0]) return;
  const id = nets[0];
  const route = graph.routing[id];
  // The whole tree's length/span is not the detour of one branch on a fanout net.
  const terminals = links(graph, id, 'connects');
  const netLengthToSpan = Number.isFinite(route?.ratio) ? route.ratio : null;
  const pointToPoint =
    !graph.meta.truncated &&
    terminals.length === 2 &&
    terminals.includes(left) &&
    terminals.includes(right);
  return {
    kind: 'net',
    id,
    delayNs,
    detour: pointToPoint ? netLengthToSpan : null,
    netLengthToSpan,
    terminalCount: terminals.length,
  };
}

function recommendation(path, cellShare, cells, wires) {
  if (path.slack >= 0) return 'meets-timing';
  if (path.check === 'hold') return 'inspect-hold';
  if (path.check !== 'setup') return 'inspect-path';
  // Diagnostic thresholds, never permission to edit RTL or a verdict on causality.
  if (cellShare >= DOMINANT_SHARE) {
    return cells.length >= MIN_LOGIC_DEPTH && cells.some((c) => c.origins.length)
      ? 'inspect-rtl-depth'
      : 'inspect-cell-delay';
  }
  if (cellShare <= 1 - DOMINANT_SHARE) {
    return wires[0]?.detour >= DETOUR_RATIO
      ? 'inspect-routing-detour'
      : 'inspect-placement-and-loads';
  }
  return 'compare-logic-and-layout';
}

export function diagnosePath(graph, path) {
  const points = path.dataPoints;
  const missing = (reason) => ({strategy: 'inspect-path', reason});
  if (!Array.isArray(points) || points.length < 2 || points.length > 256)
    return missing('Incomplete OpenSTA data path');
  const arcs = [];
  for (let i = 1; i < points.length; i++) {
    const edge = arc(graph, points[i - 1], points[i]);
    if (!edge || edge.kind !== (i % 2 ? 'net' : 'cell'))
      return missing('Unresolved data arc at ' + points[i].pin);
    arcs.push(edge);
  }
  if (arcs.at(-1).kind !== 'net') return missing('Missing capture pin');
  const ordered = (kind) =>
    arcs.filter((e) => e.kind === kind).sort((a, b) => b.delayNs - a.delayNs);
  const cells = ordered('cell');
  const wires = ordered('net');
  const sum = (rows) => rows.reduce((total, e) => total + e.delayNs, 0);
  const cellNs = sum(cells);
  const netNs = sum(wires);
  if (!(cellNs + netNs > 0) || !Number.isFinite(cellNs + netNs))
    return missing('No measurable data delay');
  const cellShare = cellNs / (cellNs + netNs);
  return {
    strategy: recommendation(path, cellShare, cells, wires),
    cellNs,
    netNs,
    cellShare,
    netShare: netNs / (cellNs + netNs),
    logicDepth: cells.length,
    topCells: cells.slice(0, 3),
    topNets: wires.slice(0, 3),
  };
}
