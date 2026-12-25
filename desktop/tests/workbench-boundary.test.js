const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('main-process workbench containment accepts children and rejects ancestors and siblings', () => {
  const source = fs.readFileSync(path.join(__dirname, '../dsh-shell/main.cjs'), 'utf8');
  const definitions = [...source.matchAll(/function pathInside\([^]*?\n\}/g)];
  assert.equal(definitions.length, 1, 'containment must have exactly one unambiguous definition');
  const inside = vm.runInNewContext(definitions[0][0] + '\npathInside', {path});
  const root = path.resolve(__dirname, '../eda/.runtime');
  assert.equal(inside(path.join(root, 'runs/test/report.rpt'), root), true);
  assert.equal(inside(path.dirname(root), root), false);
  assert.equal(inside(root + '-other/report.rpt', root), false);
  assert.equal(inside(path.join(root, '../secret.txt'), root), false);
});
