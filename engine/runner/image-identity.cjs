'use strict';

// Offline pins for the linux/amd64 child manifest and its config. Docker
// stores can report any of these IDs for the same locked registry content.
function matchesImage(id, actual, platform = 'linux/amd64') {
  if (actual === id) return true;
  if (platform !== 'linux/amd64') return false;
  const aliases = require('../chipgo_engine/docker-identities.json')[id];
  return !!aliases && (actual === aliases.config || actual === aliases.manifest);
}

function localImageId(id, env = process.env) {
  const ids = JSON.parse(env.CHIPGO_DOCKER_IMAGE_IDS || '{}');
  const local = ids[id] ?? id;
  if (!matchesImage(id, local)) throw Error('Unrecognized Docker image ID for '+id);
  return local;
}

const repository = 'ericyexuanzhe/chipgo-toolchain';
const registry = 'docker.io/' + repository;
const digest = /^sha256:[a-f0-9]{64}$/;

function runtimeImages(lock) {
  const dist=lock.distribution??{};
  const repository=dist.repository??registry;
  if (!/^[a-z0-9][a-z0-9.:/_-]+$/i.test(repository)) throw Error('Invalid toolchain repository');
  return [[lock.image_id,dist.imageDigest],[lock.simulation_image_id,dist.simulationDigest]].map(([id,manifest],index)=>{
    if (!digest.test(id) || !digest.test(manifest??id)) throw Error('Invalid locked OCI digest');
    return {id,ref:repository+'@'+(manifest??id),simulation:index===1};
  });
}

module.exports = {matchesImage, localImageId, registry, repository, digest, runtimeImages};
