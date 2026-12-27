'use strict';

// A single DSH process owns one Host. The standalone plugin has no native
// permissions. Only the managed Node preload installs Desktop capabilities.
const HOST_API = 1;
let host = Object.freeze({
  api: HOST_API,
  kind: 'community',
  inTrial: () => Boolean(process.env.CHIPGO_COMPONENT_TRIAL),
  fingerprintFiles: Object.freeze([]),
});

function installHost(provider) {
  if (provider?.api !== HOST_API) throw Error('Unsupported ChipGO Host API version');
  if (host.kind !== 'community') throw Error('ChipGO Host already installed');
  if (
    provider.kind !== 'desktop' ||
    !['inTrial', 'startApi', 'legacySessionDiagnostic', 'createManualLibrary'].every(
      (key) => typeof provider[key] === 'function',
    ) ||
    !provider.bootstrap ||
    !provider.bundledSkills ||
    !Array.isArray(provider.fingerprintFiles) ||
    typeof provider.sessionStore?.deleteSession !== 'function' ||
    typeof provider.sessionStore?.locateSessionDirectory !== 'function'
  )
    throw Error('Incomplete ChipGO Desktop Host');
  host = Object.freeze({
    ...provider,
    fingerprintFiles: Object.freeze([...provider.fingerprintFiles]),
  });
}

function getHost() {
  return host;
}
function inTrial() {
  return host.inTrial();
}

module.exports = {HOST_API, getHost, installHost, inTrial};
