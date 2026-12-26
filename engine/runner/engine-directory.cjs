const fs = require('node:fs');
const path = require('node:path');

// Workspaces keep their historical state path. Only a source checkout has
// the split Python tree. An installed engine always uses its sealed inventory.
function engineDirectory(workspace, paths = path) {
  const installed = paths.join(workspace, 'desktop', 'eda');
  if (fs.existsSync(paths.join(installed, 'orfs-lock.json'))) return installed;
  const source = paths.join(workspace, 'engine', 'chipgo_engine');
  return fs.existsSync(paths.join(source, 'engine.py')) &&
    fs.existsSync(paths.join(workspace, 'engine', 'runner', 'package.json'))
    ? source
    : installed;
}

module.exports = {engineDirectory};
