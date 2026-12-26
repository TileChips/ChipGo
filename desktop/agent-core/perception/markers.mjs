import {polygonHit} from './spatial.mjs';
// Use the GDS marker excerpt and final DEF centerlines. Ambiguous geometry is
// explicit; never infer a unique net solely from proximity to an input pin.
export function markers(xml, def) {
  const rows = [];
  const dbu = Number(/^UNITS DISTANCE MICRONS (\d+)/m.exec(def)?.[1]);
  if (!dbu) return rows;
  for (const [item] of xml.matchAll(/<item>[\s\S]*?<\/item>/g)) {
    const category = /<category>([^<]+)<\/category>/.exec(item)?.[1];
    const polygon = /polygon:\s*\(([^<)]+)\)/.exec(item)?.[1];
    if (!category || !polygon) continue;
    const layer = /METAL(\d+)/i.exec(category)?.[1];
    const points = polygon.split(';').map((p) => p.split(',').map((x) => Number(x) * dbu));
    if (!points.every((p) => p.length === 2 && p.every(Number.isFinite))) continue;
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    rows.push({
      id: 'marker:' + rows.length,
      kind: 'marker',
      name: category,
      layer: layer ? 'metal' + layer : null,
      box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round),
      polygon: points,
      nets: [],
      source: 'KLayout+DEF',
    });
  }
  let inNets = false,
    net;
  for (const raw of def.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('NETS ')) inNets = true;
    if (line === 'END NETS') break;
    if (!inNets) continue;
    if (line.startsWith('- ')) net = line.split(/\s+/)[1];
    if (!net) continue;
    for (const [, layer, body] of line.matchAll(/(?:ROUTED|NEW)\s+(\S+)(.*?)(?=NEW|\+|;|$)/g)) {
      let last;
      for (const [, x, y] of body.matchAll(/\(\s*(-?\d+|\*)\s+(-?\d+|\*)(?:\s+-?\d+)?\s*\)/g)) {
        if (!last && (x === '*' || y === '*')) continue;
        const next = [x === '*' ? last[0] : Number(x), y === '*' ? last[1] : Number(y)];
        if (last)
          for (const row of rows) {
            if (
              row.layer === layer &&
              !row.nets.includes(net) &&
              polygonHit(row.polygon, last, next)
            )
              row.nets.push(net);
          }
        last = next;
      }
    }
  }
  return rows;
}
