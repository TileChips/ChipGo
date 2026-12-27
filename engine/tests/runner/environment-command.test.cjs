const {test} = require('node:test');
const assert = require('node:assert/strict');
const {executionPath, nativePython} = require('../../runner/environment-command.cjs');

test('only Docker paths use the Windows drive mount, including spaces', () => {
  const file = require('node:path').win32.join('D:', 'ChipGO example', 'input.json');
  assert.equal(executionPath(file, 'win32', {}), file);
  assert.equal(executionPath(file, 'win32', {CHIPGO_DOCKER_CONTROLLER:'image'}),
    '/run/desktop/mnt/host/d/ChipGO example/input.json');
});

test('a native engine skips old Python and reports a missing supported interpreter', t => {
  const names = [];
  t.mock.method(require('node:child_process'), 'spawnSync', (name, argv) => {
    names.push(name);
    assert.match(argv.at(-1), /sys.version_info < \(3, 11\)/);
    return {status: names.length === 2 ? 0 : 1};
  });
  assert.equal(nativePython('darwin'), 'python');
  assert.deepEqual(names, ['python3', 'python']);
  assert.throws(() => nativePython('win32'), /Python 3.11/);
  assert.deepEqual(names.slice(2), ['python', 'python3']);
});
