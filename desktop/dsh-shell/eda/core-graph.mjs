import {DesignGraph} from '../../agent-core/perception/graph.mjs';
import {markers} from '../../agent-core/perception/markers.mjs';
import {readJson} from './state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import {confined, digest} from '../../harness/project.mjs';
import {validate} from './core-evidence.mjs';

function load(dir, name) {
  const f = confined(dir, name);
  if (fs.statSync(f).size > 64 * 1024 * 1024) throw Error('Geometry file exceeds analysis limit');
  const bytes = fs.readFileSync(f);
  return JSON.parse(
    name.endsWith('.gz') ? gunzipSync(bytes, {maxOutputLength: 128 * 1024 * 1024}) : bytes,
  );
}
export function markerEvidence(work) {
  const xml = readJson(confined(work, 'workbench-evidence.json'))?.markerItems;
  const artifact = readJson(confined(work, 'verdict.json'))?.artifacts?.def;
  if (!xml || !artifact?.path || !artifact.sha256) return [];
  const file = confined(work, artifact.path);
  if (fs.statSync(file).size > 64 * 1024 * 1024 || digest(file) !== artifact.sha256) return [];
  return markers(xml, fs.readFileSync(file, 'utf8'));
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
