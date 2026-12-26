import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {report} from './harness-report.mjs';

export function probe(file, name) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-probe-'));
  const env = {
    CHIPGO_STOCK_PROBE: '1',
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: path.join(home, 'dsh-home'),
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    SystemRoot: process.env.SystemRoot,
  };
  let result;
  try {
    result = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-reporter=tap',
        '--test-name-pattern',
        '^' + RegExp.escape(name) + '$',
        file,
      ],
      {env, encoding: 'utf8', timeout: 60_000},
    );
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
  if (result.error || result.status !== 0) return false;
  // Node 24 can count the file itself as one pass when no test matched.
  const lines = result.stdout.split(/\r?\n/);
  return (
    lines.includes('ok 1 - ' + name) &&
    lines.includes('# pass 1') &&
    lines.includes('# skipped 0') &&
    lines.includes('# todo 0')
  );
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  const {dsh, adapters} = report(root);
  const {source, adapted, unknown, missing} = adapters;
  const known = source.length + adapted.length > 0 && !unknown.length && !missing.length;
  const cleanTree = known && !adapted.length;
  const file = path.join(root, 'tests/harness-compat.test.js');
  const guard = known && probe(file, 'chipgo execution guard');
  const promptIsolation = known && probe(file, 'chipgo prompt isolation');
  const workspaceStop = known && probe(file, 'chipgo workspace stop');
  console.log(JSON.stringify({dsh, guard, promptIsolation, workspaceStop, cleanTree}));
  if (!cleanTree || !guard || !promptIsolation || !workspaceStop) process.exitCode = 1;
}
