const crypto = require('node:crypto');
const releaseSeries = require('./runtime/release-series.json');

// Installers and EDA payloads have independent trust roots. A version bump
// must not change which publisher can sign an update for an installed client.
function installerPublicKey(version, channel) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error('Invalid installer version');
  if (channel === 'public') return `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXB0VU6ZmOvOOanU0lYwUra3iPZvxSVln+oTCeZWb6sQ=
-----END PUBLIC KEY-----`;
  if (channel === 'private') return `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAu4kbfc51hkCSvTuwUfRcjc+EPyqx5uTE7pBaZiVibEA=
-----END PUBLIC KEY-----`;
  throw Error('Invalid installer channel');
}

const MANIFEST_NAME = 'release-integrity.json';
const SETUP_MANIFEST_NAME = 'setup-release-integrity.json';
function payload(manifest) {
  if (manifest?.schemaVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(manifest.version || '') || !Array.isArray(manifest.assets) || !manifest.assets.length || manifest.assets.length > 10) throw Error('Invalid release integrity manifest');
  const names = new Set();
  const assets = manifest.assets.map(asset => {
    if (!/^ChipGO-[A-Za-z0-9._-]+\.(exe|zip|dmg)$/.test(asset.name || '') || names.has(asset.name) || !/^[a-f0-9]{64}$/.test(asset.sha256 || '') || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 * 1024 ** 3) throw Error('Invalid signed release asset');
    names.add(asset.name);
    return {name:asset.name,size:asset.size,sha256:asset.sha256};
  }).sort((a,b)=>a.name.localeCompare(b.name));
  return {schemaVersion:1,version:manifest.version,assets};
}
function verifyManifest(manifest, publicKey) {
  const value = payload(manifest);
  if (typeof manifest.signature !== 'string' || !crypto.verify(null,Buffer.from(JSON.stringify(value)),publicKey,Buffer.from(manifest.signature,'base64'))) throw Error('Release signature verification failed');
  return value;
}
function verifyAsset(asset, publicKey) {
  const value = verifyManifest(asset?.integrity,publicKey);
  const signed = value.assets.find(entry => entry.name === asset.name);
  if (!signed || value.version !== asset.version || signed.sha256 !== asset.sha256 || signed.size !== asset.size) throw Error('Asset does not match the signed release');
  return signed;
}
function bindRelease(release, manifest, publicKey) {
  const value = verifyManifest(manifest,publicKey);
  if (!release || value.version !== release.version) throw Error('Signed release version mismatch');
  const assets = [...release.assets.windows,...release.assets.macos];
  for (const asset of assets) {
    const signed = value.assets.find(entry=>entry.name===asset.name);
    if (!signed || signed.size !== asset.size || signed.sha256 !== asset.sha256) throw Error('GitHub asset metadata does not match the signed release');
  }
  for (const asset of assets) asset.integrity = manifest;
  return release;
}
function verifySetupManifest(manifest, version, publicKey, schemaVersion, channel) {
  const {signature, ...payload} = manifest ?? {};
  const previousPrivate = channel === 'private' && payload.channel === undefined &&
    ['1.10.15','1.10.16','1.10.17'].includes(version);
  if ((payload.channel !== channel && !previousPrivate) || payload.version !== version || ![1,2,releaseSeries.schemaVersion].includes(payload.schemaVersion) ||
      (schemaVersion !== undefined && payload.schemaVersion !== schemaVersion) ||
      !Array.isArray(payload.assets) || typeof signature !== 'string' ||
      !crypto.verify(null,Buffer.from(JSON.stringify(payload)),publicKey,Buffer.from(signature,'base64'))) {
    throw Error('Setup release signature verification failed');
  }
  return payload;
}

function matchSetupAsset(asset, payload) {
  const matching = payload.assets.filter(entry => entry?.name === asset.name);
  const [signed] = matching;
  if (!asset.name?.startsWith('ChipGO-' + payload.version + '-') ||
      matching.length !== 1 || signed.size !== asset.size || signed.sha256 !== asset.sha256 ||
      !/^[a-f0-9]{64}$/.test(signed.sha256) || !Number.isSafeInteger(signed.size) ||
      signed.size <= 0 || signed.size >= 2 * 1024 ** 3) {
    throw Error('GitHub setup asset metadata does not match the signed release');
  }
  return signed;
}

function verifySetupAsset(asset, publicKey, target, channel = 'public') {
  const payload = verifySetupManifest(asset.integrity,asset.version,publicKey,releaseSeries.schemaVersion,channel);
  if (!Array.isArray(payload.targets) || !payload.targets.includes(target) ||
      !Array.isArray(payload.modes) || payload.modes.length !== 1 || payload.modes[0] !== 'online') {
    throw Error('Signed release does not support this target');
  }
  return matchSetupAsset(asset,payload);
}

function bindSetupRelease(release, manifest, publicKey, channel = 'public') {
  const payload = verifySetupManifest(manifest,release.version,publicKey,release.setupSchema,channel);
  const candidates = [...release.assets.windows, ...release.assets.linux, ...release.assets.macos];
  for (const asset of candidates) matchSetupAsset(asset,payload);
  if (release.setupSchema === releaseSeries.schemaVersion) {
    for (const asset of candidates) asset.integrity = manifest;
  }
  return release;
}

module.exports = {installerPublicKey,MANIFEST_NAME,SETUP_MANIFEST_NAME,payload,verifyManifest,verifyAsset,bindRelease,bindSetupRelease,verifySetupAsset};
