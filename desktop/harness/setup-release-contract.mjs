import releaseSeries from './release-series.json' with {type:'json'};

export const SETUP_INTEGRITY = 'setup-release-integrity.json';
export const SETUP_MODES = ['online', 'offline'];
export const NATIVE_SETUP_SCHEMA = releaseSeries.schemaVersion;
export const NATIVE_SETUP_TARGETS = ['windows-x64', 'macos-arm64', 'linux-x64'];
export const SETUP_EXTENSIONS = {
  'windows-x64': 'exe',
  'macos-x64': 'pkg',
  'macos-arm64': 'pkg',
  'linux-x64': 'deb',
};

// Legacy releases did not explicitly identify the installer format.
export function isSetupVersion(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 8);
}

export function setupInstallerName(version, target, mode, schemaVersion) {
  if (schemaVersion === NATIVE_SETUP_SCHEMA && target === 'macos-arm64') {
    return `ChipGO-${version}-macOS-arm64.dmg`;
  }
  return `ChipGO-${version}-${target}-${mode}.${SETUP_EXTENSIONS[target]}`;
}

export function setupInstallerIdentity(name, version, schemaVersion) {
  const native = schemaVersion === NATIVE_SETUP_SCHEMA;
  for (const target of native ? NATIVE_SETUP_TARGETS : Object.keys(SETUP_EXTENSIONS)) {
    for (const mode of native ? ['online'] : SETUP_MODES) {
      if (name === setupInstallerName(version, target, mode, schemaVersion)) {
        const [platform, arch] = target.split('-');
        return {platform, arch, target, mode, kind:name.split('.').at(-1)};
      }
    }
  }
  return null;
}
