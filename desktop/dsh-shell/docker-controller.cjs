'use strict';

const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');

// Only dockerCommand can opt an engine-only plan into reuse. Copying a command,
// adding a project mount, or launching an isolated shell keeps one-shot semantics.
const plans = new WeakMap();

function reusable(command, imageIndex) {
  plans.set(command, imageIndex);
  return command;
}

function createControllerPool({launch = spawn, idleMs = 5000, startupMs = 15000} = {}) {
  const active = new Map();

  function start(key, executable, options, env) {
    const name = 'chipgo-controller-' + randomUUID();
    // An attached pipe is the lifetime of the controller. EOF also shuts it
    // down after a host crash. Only trusted, non-interactive helpers use exec.
    const child = launch(executable, [
      ...options.slice(0, -1), '--init', '--name', name, '--label', 'org.chipgo.role=controller',
      options.at(-1), 'python3', '-I', '-u', '-c', 'import sys; print("ready"); sys.stdin.buffer.read()',
    ], {env, windowsHide:true, stdio:['pipe','pipe','ignore']});
    const entry = {name, child, users:0};
    active.set(key, entry);
    entry.retire = () => {
      clearTimeout(entry.timer);
      if (active.get(key) === entry) active.delete(key);
      if (!entry.users && !child.stdin.writableEnded) child.stdin.end();
    };
    entry.ready = new Promise(resolve => {
      const timer = setTimeout(() => {
        finish(false);
        // A stalled Docker CLI may not have attached to stdin to receive EOF.
        const force = setTimeout(() => child.kill('SIGKILL'), 1000);
        force.unref();
        child.once('close', () => clearTimeout(force));
        child.kill('SIGTERM');
      }, startupMs);
      let banner = '';
      function finish(ok) {
        clearTimeout(timer);
        child.stdout.off('data', readBanner);
        if (!ok) entry.retire();
        resolve(ok);
      }
      function readBanner(chunk) {
        banner += chunk;
        if (banner.includes('\n')) finish(banner.trim() === 'ready');
      }
      child.on('error', () => finish(false));
      child.once('close', () => finish(false));
      child.stdin.on('error', () => finish(false));
      child.stdout.on('error', () => finish(false));
      child.stdout.on('data', readBanner);
    });
    return entry;
  }

  return async function withController(command, invoke, env) {
    const index = plans.get(command);
    if (index === undefined) return invoke(command);
    const {executable, args} = command;
    const options = args.slice(0, index + 1);
    const key = JSON.stringify([executable, options, env.DOCKER_HOST, env.DOCKER_CONTEXT, env.DOCKER_CONFIG]);
    const entry = active.get(key) || start(key, executable, options, env);
    clearTimeout(entry.timer);
    // Only exec calls hold a lease. One-shot fallbacks never keep a failed controller alive.
    if (!await entry.ready || active.get(key) !== entry) return invoke(command);
    entry.users++;
    try {
      const result = await invoke({executable, args:['exec', entry.name, ...args.slice(index + 1)]});
      if (result?.timedOut || result?.ok === false || result?.returncode || result?.code) entry.retire();
      return result;
    } catch (error) {
      // A cancelled Docker CLI can leave a process inside the container.
      // Discard this lease, without interrupting other callers or retrying it.
      entry.retire();
      throw error;
    } finally {
      if (!--entry.users) {
        if (active.get(key) !== entry) entry.retire();
        else {
          entry.timer = setTimeout(entry.retire, idleMs);
          entry.timer.unref();
          entry.child.unref();
          entry.child.stdin.unref?.();
          entry.child.stdout.unref?.();
        }
      }
    }
  };
}

module.exports = {reusable, createControllerPool, withController:createControllerPool()};
