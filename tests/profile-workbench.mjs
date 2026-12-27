import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';

import {buildClientState, MAX_RUNS} from '../plugins/dsh/agent/src/read-model.mjs';
import {compile} from '../plugins/dsh/workbench/build.mjs';

// Synthetic metadata only. The script never reads a user's workspaces.
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--check'))
  throw Error('Use npm run perf:workbench [-- --check]');
const check = args.includes('--check');
const limits = {
  desktop: {bytes: 2_080_000, gzipBytes: 430 * 1024},
  community: {bytes: 1_670_000, gzipBytes: 360 * 1024},
};

const samples = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  bundles: {},
  history: [],
};
for (const community of [false, true]) {
  const bundle = await compile({community});
  samples.bundles[community ? 'community' : 'desktop'] = {
    bytes: Buffer.byteLength(bundle),
    gzipBytes: gzipSync(bundle).length,
  };
}
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-history-'));
try {
  const sessionId = 'perf-session';
  const session = path.join(workspace, 'desktop/eda/.runtime/dsh', sessionId);
  const write = (name, data) => fs.writeFileSync(path.join(session, name), JSON.stringify(data));
  fs.mkdirSync(session, {recursive: true});
  write('session.json', {sessionId, cwd: workspace});
  for (let i = 1; i <= 1000; i++) {
    const runId = 'run-' + i,
      tag = 'test-' + i,
      dir = 'runs/' + runId + '/';
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    fs.mkdirSync(path.join(session, dir), {recursive: true});
    write(dir + 'run.json', {runId, tag, sessionId, createdAt});
    write(dir + 'state.json', {
      runId,
      tag,
      status: 'completed',
      updatedAt: createdAt,
      engineState: {attempt: 1},
    });
    if (![10, 100, 1000].includes(i)) continue;
    for (const progressOnly of [false, true]) {
      const times = [];
      let bytes;
      // Warm once, then take the median to limit filesystem noise.
      for (let n = 0; n < 4; n++) {
        const start = performance.now();
        const state = buildClientState({workspace, sessionId, detailRunId: runId, progressOnly});
        if (n) times.push(performance.now() - start);
        assert.equal(state.runs.length, progressOnly ? 1 : Math.min(i, MAX_RUNS));
        assert.ok(state.runs.some((r) => r.id === runId));
        bytes = Buffer.byteLength(JSON.stringify(state));
      }
      samples.history.push({
        runs: i,
        progressOnly,
        medianMs: +times.sort((a, b) => a - b)[1].toFixed(2),
        bytes,
      });
    }
  }
} finally {
  fs.rmSync(workspace, {recursive: true, force: true});
}
console.log(JSON.stringify(samples, null, 2));

// Time is diagnostic only. Enforce deterministic payload sizes in CI.
if (check) {
  assert.ok(MAX_RUNS <= 100, 'History cap grew');
  for (const [name, bundle] of Object.entries(samples.bundles)) {
    for (const [field, limit] of Object.entries(limits[name]))
      assert.ok(bundle[field] <= limit, name + ' ' + field + ' exceeds ' + limit);
  }
  for (const row of samples.history)
    assert.ok(
      row.bytes <= (row.progressOnly ? 3500 : 190000),
      'History payload exceeds budget at ' + row.runs,
    );
}
