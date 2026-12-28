import {DesignGraph, markers} from '@chipgo/core';
import {readJson} from './state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {validate} from './design-results.mjs';
import {ensureSshReport, isSshOrfsRun} from './ssh-delivery.mjs';

const geometryLimit = 64 * 1024 * 1024;
function load(dir, name) {
  const f = confined(dir, name);
  if (fs.statSync(f).size > geometryLimit) throw Error('Geometry file exceeds analysis limit');
  const bytes = fs.readFileSync(f);
  return JSON.parse(
    name.endsWith('.gz') ? gunzipSync(bytes, {maxOutputLength: 128 * 1024 * 1024}) : bytes,
  );
}
// Marker overlays need the final DEF, which SSH may leave on the worker after
// failed signoff. Other graph data remains useful without that optional layer.
async function markerReports(session, snapshot, work, analysis) {
  const xml = readJson(confined(work, 'workbench-evidence.json'))?.markerItems;
  const artifact = readJson(confined(work, 'verdict.json'))?.artifacts?.def;
  if (
    !xml ||
    typeof xml !== 'string' ||
    typeof artifact?.path !== 'string' ||
    !/^[a-f0-9]{64}$/.test(artifact.sha256)
  )
    return {};
  const name = artifact.path.replaceAll('\\', '/');
  const relative = path.basename(work) + '/' + name;
  const unavailable = (reason) => ({missing: {available: false, path: relative, reason}});
  let downloaded;
  if (!fs.existsSync(confined(work, name, true))) {
    if (!/^input\/runs\/flow\/final\/def\/[\w.-]+\.def$/.test(name))
      return unavailable('Marker DEF is not available locally');
    // Read the immutable ownership receipt without running supervisor recovery.
    const {runId} = snapshot;
    const run = readJson(confined(session.runDir(runId), 'run.json'));
    if (run?.tag !== snapshot.tag || run.runId !== runId || run.sessionId !== session.sessionId)
      throw Error('SESSION_ISOLATION_REQUIRED: graph run identity changed');
    if (!isSshOrfsRun(run)) return unavailable('Marker DEF is not available locally');
    downloaded = await ensureSshReport(session.workspace, {run, runId}, relative, {
      allowDownload: !analysis,
      expectedSha256: artifact.sha256,
    });
    if (!downloaded)
      return {
        missing: {
          available: false,
          path: relative,
          reason: 'Marker DEF not indexed',
          next_action: {
            name: 'eda_ssh_evidence',
            arguments: {run: runId, action: 'list', refresh: true, query: relative},
          },
        },
      };
    if (!downloaded.available) return {missing: downloaded};
    validate(session, snapshot);
  }
  const file = confined(work, name, true);
  const stat = fs.statSync(file, {throwIfNoEntry: false});
  if (!stat?.isFile()) return unavailable('Marker DEF is not available locally');
  if (stat.size > geometryLimit)
    return unavailable('Marker DEF exceeds the geometry analysis limit');
  if (downloaded?.remoteBytes !== undefined && downloaded.remoteBytes !== stat.size)
    throw Error('SSH marker DEF size differs from the indexed artifact');
  const bytes = fs.readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256)
    throw Error('Marker DEF digest differs from the frozen verdict');
  return {rows: markers(xml, bytes.toString('utf8'))};
}

export async function graphFor(session, s, {analysis = false} = {}) {
  const dir = validate(session, s);
  const paths = s.evidence.map((e) => e.path);
  const graph = paths.includes('design-graph.json.gz') ? load(dir, 'design-graph.json.gz') : {};
  const file =
    paths.find((p) => p.endsWith('/summary.json') || p.endsWith('/summary.json.gz')) ??
    paths.find((p) => p === 'layout-view.json.gz');
  const layout = file ? load(dir, file) : {};
  let missing;
  if (paths.includes('workbench-evidence.json') && paths.includes('verdict.json')) {
    const overlay = await markerReports(session, s, dir, analysis);
    missing = overlay.missing;
    for (const marker of overlay.rows ?? []) {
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
  const result = new DesignGraph(s.id, graph, layout);
  if (missing) {
    result.cacheable = false;
    result.meta.markerEvidence = missing;
    result.meta.truncated = true;
  }
  return result;
}
