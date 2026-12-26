import test from 'node:test';
import assert from 'node:assert/strict';
import {createCore} from '@chipgo/core/api';

const scope = {owner: 'root', task: 'job', version: 1, hash: 'confirmed'};
test('a summary is bound to the confirmed task and caller before reading evidence', async () => {
  const req = {api: 1, taskId: 'job', version: 1};
  let reads = 0;
  const ports = {
    loadScope: async () => scope,
    canRead: async (s) => s.owner === 'root',
    readSummary: async (s) => {
      reads++;
      return {task: s.task};
    },
  };
  const core = createCore(ports);
  assert.deepEqual(await core.summary(req), {task: 'job'});
  await assert.rejects(core.summary({...req, api: 2}), /CORE_API/);
  await assert.rejects(core.summary({...req, version: 2}), /STALE_SCOPE/);
  await assert.rejects(core.summary({...req, taskId: 'other'}), /STALE_SCOPE/);
  await assert.rejects(
    createCore({...ports, loadScope: () => ({...scope, hash: null})}).summary(req),
    /STALE_SCOPE/,
  );
  await assert.rejects(
    createCore({...ports, canRead: () => false}).summary({...req, owner: 'root'}),
    /DENIED/,
  );
  assert.equal(reads, 1);
});

test('a summary cannot survive task replacement during authorization or a read', async () => {
  for (const boundary of ['authorization', 'read']) {
    let selected = {...scope};
    const core = createCore({
      loadScope: () => selected,
      canRead: () => {
        if (boundary === 'authorization') selected.hash = 'different';
        return true;
      },
      readSummary: () => {
        assert.equal(boundary, 'read');
        selected = {...scope, owner: 'other'};
        return {secret: true};
      },
    });
    await assert.rejects(core.summary({api: 1, taskId: 'job', version: 1}), /STALE_SCOPE/);
  }
});
