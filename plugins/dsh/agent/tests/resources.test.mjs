import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resourceAdmission} from '../src/services/resources.mjs';

const args = {minimum_memory_mib: 16384};
test('a missing probe or unusable result never admits a local flow', async () => {
  for (const probeResources of [
    undefined,
    () => ({}),
    () => ({admission: {ready: 'true'}}),
    async () => {
      throw Error('offline');
    },
  ]) {
    const {admission} = await resourceAdmission({flow: {}, session: {}, args, probeResources});
    assert.equal(admission.ready, false);
    assert.equal(admission.status, 'diagnostic-error');
  }
});

test('resource admission preserves the probe decision and cancellation', async () => {
  const controller = new AbortController();
  const result = {admission: {ready: false, status: 'busy', availableMiB: 1}};
  const request = {
    flow: {},
    session: {},
    args,
    signal: controller.signal,
    probeResources: (session, options, signal) => {
      assert.equal(session, request.session);
      assert.equal(options, args);
      assert.equal(signal, controller.signal);
      return result;
    },
  };
  assert.equal(await resourceAdmission(request), result);
  controller.abort();
  await assert.rejects(resourceAdmission(request), {name: 'AbortError'});
});
