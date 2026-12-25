import {density, clips, intersectsPolygon} from './spatial.mjs';
import {markerEvidence} from './markers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import {confined} from '../../harness/project.mjs';
import {validate} from '../adapters/evidence.mjs';

function load(dir, name) {
  const f = confined(dir, name);
  if (fs.statSync(f).size > 64 * 1024 * 1024) throw Error('Geometry file exceeds analysis limit');
  const bytes = fs.readFileSync(f);
  return JSON.parse(
    name.endsWith('.gz') ? gunzipSync(bytes, {maxOutputLength: 128 * 1024 * 1024}) : bytes,
  );
}
export function mappings(left, right) {
  const byId = new Map(),
    bySource = new Map();
  for (const b of right) {
    byId.set(b.id, b);
    for (const src of b.origins ?? []) {
      if (!bySource.has(src)) bySource.set(src, new Set());
      bySource.get(src).add(b.id);
    }
  }
  return left.map((a) => {
    const namesake = byId.get(a.id),
      src = a.origins ?? [];
    const to = [...new Set(src.flatMap((k) => [...(bySource.get(k) ?? [])]))];
    if (!to.length && namesake && (!src.length || !namesake.origins?.length)) to.push(a.id);
    const proven =
      to.length === 1 &&
      to[0] === a.id &&
      src.length &&
      namesake?.origins?.length === src.length &&
      src.every((x) => namesake.origins.includes(x));
    return {
      from: a.id,
      to,
      confidence: proven ? 1 : to.length ? 0.6 : 0,
      source: proven
        ? 'same-id-and-origin'
        : !to.length
          ? 'unknown'
          : src.some((x) => bySource.has(x))
            ? 'shared-rtl-origin'
            : 'name-only',
      ambiguous: to.length > 1,
    };
  });
}
function intersect(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}
export class DesignGraph {
  constructor(snapshot, data = {}, layout = {}) {
    if (data.dbu && layout.units && data.dbu !== layout.units)
      throw Error('Conflicting DEF and OpenDB units');
    if (data.origin && layout.die && data.origin.some((n, i) => layout.die[i] !== n))
      throw Error('Conflicting geometry origins');
    this.clocks = data.clocks ?? [];
    this.clockPaths = data.clockPaths ?? [];
    this.routing = data.routing ?? {};
    this.snapshot = snapshot;
    this.meta = {
      snapshot,
      dbu: data.dbu ?? layout.units ?? null,
      origin: data.origin ?? layout.die?.slice(0, 2) ?? null,
      units: 'DBU',
      source: data.dbu
        ? data.sources?.timing
          ? 'DEF/OpenSTA'
          : 'DEF'
        : layout.units
          ? 'OpenDB'
          : null,
      sources: data.sources ?? {},
      layout: !!layout.units,
      truncated: !!data.truncated || !!layout.layerCongestionTruncated || !!layout.truncated,
      layers: layout.layers ?? [],
    };
    this.nodes = new Map((data.objects ?? []).map((o) => [o.id, o]));
    this.paths = (data.paths ?? []).sort((a, b) => a.slack - b.slack);
    this.edges = new Map();
    for (const [a, b, type, source, confidence] of data.edges ?? []) {
      for (const [from, to] of [
        [a, b],
        [b, a],
      ]) {
        if (!this.edges.has(from)) this.edges.set(from, []);
        this.edges.get(from).push({to, type, source, confidence});
      }
      if (type === 'mapped_to' && this.nodes.has(b)) (this.nodes.get(b).origins ??= []).push(a);
    }
    for (const [raw, x, y, r, t] of layout.instances ?? []) {
      const name = raw.replace(/\\([\[\]])/g, '$1');
      const key = 'instance:' + name;
      this.nodes.set(key, {
        ...this.nodes.get(key),
        id: key,
        kind: 'instance',
        name,
        box: [x, y, r, t],
        source: 'OpenDB',
      });
    }
    for (const [index, timing] of this.paths.entries()) {
      const key = 'path:' + index;
      this.nodes.set(key, {id: key, name: timing.start, kind: 'path', slackNs: timing.slack});
      const links = [];
      for (const pin of timing.pins) {
        const id = 'pin:' + pin;
        if (!this.nodes.has(id)) continue;
        links.push({to: id, type: 'passes_through', source: 'OpenSTA', confidence: 1});
        if (!this.edges.has(id)) this.edges.set(id, []);
        this.edges.get(id).push({to: key, type: 'on_path', source: 'OpenSTA', confidence: 1});
      }
      this.edges.set(key, links);
    }
    this.grid = (layout.layerCongestion ?? [])
      .filter((row) => row[6] > 0 && Number.isFinite(row[7]))
      .map(([layer, direction, x, y, r, t, capacity, used]) => ({
        layer,
        direction,
        box: [x, y, r, t],
        capacity,
        used,
        ratio: used / capacity,
      }));
    if (!this.grid.length)
      this.grid = (layout.congestion ?? []).map(([x, y, r, t, value]) => ({
        box: [x, y, r, t],
        value,
        kind: layout.congestionKind,
      }));
    this.grid.sort((a, b) => (b.ratio ?? b.value) - (a.ratio ?? a.value));
  }
  trace(key, depth = 3) {
    if (!this.nodes.has(key)) throw Error('Unknown graph object');
    const seen = new Set([key]),
      queue = [[key, 0]],
      edges = [];
    for (const [from, d] of queue) {
      if (d >= depth) continue;
      for (const e of this.edges.get(from) ?? []) {
        if (seen.has(e.to)) continue;
        edges.push({from, ...e});
        seen.add(e.to);
        queue.push([e.to, d + 1]);
        if (edges.length >= 100) return edges;
      }
    }
    return edges;
  }
  query(name, q = {}) {
    if ((q.units && q.units !== 'DBU') || (q.dbu != null && q.dbu !== this.meta.dbu))
      throw Error('Expected native DBU coordinates');
    const {layer, kind, object} = q;
    let box = q.box;
    if (q.around) {
      const anchor = this.nodes.get(q.around)?.box,
        margin = q.margin ?? 0;
      if (!anchor || !Number.isFinite(margin) || margin < 0 || box)
        throw Error('Invalid DBU neighborhood');
      box = anchor.map((v, i) => v + (i < 2 ? -margin : margin));
    }
    if (
      box &&
      (!Array.isArray(box) ||
        box.length !== 4 ||
        !box.every(Number.isFinite) ||
        box[2] < box[0] ||
        box[3] < box[1])
    )
      throw Error('Invalid DBU region');
    const matches = (o) =>
      (!box ||
        (o.box &&
          intersect(o.box, box) &&
          (!o.polygon || intersectsPolygon(o.polygon, box)) &&
          (!o.start || !o.end || clips(o.start, o.end, box)))) &&
      (!layer || o.layer === layer);
    if (name === 'analyze_clock_tree')
      return {
        meta: this.meta,
        clocks: this.clocks,
        paths: this.clockPaths.slice(0, 12),
        reportedSinks: new Set(this.clockPaths.map((p) => p.sink)).size,
        worstAbsoluteSkewNs: this.clocks.length
          ? Math.max(...this.clocks.map((c) => Math.abs(c.skewNs)))
          : null,
        uncertainty: this.clockPaths.length
          ? 'Reported paths only; full tree coverage unknown'
          : this.clocks.length
            ? 'Skew only, no expanded clock paths'
            : 'No clock path or skew evidence',
      };
    const related = (pin) =>
      (this.edges.get('pin:' + pin) ?? [])
        .filter((e) => e.type === 'connects')
        .flatMap((e) =>
          (this.edges.get(e.to) ?? [])
            .filter((k) => k.type === 'segment')
            .map((k) => this.nodes.get(k.to))
            .filter((o) => o && matches(o))
            .map((o) => ({
              id: o.id,
              layer: o.layer,
              box: o.box,
              net: e.to,
              detour: this.routing[e.to],
            })),
        );
    const meta = this.meta;
    if (name === 'graph_trace_origin') {
      if (!this.nodes.has(object)) throw Error('Unknown graph object');
      // A net neighbor can come from an unrelated expression. Follow ownership only.
      const links = this.edges.get(object) ?? [];
      const owners = links.filter(
        (e) => ['on', 'implemented_as'].includes(e.type) && e.to.startsWith('instance:'),
      );
      const edges = [object, ...owners.map((e) => e.to)].flatMap((from) =>
        (this.edges.get(from) ?? [])
          .filter((e) => e.type === 'mapped_to')
          .map((e) => ({from, ...e})),
      );
      return {
        meta,
        edges: edges.slice(0, 80),
        truncated: edges.length > 80,
        uncertainty: edges.length ? null : 'No direct RTL source mapping for this object',
      };
    }
    if (name === 'graph_trace_path' && object) return {meta, edges: this.trace(object)};
    if (['layout_heatmap', 'analyze_congestion'].includes(name)) {
      const all = this.grid.filter(matches);
      const result = {
        meta,
        tiles: all.slice(0, 80),
        total: all.length,
        truncated: all.length > 80,
        uncertainty: !this.grid.length
          ? 'No routing grid evidence for this snapshot'
          : layer && !this.grid[0].layer
            ? 'Only aggregate congestion is available'
            : null,
      };
      if (name === 'layout_heatmap') return result;
      const byLayer = new Map();
      for (const tile of all) {
        if (!tile.layer) continue;
        const stats = byLayer.get(tile.layer) ?? {
          layer: tile.layer,
          tiles: 0,
          overfull: 0,
          overflow: 0,
          peak: 0,
        };
        stats.tiles++;
        stats.peak = Math.max(stats.peak, tile.ratio);
        if (tile.used > tile.capacity) {
          stats.overfull++;
          stats.overflow += tile.used - tile.capacity;
        }
        byLayer.set(tile.layer, stats);
      }
      return {
        ...result,
        layers: [...byLayer.values()].sort((a, b) => b.overflow - a.overflow || b.peak - a.peak),
        coverage: meta.truncated ? 'partial' : 'reported-grid',
      };
    }
    if (['layout_overlay', 'analyze_critical_path', 'graph_trace_path'].includes(name)) {
      return {
        meta,
        uncertainty: !this.paths.length ? 'No timing path evidence' : null,
        ...(name === 'analyze_critical_path'
          ? {
              analysis: ['setup', 'hold'].map((check) => {
                const reported = this.paths.filter((p) => p.check === check);
                return {
                  check,
                  reported: reported.length,
                  violated: reported.filter((p) => p.slack < 0).length,
                  worstReportedSlackNs: reported[0]?.slack ?? null,
                };
              }),
            }
          : {}),
        markers: [...this.nodes.values()]
          .filter((n) => n.kind === 'marker' && matches(n))
          .slice(0, 40),
        density: box ? density(this.nodes.values(), box) : null,
        paths: this.paths
          .flatMap((p, index) => {
            if (q.path !== undefined && q.path !== 'path:' + index && q.path !== index) return [];
            const pins = p.pins.flatMap((pin) => {
              const inst = this.nodes.get('instance:' + pin.slice(0, pin.lastIndexOf('/')));
              const segments = related(pin);
              if (!segments.length && box && (!inst?.box || !intersect(inst.box, box))) return [];
              const hotspot = inst?.box
                ? (this.grid.find((g) => matches(g) && intersect(g.box, inst.box)) ?? null)
                : null;
              if (layer && !hotspot && !segments.length) return [];
              return [
                {
                  pin,
                  box: inst?.box ?? null,
                  hotspot,
                  segments: segments.slice(0, 6),
                  truncated: segments.length > 6,
                },
              ];
            });
            return pins.length || (!box && !layer)
              ? [{...p, id: 'path:' + index, pins: pins.slice(0, 64), truncated: pins.length > 64}]
              : [];
          })
          .slice(0, 8),
      };
    }
    const nodes = [];
    for (const o of this.nodes.values()) {
      if (
        matches(o) &&
        (!kind || kind === o.kind) &&
        (!object || object === o.id) &&
        (name !== 'layout_region' || o.box)
      )
        nodes.push(o);
      if (nodes.length >= 80) break;
    }
    return {
      meta,
      nodes,
      uncertainty: this.nodes.size ? null : 'No graph or layout evidence for this snapshot',
      density: box ? density(this.nodes.values(), box) : null,
    };
  }
}
export function graphFor(session, s) {
  const dir = validate(session, s);
  const paths = s.evidence.map((e) => e.path);
  const graph = paths.includes('design-graph.json.gz') ? load(dir, 'design-graph.json.gz') : {};
  const file =
    paths.find((p) => p.endsWith('/summary.json') || p.endsWith('/summary.json.gz')) ??
    paths.find((p) => p === 'layout-view.json.gz');
  const layout = file ? load(dir, file) : {};
  if (paths.includes('workbench-evidence.json') && paths.includes('verdict.json')) {
    for (const marker of markerEvidence(dir)) {
      (graph.objects ??= []).push(marker);
      for (const net of marker.nets)
        (graph.edges ??= []).push([
          marker.id,
          'net:' + net,
          'overlaps',
          marker.source,
          marker.nets.length === 1 ? 0.95 : 0.5,
        ]);
    }
  }
  if (file && Number.isInteger(layout.instancePages)) {
    layout.instances = [];
    if (layout.instancePages > 64) layout.truncated = true;
    for (let i = 0; i < Math.min(64, layout.instancePages); i++) {
      const target = path.posix.join(path.posix.dirname(file), 'instances-' + i + '.json');
      const actual = paths.find((p) => p === target || p === target + '.gz');
      if (actual) layout.instances.push(...load(dir, actual));
      else layout.truncated = true;
    }
  }
  return new DesignGraph(s.id, graph, layout);
}
