// Optional local check over fresh Archify exports. CI needs only esbuild.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const files = process.argv.slice(2);
assert.equal(files.length, 2, 'Expected system and Python raw-facts.json files');

function check(file, language, directory, limit, required) {
  const facts = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(facts.repository.language, language);
  const sources = new Set();
  for (const item of facts.files) {
    if (item.role !== 'source') continue;
    const full = path.resolve(directory, item.path);
    assert.ok(full.startsWith(directory + path.sep), 'Unexpected path ' + item.path);
    if (item.sourceText !== readFileSync(full, 'utf8'))
      throw Error('Stale analysis for ' + item.path);
    sources.add(item.path);
  }
  for (const name of required) assert.ok(sources.has(name), 'Missing source ' + name);
  const rows = facts.functions.filter((row) => sources.has(row.file));
  assert.ok(
    rows.length && rows.every((row) => Number.isFinite(row.complexity)),
    'Missing complexity measurements',
  );
  const violations = rows
    .filter((row) => row.complexity >= limit)
    .map((row) => [row.file, row.line, row.name, row.complexity].join(' '));
  assert.deepEqual(
    violations,
    [],
    'Expected complexity below ' + limit + '\n' + violations.join('\n'),
  );
  console.log(
    language,
    sources.size,
    'files, maximum complexity',
    Math.max(...rows.map((row) => row.complexity)),
  );
}

check(files[0], 'ts', root, 80, [
  'core/src/runtime.mjs',
  'engine/runner/supervisor.mjs',
  'desktop/src/main.cjs',
  'desktop/tooling/components.mjs',
  'plugins/dsh/agent/src/host.mjs',
  'plugins/dsh/workbench/src/workbench.jsx',
]);
check(files[1], 'py', path.join(root, 'engine/chipgo_engine'), 70, ['engine.py', 'orfs_flow.py']);
