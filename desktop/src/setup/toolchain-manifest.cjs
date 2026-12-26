const {verify} = require('node:crypto');
const {readFileSync} = require('node:fs');
const path = require('node:path');

// The signed 1.10.15 catalog and its transport names are immutable. Resolve
// aliases only after verification, never when serializing the signed payload.
const manualAsset = 'chipgo-manuals.json';
const legacyManualAsset = 'chipmind-manuals.json';
const isManual = component => [manualAsset,legacyManualAsset].includes(component.name);
function localAssetName(name) {
  if (name === legacyManualAsset) return manualAsset;
  const volume = name.match(/^((?:[a-z]+-(?:x64|arm64)-)?)(.+)(\.part\d{3})$/);
  return volume?.[2] === legacyManualAsset ? volume[1] + manualAsset + volume[3] : name;
}

const MAC_COMPONENTS = Object.freeze(['lima-runtime.tar','lima-guest.qcow2','orfs-images.tar']);
const SETUP_COMPONENTS = Object.freeze({
  'windows-x64':Object.freeze(['wsl-runtime.msi','wsl-rootfs.tar','orfs-images.tar']),
  'macos-x64':MAC_COMPONENTS,
  'macos-arm64':MAC_COMPONENTS,
  'linux-x64':Object.freeze(['ubuntu-runtime.tar','ubuntu-system-debs.tar','orfs-images.tar']),
});
const TARGETS = Object.freeze(Object.keys(SETUP_COMPONENTS));
const MAX_ASSET_BYTES = 2 * 1024 ** 3 - 1;
const MAX_COMPONENT_BYTES = MAX_ASSET_BYTES * 128;
const SHA256 = /^[a-f0-9]{64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-z][a-z0-9.-]*)?$/;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function isAppVersion(value) {
  return typeof value === 'string' && value.length <= 80 && VERSION.test(value);
}

function readStableSetupPublicKey() {
  return readFileSync(path.join(__dirname, 'stable-public-key.pem'));
}

function readSetupPublicKey(version) {
  assert(isAppVersion(version), 'Invalid setup application version');
  if (version.includes('-')) return readFileSync(path.join(__dirname, 'preview-public-key.pem'));
  const [major, minor] = version.split('.').map(Number);
  const stableSetup = major > 1 || (major === 1 && minor >= 9);
  return stableSetup ? readStableSetupPublicKey() : readFileSync(path.join(__dirname, '../release-public-key.pem'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkedName(name, used) {
  assert(typeof name === 'string' && NAME.test(name) && !name.endsWith('.') && !RESERVED_NAME.test(name),
    'Invalid toolchain asset name');
  const key = name.toLowerCase();
  assert(!used.has(key), 'Duplicate toolchain asset name');
  used.add(key);
  return name;
}

function checkedFile(file, names, maxBytes) {
  const name = checkedName(file?.name, names);
  const {size, sha256} = file;
  assert(Number.isSafeInteger(size) && size > 0 && size <= maxBytes, 'Invalid toolchain asset size');
  assert(typeof sha256 === 'string' && SHA256.test(sha256), 'Invalid toolchain asset SHA-256');
  return {name, size, sha256};
}

function manifestPayload(manifest) {
  const {schemaVersion, appVersion, target, components} = manifest ?? {};
  assert(schemaVersion === 1 && isAppVersion(appVersion) &&
    TARGETS.includes(target), 'Invalid toolchain manifest identity');
  assert(Array.isArray(components) && components.length > 0 && components.length <= 32,
    'Invalid toolchain component inventory');
  const componentNames = new Set();
  const assetNames = new Set();
  const inventory = components.map(component => {
    const file = checkedFile(component, componentNames, MAX_COMPONENT_BYTES);
    assert(Array.isArray(component.parts) && component.parts.length > 0 && component.parts.length <= 128,
      'Invalid toolchain volume inventory');
    const parts = component.parts.map(part => checkedFile(part, assetNames, MAX_ASSET_BYTES));
    assert(parts.reduce((total, part) => total + part.size, 0) === file.size, 'Toolchain volume sizes disagree');
    if (parts.length === 1) assert(parts[0].sha256 === file.sha256, 'Toolchain volume hash disagrees');
    return {...file, parts};
  });
  return {schemaVersion, appVersion, target, components: inventory};
}

function verifyToolchainManifest(manifest, {publicKey, appVersion, target}) {
  const payload = manifestPayload(manifest);
  assert(payload.appVersion === appVersion && payload.target === target, 'Toolchain manifest does not match this installer');
  assert(typeof manifest.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(manifest.signature) &&
    verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(manifest.signature, 'base64')),
    'Toolchain manifest signature verification failed');
  assert(payload.components.filter(isManual).length <= 1, 'Duplicate toolchain manual catalog');
  return payload;
}

function verifySetupToolchain(manifest, options) {
  const payload = verifyToolchainManifest(manifest, options);
  if (options.requireManuals && !payload.components.some(isManual))
    throw Error('Missing toolchain manuals: chipgo-manuals.json');
  for (const name of SETUP_COMPONENTS[payload.target]) {
    assert(payload.components.some(component => component.name === name),
      'Missing '+payload.target+' setup component: '+name);
  }
  assert(payload.components.filter(isManual).length <= 1, 'Duplicate toolchain manual catalog');
  return payload;
}

module.exports = {manualAsset, legacyManualAsset, isManual, localAssetName, TARGETS, SETUP_COMPONENTS, MAX_ASSET_BYTES, isAppVersion, readSetupPublicKey, readStableSetupPublicKey,
  manifestPayload, verifyToolchainManifest, verifySetupToolchain};
