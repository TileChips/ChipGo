'use strict';

// This thread owns the activation transaction for its entire lifetime. Opening,
// checking and restoring a large history must never block the native window.
const {parentPort, workerData} = require('node:worker_threads');
const {verifyStartupSet} = require('./compatibility.cjs');
const {openDesktopSet} = require('./desktop-components.cjs');
const {resources, userData, target, channel, apiOnly, rollback} = workerData;
let components;

function state() {
  return {trial: components.trial, status: components.status()};
}

async function open() {
  const start = performance.now();
  let last = -Infinity;
  const verified = await verifyStartupSet(resources, {target, channel}, (done, total) => {
    const now = performance.now();
    if (done !== total && now - last < 100) return;
    last = now;
    parentPort.postMessage({progress: {done, total}});
  });
  parentPort.postMessage({verifiedMs: Math.round(performance.now() - start)});
  components = openDesktopSet(userData, verified, {apiOnly, rollback});
  return {...state(), expectedSessions: components.expectedSessions};
}

function run(action) {
  switch (action) {
    case 'open':
      return open();
    case 'engine': {
      const {packagedEngine} = require('../../../engine/runner/api/runtime.cjs');
      const {stageEngine, prepareEngineWorkspace} = require('../setup/managed-runtime.cjs');
      const engine = packagedEngine(resources);
      stageEngine(resources, userData, engine);
      return {engine, workspace: prepareEngineWorkspace(userData, engine)};
    }
    case 'commit':
      components.commit();
      return state();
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

parentPort.on('message', async (action) => {
  try {
    const result = await run(action);
    if (action !== 'close') parentPort.postMessage({result});
  } catch (error) {
    parentPort.postMessage({error});
  }
});
