'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DshHost} = require('../src/host.cjs');
const {backgroundRuntime, hostEnvironment} = require('../src/runtime/background-runtime.cjs');
const {createRuntimeGate} = require('../src/runtime/runtime-gate.cjs');

function runtimeEnv() {
  return {
    CHIPGO_ENGINE_PYTHON: process.execPath,
    CHIPGO_DOCKER_CLI: path.resolve('Docker Desktop', 'bin', 'docker'),
    CHIPGO_EDA_PLATFORM: 'linux/amd64',
    CHIPGO_EDA_IMAGE: 'sha256:' + 'a'.repeat(64),
    DOCKER_HOST: 'npipe:////./pipe/dockerDesktopLinuxEngine',
    DOCKER_CONTEXT: '',
    PATH: process.env.PATH,
  };
}

test('Host starts with the controller on Path, without inherited Docker settings', () => {
  const python = path.resolve('Program Files', 'ChipGO', 'python.exe');
  const env = {
    Path: path.resolve('tools'),
    docker_host: 'tcp://external',
    ChipGo_Eda_Image: 'old',
    DOCKER_CONTEXT: 'other',
    CHIPGO_DOCKER_USER: '1:1',
    EDA_WORKSPACE: 'keep',
  };
  hostEnvironment(env, python);
  assert.equal(env.EDA_WORKSPACE, 'keep');
  assert.equal(env.CHIPGO_ENGINE_PYTHON, python);
  assert.equal(env.Path, [path.dirname(python), path.resolve('tools')].join(path.delimiter));
  assert.equal(env.PATH, undefined);
  assert.equal(env.CHIPGO_RUNTIME_DEFERRED, '1');
  assert.deepEqual(
    Object.keys(env).filter((key) => /docker|eda_image/i.test(key)),
    [],
  );
  const direct = runtimeEnv();
  assert.equal(createRuntimeGate(null, direct), undefined);
  assert.deepEqual(direct, runtimeEnv());
});

test('background setup is shared, retries failures, reports progress and keeps credentials private', async () => {
  const states = [],
    activations = [];
  let calls = 0;
  const runtime = backgroundRuntime({
    stopped: () => false,
    log() {},
    notify: (state) => states.push(state),
    activate: (...args) => activations.push(args),
    async prepare(progress) {
      calls++;
      progress('images', {percent: 50});
      if (calls === 1) throw Error('offline');
      return {workspace: 'workspace', env: {...runtimeEnv(), SECRET: 'test-private'}};
    },
  });
  assert.deepEqual(runtime.snapshot(), {status: 'idle'});
  runtime.start();
  await assert.rejects(runtime.ensure(), /offline/);
  assert.equal(runtime.snapshot().status, 'failed');
  assert.equal(activations.length, 0);
  const retry = runtime.ensure();
  assert.equal(runtime.ensure(), retry);
  assert.deepEqual(await retry, runtimeEnv());
  assert.deepEqual(await runtime.ensure(), runtimeEnv());
  assert.equal(calls, 2);
  assert.deepEqual(activations, [[runtimeEnv(), 'workspace']]);
  assert.equal(states[0].detail.percent, 50);
  assert.equal(states.at(-1).status, 'ready');
  assert.doesNotMatch(JSON.stringify(states), /test-private|CHIPGO_|DOCKER_HOST/);
});

test('shutdown discards late setup completion and closes future requests', async () => {
  let stopped = false;
  const setup = Promise.withResolvers();
  const runtime = backgroundRuntime({
    prepare: () => setup.promise,
    activate: assert.fail,
    notify: assert.fail,
    stopped: () => stopped,
    log: assert.fail,
  });
  const pending = runtime.ensure();
  stopped = true;
  setup.resolve({workspace: 'unused', env: runtimeEnv()});
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(runtime.ensure(), /shutting down/);
});

function fixture(timeout) {
  const requests = [];
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    send: (message) => requests.push(message),
  });
  const env = {CHIPGO_RUNTIME_DEFERRED: '1', EDA_WORKSPACE: 'unchanged'};
  const reply = (value, id = requests.at(-1).id) =>
    channel.emit('message', {type: 'chipgo-runtime-result', id, env: value});
  return {env, channel, requests, reply, ensure: createRuntimeGate(channel, env, timeout)};
}

test('cancelling one waiter keeps shared setup alive and ignores foreign or stale results', async () => {
  const {env, channel, requests, reply, ensure} = fixture();
  const controller = new AbortController();
  const first = ensure(controller.signal);
  const second = ensure();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'chipgo-runtime-request');
  controller.abort();
  await assert.rejects(first, {name: 'AbortError'});
  reply(runtimeEnv(), 'unrelated');
  assert.equal(env.CHIPGO_EDA_IMAGE, undefined);
  reply({...runtimeEnv(), SECRET: 'unrelated'});
  await second;
  await ensure();
  assert.equal(requests.length, 1);
  assert.deepEqual(env, {EDA_WORKSPACE: 'unchanged', ...runtimeEnv()});
  assert.equal(channel.listenerCount('message') + channel.listenerCount('disconnect'), 0);
});

test('invalid identities, remote engines, disconnect and timeout never allow native fallback', async () => {
  const {env, channel, requests, reply, ensure} = fixture(50);
  for (const patch of [
    {CHIPGO_EDA_IMAGE: 'latest'},
    {DOCKER_HOST: 'tcp://external'},
    {CHIPGO_ENGINE_PYTHON: 'relative'},
    {EDA_WORKSPACE: 'other'},
  ]) {
    const request = ensure();
    reply({...runtimeEnv(), ...patch});
    await assert.rejects(request, {code: 'RUNTIME_UNAVAILABLE'});
    assert.deepEqual(env, {CHIPGO_RUNTIME_DEFERRED: '1', EDA_WORKSPACE: 'unchanged'});
  }
  const lost = ensure();
  channel.emit('disconnect');
  await assert.rejects(lost, /disconnected/);
  await assert.rejects(ensure(), /timed out/);
  const stale = requests.at(-1).id;
  const retry = ensure();
  reply(runtimeEnv(), stale);
  assert.equal(env.CHIPGO_EDA_IMAGE, undefined);
  reply({
    ...runtimeEnv(),
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    CHIPGO_DOCKER_USER: '1000:1000',
  });
  await retry;
  assert.equal(env.CHIPGO_DOCKER_USER, '1000:1000');
  assert.equal(channel.listenerCount('message') + channel.listenerCount('disconnect'), 0);
});

test('real Desktop Host IPC allows reads before Docker and binds local flows only after retry', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo runtime '));
  const env = {
    ...process.env,
    EDA_STUDIO_TEST_DATA: root,
    CHIPGO_TEST_DISPLAY: 'secondary',
    DSH_HOME: path.join(root, 'home'),
    EDA_WORKSPACE: path.join(root, 'engine'),
    CHIPGO_EXECUTION_TARGET_FILE: path.join(root, 'execution-target.json'),
  };
  fs.mkdirSync(env.EDA_WORKSPACE);
  hostEnvironment(env, process.execPath);
  let calls = 0;
  const host = new DshHost({
    bin: require.resolve('./fixtures/runtime-gate-host.cjs'),
    logFile: path.join(root, 'host.log'),
    profile: 'test',
    patch: 'test',
    env,
    onRuntimeRequest() {
      calls++;
      if (calls === 1) throw Error('simulated offline');
      return runtimeEnv();
    },
  });
  t.after(async () => {
    await host.stop();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  try {
    await host.start(15000);
  } catch (error) {
    throw Error(host.stderr || error.message);
  }
  assert.equal(calls, 2);
});
