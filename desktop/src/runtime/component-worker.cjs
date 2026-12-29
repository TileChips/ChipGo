'use strict';

// This thread owns the activation transaction for its entire lifetime. Opening,
// checking and restoring a large history must never block the native window.
const {parentPort, workerData} = require('node:worker_threads');
const {verifyStartupSet} = require('./compatibility.cjs');
const {activeCheckpoint} = require('./activation.cjs');
const {openDesktopSet} = require('./desktop-components.cjs');
const {resources, userData, target, channel, apiOnly, rollback} = workerData;
let components;
let measurement;

function state() {
  return {trial: components.trial, status: components.status()};
}

async function open() {
  const start = performance.now();
  const checkpoint = rollback ? null : activeCheckpoint(userData, workerData.checkpoint);
  let last = -Infinity;
  let fingerprint;
  function progress(done, total) {
    const now = performance.now();
    if (done !== total && now - last < 100) return;
    last = now;
    parentPort.postMessage({progress: {done, total}});
  }
  const verified = await verifyStartupSet(resources, {target, channel}, progress, {
    checkpoint,
    onMeasured(mode, value) {
      fingerprint = value;
      parentPort.postMessage({verifiedMs: Math.round(performance.now() - start), mode});
    },
  });
  components = openDesktopSet(userData, verified, {apiOnly, rollback});
  if (fingerprint) measurement = {id: verified.id, sequence: verified.sequence, fingerprint};
  return {...state(), expectedSessions: components.expectedSessions,
    measurement: components.trial ? null : measurement};
}

function run(action, data) {
  switch (action) {
    case 'open':
      return open();
    case 'engine': {
      const {packagedEngine} = require('../../../engine/runner/api/runtime.cjs');
      const {stageEngine, prepareEngineWorkspace} = require('../setup/managed-runtime.cjs');
      if (components.trial) require('./python.cjs').verifyPython(resources, target);
      const engine = packagedEngine(resources);
      stageEngine(resources, userData, engine);
      return {engine, workspace: prepareEngineWorkspace(userData, engine)};
    }
    case 'completeEngine':
      return require('../setup/managed-runtime.cjs').markRuntimeReady({...data, userData});
    case 'commit':
      components.commit();
      return {...state(), measurement};
    case 'fail':
      components.fail('TRIAL_FAILED');
      return state();
    case 'close':
      components?.close();
      parentPort.close();
      return;
    default:
      throw Error('Unknown component operation');
  }
}

parentPort.on('message', async ({action, data}) => {
  try {
    const result = await run(action, data);
    if (action !== 'close') parentPort.postMessage({result});
  } catch (error) {
    parentPort.postMessage({error});
  }
});
