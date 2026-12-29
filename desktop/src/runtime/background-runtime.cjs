'use strict';

// One Docker setup per desktop process, including Host restarts. Only the
// private child-process channel gets the runtime environment. UI notifications
// carry a stage and progress, never a copy of the shell environment.
const path = require('node:path');
const runtimeKeys = new Set([
  'CHIPGO_DOCKER_CLI', 'CHIPGO_ENGINE_PYTHON', 'CHIPGO_EDA_IMAGE', 'CHIPGO_EDA_PLATFORM',
  'CHIPGO_DOCKER_USER', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'PATH', 'PYTHONDONTWRITEBYTECODE',
]);

function hostEnvironment(env, python) {
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (key === 'CHIPGO_RUNTIME_DEFERRED' || (runtimeKeys.has(key) && key !== 'PATH')) delete env[name];
  }
  if (python) {
    env.CHIPGO_ENGINE_PYTHON = python;
    const name = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    env[name] = [...new Set([path.dirname(python), ...(env[name] || '').split(path.delimiter).filter(Boolean)])].join(path.delimiter);
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  env.CHIPGO_RUNTIME_DEFERRED = '1';
}

function backgroundRuntime({prepare, notify, activate, log, stopped}) {
  let pending;
  let state = {status:'idle'};
  function update(next) {
    if (stopped()) return;
    state = next;
    notify(next);
  }
  function ensure() {
    if (stopped()) return Promise.reject(Error('ChipGO is shutting down'));
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      const result = await prepare((stage, detail) => update({status:'preparing', stage, detail}));
      if (!result || stopped()) throw Error('EDA setup cancelled');
      const env = Object.fromEntries(Object.entries(result.env).filter(([key]) => runtimeKeys.has(key)));
      activate(env, result.workspace);
      update({status:'ready'});
      return env;
    }).catch(error => {
      pending = undefined;
      if (!stopped()) {
        log('Environment setup failed: ' + error.message);
        update({status:'failed'});
      }
      throw error;
    });
    return pending;
  }
  return {
    ensure,
    start() { void ensure().catch(() => {}); },
    snapshot() { return state; },
  };
}

module.exports = {backgroundRuntime, hostEnvironment};
