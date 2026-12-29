'use strict';

const path = require('node:path');
const {randomUUID} = require('node:crypto');

// A first install may include Docker Desktop, an image pull/build and the
// toolchain self-check. Command-specific time limits only start afterwards.
const runtimeWaitMs = 2 * 60 * 60 * 1000;
const unavailable = (message) =>
  Object.assign(Error(message || 'ChipGO Docker runtime unavailable'), {
    code: 'RUNTIME_UNAVAILABLE',
  });

function installEnvironment(env, source) {
  const keys = [
    'CHIPGO_DOCKER_CLI',
    'CHIPGO_ENGINE_PYTHON',
    'CHIPGO_EDA_IMAGE',
    'CHIPGO_EDA_PLATFORM',
    'DOCKER_HOST',
    'PATH',
  ];
  if (source?.CHIPGO_DOCKER_USER !== undefined) keys.push('CHIPGO_DOCKER_USER');
  if (source?.PYTHONDONTWRITEBYTECODE !== undefined) keys.push('PYTHONDONTWRITEBYTECODE');
  // Only the parent can supply the verified local daemon and image. Never
  // replace a running Host's workspace, credentials or unrelated settings.
  if (
    keys.some(
      (key) => typeof source?.[key] !== 'string' || !source[key] || source[key].includes('\0'),
    ) ||
    (source.EDA_WORKSPACE !== undefined && source.EDA_WORKSPACE !== env.EDA_WORKSPACE) ||
    !path.isAbsolute(source.CHIPGO_DOCKER_CLI) ||
    !path.isAbsolute(source.CHIPGO_ENGINE_PYTHON) ||
    !/^sha256:[a-f0-9]{64}$/.test(source.CHIPGO_EDA_IMAGE) ||
    !/^linux\/(arm64|amd64)$/.test(source.CHIPGO_EDA_PLATFORM) ||
    !/^(unix:\/\/\/|npipe:\/\/)/.test(source.DOCKER_HOST) ||
    (source.CHIPGO_DOCKER_USER && !/^\d+:\d+$/.test(source.CHIPGO_DOCKER_USER)) ||
    (source.PYTHONDONTWRITEBYTECODE && source.PYTHONDONTWRITEBYTECODE !== '1')
  )
    throw unavailable('Invalid ChipGO Docker runtime environment');
  env.DOCKER_CONTEXT = '';
  for (const key of keys) env[key] = source[key];
  delete env.CHIPGO_RUNTIME_DEFERRED;
}

function requestRuntime(channel, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!channel.connected || typeof channel.send !== 'function')
      return reject(unavailable('ChipGO runtime parent disconnected'));
    const id = randomUUID();
    const timer = setTimeout(
      () => finish(unavailable('ChipGO runtime setup timed out')),
      timeoutMs,
    );
    const disconnect = () => finish(unavailable('ChipGO runtime parent disconnected'));
    function finish(error) {
      clearTimeout(timer);
      channel.off('message', receive);
      channel.off('disconnect', disconnect);
      if (error) reject(error);
      else resolve();
    }
    function receive(message) {
      if (message?.type !== 'chipgo-runtime-result' || message.id !== id) return;
      try {
        if (message.error) throw unavailable(message.error);
        installEnvironment(env, message.env);
        finish();
      } catch (error) {
        finish(error);
      }
    }
    channel.on('message', receive);
    channel.once('disconnect', disconnect);
    try {
      channel.send({type: 'chipgo-runtime-request', id}, (error) => {
        if (error) finish(unavailable(error.message));
      });
    } catch (error) {
      finish(unavailable(error.message));
    }
  });
}

function createRuntimeGate(channel = process, env = process.env, timeoutMs = runtimeWaitMs) {
  if (env.CHIPGO_RUNTIME_DEFERRED !== '1') return undefined;
  for (const key of [
    'CHIPGO_EDA_IMAGE',
    'CHIPGO_EDA_PLATFORM',
    'CHIPGO_DOCKER_USER',
    'CHIPGO_DOCKER_CLI',
  ])
    delete env[key];
  let pending;
  let ready = false;
  return async function ensureRuntime(signal) {
    signal?.throwIfAborted();
    if (ready) return;
    pending ??= requestRuntime(channel, env, timeoutMs)
      .then(() => {
        ready = true;
      })
      .finally(() => {
        pending = undefined;
      });
    if (!signal) return pending;
    // Stopping one conversation must not cancel installation for others.
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
    });
    try {
      await Promise.race([pending, cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

module.exports = {createRuntimeGate, runtimeWaitMs};
