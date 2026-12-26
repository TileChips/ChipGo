'use strict';

// Offline pins for the linux/amd64 child manifest and its config. Docker
// stores can report any of these IDs for the same locked registry content.
function matchesImage(id, actual, platform = 'linux/amd64') {
  if (actual === id) return true;
  if (platform !== 'linux/amd64') return false;
  const aliases = require('../../../engine/chipgo_engine/docker-identities.json')[id];
  return !!aliases && (actual === aliases.config || actual === aliases.manifest);
}

function localImageId(id, env = process.env) {
  const ids = JSON.parse(env.CHIPGO_DOCKER_IMAGE_IDS || '{}');
  const local = ids[id] ?? id;
  if (!matchesImage(id, local)) throw Error('Unrecognized Docker image ID for '+id);
  return local;
}

module.exports = {matchesImage, localImageId};
