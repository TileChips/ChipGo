// Node normally resolves bare imports relative to the importing plugin. The
// standalone CLI, detached supervisors and Electron all load the same Host code.
// Redirect only ChipGO's own Harness imports. Never search NODE_PATH or a profile.
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {registerHooks} = require('node:module');

function componentRoot(shell) {
  return ['app.asar', 'app.asar.unpacked'].includes(path.basename(path.dirname(shell)))
    ? path.resolve(shell, '../..') : path.join(shell, '.runtime');
}

function bindRuntime(shell = path.resolve(__dirname, '../..')) {
  const runtime = path.join(componentRoot(shell), 'dsh-runtime');
  const anchor = pathToFileURL(path.join(runtime, 'package.json')).href;
  const modules = pathToFileURL(path.join(runtime, 'node_modules/@deepseek-ai') + path.sep).href;
  const sources = ['../plugins/dsh/agent', '../engine/runner', 'src', 'tests'].map(dir =>
    pathToFileURL(path.join(shell, dir) + path.sep).href);
  // Only the packaged web Host uses the verified preload. Detached tools,
  // Electron and editable source trees keep Node's normal file loader.
  const webHost = path.basename(path.dirname(shell)) === 'app.asar.unpacked' &&
    process.env.EDA_STUDIO_DSH_SHELL === '1' && process.send && require('node:worker_threads').isMainThread &&
    process.argv[1] === path.join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
  const preload = webHost && require('./host-preload.cjs').hostPreload(runtime);
  return registerHooks({
    ...preload,
    resolve(name, context, next) {
      if (preload && name === 'node:fs') return preload.resolve(name, context, next);
      if (!name.startsWith('@deepseek-ai/') || !sources.some(prefix => context.parentURL?.startsWith(prefix)))
        return next(name, context);
      const resolved = next(name, {...context, parentURL: anchor});
      if (!resolved.url.startsWith(modules)) throw Error('Harness import outside managed runtime: ' + name);
      return resolved;
    },
  });
}

module.exports = {bindRuntime, componentRoot};
