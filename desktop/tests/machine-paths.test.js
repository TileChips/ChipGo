const {test} = require('node:test');
const assert = require('node:assert/strict');

test('finds Unicode, UNC, WSL and Unix checkout paths alongside documented examples', async () => {
  const {machinePaths} = await import('../scripts/check-machine-paths.mjs');
  const examples = ['C:/实验工程/版图/top.v', String.raw`\\nas\share\项目\top.v`,
    '/mnt/d/工程/版图/top.v', '/data/local-checkout/chip/top.v', '/workspace/测试/top.v'];
  for (const value of examples) assert.deepEqual(machinePaths('desktop/engine.py', JSON.stringify(value)), [JSON.stringify(value).slice(1, -1)]);
  assert.deepEqual(machinePaths('docs/zh/AGENT_API.md', '"D:/design/top.v" then "' + examples[0] + '"'), [examples[0]]);
  assert.deepEqual(machinePaths('docs/zh/AGENT_API.md', '"D:/design"'), []);
  const internalPath = ['/home', 'EDA', 'unpublished', 'run.json'].join('/');
  assert.deepEqual(machinePaths('docs/validation/report.json', JSON.stringify(internalPath)), [internalPath]);
  assert.equal(machinePaths('desktop/tests/workspace-detect.test.js', 'C:/Users/' + 'Administrator/work/top.v').length, 1);
  assert.deepEqual(machinePaths('desktop/main.mjs', 'https://example.com/data/file; /opt/chipgo; /\\btranspose\\b/'), []);
});
