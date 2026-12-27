const path = require('node:path');
const {Worker} = require('node:worker_threads');

// Evidence scans are synchronous internally. Keep them off Electron's UI/IPC
// thread, share concurrent reads, and never cache a completed projection.
function createWorkbenchProjection({
  workerFile = path.join(__dirname, 'workbench-projection-worker.mjs'),
  timeoutMs = 30000,
} = {}) {
  let worker = null,
    sequence = 0,
    closed = false;
  const pending = new Map(),
    inflight = new Map();
  function fail(error, source = worker) {
    if (source !== worker) return;
    worker = null;
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    pending.clear();
    inflight.clear();
    void source?.terminate();
  }
  function start() {
    if (worker) return worker;
    const instance = new Worker(workerFile);
    worker = instance;
    instance.on('message', (message) => {
      if (instance !== worker) return;
      const task = pending.get(message.id);
      if (!task) return;
      pending.delete(message.id);
      clearTimeout(task.timer);
      if (message.error) task.reject(new Error(message.error));
      else task.resolve(message.model);
      if (!pending.size) instance.unref();
    });
    instance.on('error', (error) => fail(error, instance));
    instance.on('exit', (code) =>
      fail(new Error(`Workbench projection worker exited (${code})`), instance),
    );
    instance.unref();
    return instance;
  }
  function request(workspace, scope, action) {
    if (closed) return Promise.reject(new Error('Workbench projection is closed'));
    const root = path.resolve(workspace);
    const key = JSON.stringify([
      action,
      root,
      scope.pluginVersion,
      scope.sessionId || null,
      scope.cwd || null,
      scope.detailRunId === undefined ? 'all' : scope.detailRunId,
      scope.progressOnly === true,
    ]);
    if (inflight.has(key)) return inflight.get(key);
    const promise = new Promise((resolve, reject) => {
      try {
        const instance = start(),
          id = ++sequence;
        const timer = setTimeout(
          () => fail(new Error('Workbench evidence scan timed out'), instance),
          timeoutMs,
        );
        pending.set(id, {resolve, reject, timer});
        instance.ref();
        instance.postMessage({id, workspace: root, scope, action});
      } catch (error) {
        fail(error);
        reject(error);
      }
    });
    inflight.set(key, promise);
    const clear = () => {
      if (inflight.get(key) === promise) inflight.delete(key);
    };
    promise.then(clear, clear);
    return promise;
  }
  function close() {
    closed = true;
    fail(new Error('Workbench projection closed'));
  }
  return {
    read: (workspace, scope = {}) => request(workspace, scope, 'read'),
    refresh: (workspace, pluginVersion) => request(workspace, {pluginVersion}, 'refresh'),
    close,
  };
}
module.exports = {createWorkbenchProjection};
