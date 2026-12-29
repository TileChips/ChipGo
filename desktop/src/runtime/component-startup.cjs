'use strict';

const {Worker} = require('node:worker_threads');
const {readCheckpoint, saveCheckpoint} = require('./component-checkpoint.cjs');

// Keep the SQLite activation lock in the worker until the desktop exits. Only
// a successful, fresh measurement can supply the component set to the Host.
async function openComponents(options, {
  onProgress, onVerified, onFailure,
  storage = process.versions.electron ? require('electron').safeStorage : null,
} = {}) {
  const checkpoint = options.rollback ? null : await readCheckpoint(options.userData, storage);
  const worker = new Worker(require.resolve('./component-worker.cjs'), {
    workerData: {...options, checkpoint},
    execArgv: [],
  });
  let pending;
  let closed = false;
  const exited = new Promise(resolve => worker.once('exit', resolve));
  function failed(error) {
    if (closed) return;
    closed = true;
    if (pending) pending.reject(error);
    else onFailure?.(error);
  }
  worker.once('error', failed);
  worker.once('exit', code => failed(Error('Component worker exited: ' + code)));
  worker.on('message', message => {
    if (closed) return;
    if (message.progress) return onProgress?.(message.progress);
    if (message.verifiedMs !== undefined) return onVerified?.(message.verifiedMs, message.mode);
    const request = pending;
    pending = null;
    if (message.error) request.reject(message.error);
    else request.resolve(message.result);
  });
  function request(action, data) {
    if (closed) throw Error('ACTIVATION_CLOSED');
    if (pending) throw Error('ACTIVATION_BUSY');
    return new Promise((resolve, reject) => {
      pending = {resolve, reject};
      worker.postMessage({action, data});
    });
  }
  function close() {
    if (!closed) {
      closed = true;
      pending?.reject(Error('ACTIVATION_CLOSED'));
      worker.postMessage({action: 'close'});
    }
    return exited;
  }
  async function activate(action) {
    const result = await request(action);
    await saveCheckpoint(options.userData, storage, result.measurement);
    return result;
  }
  try {
    let current = await activate('open');
    return {
      id: current.status.id,
      expectedSessions: current.expectedSessions,
      get trial() { return current.trial; },
      status: () => current.status,
      prepareEngine: () => request('engine'),
      completeEngine: data => request('completeEngine', data),
      async commit() { current = await activate('commit'); },
      async fail() { current = await request('fail'); },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = {openComponents};
