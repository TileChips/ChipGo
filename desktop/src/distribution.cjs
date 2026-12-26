const fs = require('node:fs');
const path = require('node:path');
const defaults = require('../harness/repositories.json');

function distribution(resources, repositories = defaults) {
  const marker = resources && path.join(resources,'eda-setup','private-collaborators.txt');
  const entry = marker && fs.lstatSync(marker,{throwIfNoEntry:false});
  if (entry && (!entry.isFile() || fs.readFileSync(marker,'utf8').trim() !== '1')) {
    throw Error('Invalid distribution marker');
  }
  const channel = entry ? 'private' : 'public';
  return {
    channel,
    updates:entry ? repositories.privateDevelopment : repositories.publicRelease,
    toolchain:entry ? repositories.toolchainTesting : repositories.publicRelease,
  };
}
module.exports = {distribution};
