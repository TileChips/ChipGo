'use strict';

// Offline pins for the linux/amd64 child manifest and its config. Docker
// stores can report any of these IDs for the same locked registry content.
function matchesImage(id, actual, platform = 'linux/amd64') {
  if (actual === id) return true;
  if (platform !== 'linux/amd64') return false;
  const aliases = require('../chipgo_engine/docker-identities.json')[id];
  return !!aliases && (actual === aliases.config || actual === aliases.manifest);
}

const digest = /^sha256:[a-f0-9]{64}$/;

function runtimeImage(lock) {
  if (!digest.test(lock.image_id) || !/^[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}$/i.test(lock.image))
    throw Error('Invalid locked OCI image');
  const id = lock.image_id;
  return {id,ref:lock.image,config:require('../chipgo_engine/docker-identities.json')[id]?.config ?? id};
}

function validRuntimeReceipt(receipt) {
  const image = receipt?.runtime;
  return digest.test(image?.id) && ['linux/amd64','linux/arm64'].includes(image.platform) &&
    typeof image.python === 'string' && !!image.python;
}

module.exports = {matchesImage, digest, runtimeImage, validRuntimeReceipt};
