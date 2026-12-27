'use strict';

// Native setup consumes a release description, never mutable lockfile objects.
const release = require('../engine-release.cjs');
const {containerPath, dockerCommand} = require('../docker-command.cjs');
const {id, digest} = require('../controller.json');

module.exports = {
  version: require('../engine-version.json').version,
  controller: Object.freeze({id, digest}),
  requiredFiles: Object.freeze([...require('../engine-inventory.json')]),
  containerPath,
  dockerCommand,
  engineIdentity: release.engineIdentity,
  instanceWorkspace: release.instanceWorkspace,
  packagedEngine: release.packagedEngine,
  publishEngine: release.publishEngine,
  runtimeRoot: release.runtimeRoot,
  verifiedEngine: release.verifiedEngine,
};
