const {test} = require('node:test');
const assert = require('node:assert/strict');

test('permission presets preserve legacy behavior and never silently approve failed reviews', async () => {
  const {authorize} = await import('../../runner/access.mjs');
  let count = 0;
  const ask = async () => {
    count++;
    return {answers: [{selected: ['Allow once']}]};
  };
  await authorize('workspace-write', 'project_write', {}, ask, {});
  assert.equal(count, 0);
  await authorize('workspace-write', 'project_run', {}, ask, {});
  await authorize('workspace-write', 'eda_begin', {}, ask, {});
  assert.equal(count, 2);
  await authorize('full-access', 'project_run', {}, ask, {});
  await authorize('workspace', 'eda_begin', {}, ask, {});
  assert.equal(count, 2);
  await authorize('auto-review', 'project_read', {}, ask, {}, async () => ({allow: true}));
  assert.equal(count, 2);
  await authorize('auto-review', 'project_write', {}, ask, {}, async () => {
    throw Error('offline');
  });
  assert.equal(count, 3);
  await assert.rejects(
    authorize(
      'auto-review',
      'project_write',
      {},
      async () => ({answers: [{selected: ['拒绝']}]}),
      {},
      async () => ({allow: false}),
    ),
    /did not authorize/,
  );
  await assert.rejects(
    authorize('auto-review', 'project_write', {}, ask, {signal: AbortSignal.abort()}, async () => ({
      allow: true,
    })),
  );
  assert.equal(count, 3);
  await assert.rejects(
    authorize('read-only', 'project_write', {}, ask, {}, async () => ({allow: true})),
    /Read-only/,
  );
});
