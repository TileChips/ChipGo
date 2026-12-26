const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

test('report counts direct pins once and separates upstream edits from client overrides', async () => {
  const {inventory} = await import('../scripts/harness-report.mjs');
  const pkg = {
    dependencies: {'@deepseek-ai/dsh': '1.0.0', react: '18'},
    devDependencies: {'@deepseek-ai/dsh-tools': '1.0.0', '@deepseek-ai/dshx': '1.0.0'},
  };
  assert.deepEqual(inventory(pkg, {'x/lib/b.js': {}, 'x/lib/a.js': {}}, ['panel']), {
    dsh: '1.0.0',
    direct: 2,
    files: ['x/lib/a.js', 'x/lib/b.js'],
    packages: ['x'],
    overrides: ['panel'],
  });
});

test('installed desktop report matches its pinned CLI and contains no machine paths', async () => {
  const {report} = await import('../scripts/harness-report.mjs');
  const desktop = path.resolve(__dirname, '..');
  const result = report(desktop);
  assert.equal(result.dsh, require('../package.json').dependencies['@deepseek-ai/dsh']);
  assert.equal(result.files.length, Object.keys(require('../scripts/client-adapters.json')).length);
  assert.ok(result.overrides.includes('@deepseek-ai/dsh-client-ui-workspace'));
  assert.equal(JSON.stringify(result).includes(desktop), false);
});

test('report refuses a stale root lock before checking installed packages', async (t) => {
  const {report} = await import('../scripts/harness-report.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-lock-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const pkg = {dependencies: {'@deepseek-ai/dsh': '1.0.0'}, devDependencies: {}};
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(root, 'package-lock.json'),
    JSON.stringify({packages: {'': {dependencies: {'@deepseek-ai/dsh': '0.9.0'}}}}),
  );
  assert.throws(() => report(root), /locked Harness dependency/);
});
