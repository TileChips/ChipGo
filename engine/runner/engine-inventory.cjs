const fs = require('node:fs');
const path = require('node:path');
const files = require('./engine-inventory.json');

function engineFiles(source, profile) {
  const selected = profile?.adapters ? require('../chipgo_engine/flow-providers.json').registeredSources : files;
  if (selected.some(name => !files.includes(name))) throw Error('Unlisted controller source');
  const root = fs.realpathSync(source);
  const missing = selected.filter(name => {
    const file = path.join(root, name);
    return !fs.lstatSync(file, {throwIfNoEntry: false})?.isFile() ||
      path.relative(file, fs.realpathSync(file)) !== '';
  });
  if (missing.length) throw Error('Missing engine release sources: ' + missing.join(', '));
  return selected;
}

function verifyStagedInventory(directory) {
  const expected = new Set(engineFiles(directory));
  function inspect(folder, prefix = '') {
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && [...expected].some(file => file.startsWith(name + '/'))) {
        inspect(path.join(folder, entry.name), name + '/');
      } else if (!entry.isFile() || !expected.has(name)) {
        throw Error('Unexpected packaged engine file: ' + name);
      }
    }
  }
  inspect(directory);
}

// The standalone Node Host reads these files outside ASAR before the engine starts.
const powerHelpers = Object.freeze({
  'workload_sim.py': 'workload_sim.py',
  'window.py': 'power_window.py',
  'clock_activity.py': 'power_activity.py',
});
module.exports = {engineFiles, verifyStagedInventory, powerHelpers};
