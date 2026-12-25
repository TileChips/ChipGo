const fs = require('node:fs');
const path = require('node:path');
const {EDA_RUNTIME_RELATIVE} = require('./runtime-paths.cjs');

function isEngineRoot(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return false;
  try {
    return fs.statSync(path.join(directory, 'desktop/eda/engine.py')).isFile();
  } catch {
    return false;
  }
}

function workspaceBinding(directory) {
  if (!isEngineRoot(directory)) throw Error('Invalid EDA engine directory');
  const requested = fs.realpathSync(directory);
  const runtime = path.join(requested, EDA_RUNTIME_RELATIVE);
  const actual = fs.lstatSync(runtime, {throwIfNoEntry: false}) && fs.realpathSync(runtime);
  if (actual && path.relative(runtime, actual) !== '') {
    const owner = path.resolve(actual, '../../..');
    // A shared runtime has an identifiable owner only when its real path is
    // the standard runtime path of another complete EDA checkout.
    if (path.relative(path.join(owner, EDA_RUNTIME_RELATIVE), actual) === '' &&
        isEngineRoot(owner)) {
      return {workspace: owner, requested, reason: 'shared-runtime-owner'};
    }
  }
  return {workspace: requested};
}

module.exports = {isEngineRoot, workspaceBinding};
