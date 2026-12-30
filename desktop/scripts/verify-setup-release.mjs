import {createHash, verify} from 'node:crypto';
import {createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {manifest as toolchain, releaseSeries} from '../tooling/setup.mjs';
import {PDK_PLATFORMS, isOrfsPdk} from '../../engine/runner/platforms.mjs';
import {isNewerVersion} from '../../plugins/dsh/workbench/tooling.mjs';
import {NATIVE_SETUP_SCHEMA, NATIVE_SETUP_TARGETS, SETUP_INTEGRITY, SETUP_MODES as MODES, isSetupVersion, setupInstallerName} from '../../plugins/dsh/shared/setup-release-contract.mjs';

export const QUALIFICATION = 'setup-qualification.json';
export const INTEGRITY = SETUP_INTEGRITY;
const HASH = /^[a-f0-9]{64}$/;

export async function requireUbuntuSetupHost() {
  const release = await fs.readFile('/etc/os-release','utf8');
  if (!/^ID=(?:ubuntu|"ubuntu")$/m.test(release) || !/^VERSION_ID=(?:26\.04|"26\.04")$/m.test(release)) {
    throw Error('Linux setup builds and qualification require Ubuntu 26.04 LTS x64');
  }
}

function usesWindowsAndUbuntu(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 9);
}

function needsPublicQualification(version) {
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
  return major > 1 || (major === 1 && (minor > 9 || (minor === 9 && patch >= 5)));
}
const REQUIRED_STABLE_TARGETS = ['windows-x64', 'macos-x64', 'macos-arm64'];

export function setupBuildSelection(version, includeUbuntu = false, schemaVersion = 2) {
  if (schemaVersion === NATIVE_SETUP_SCHEMA && toolchain.isAppVersion(version)) {
    return {targets:NATIVE_SETUP_TARGETS, modes:['online']};
  }
  if (!toolchain.isAppVersion(version) || !requiresSetupRelease(version)) throw Error('A setup release version is required');
  const targets = usesWindowsAndUbuntu(version) ? ['windows-x64', 'linux-x64'] :
    [...REQUIRED_STABLE_TARGETS, ...(includeUbuntu ? ['linux-x64'] : [])];
  return releaseSelection({schemaVersion:2,targets,modes:['online']},version);
}

export function requiresSetupRelease(version) {
  return isSetupVersion(version);
}

export function installerName(version, target, mode, schemaVersion) {
  if (!toolchain.isAppVersion(version) || !toolchain.TARGETS.includes(target) || !MODES.includes(mode)) {
    throw new Error('Invalid setup installer identity');
  }
  return setupInstallerName(version, target, mode, schemaVersion);
}

async function readAsset(directory, name) {
  const file = path.join(directory, name);
  const info = await fs.lstat(file);
  if (!info.isFile() || !info.size || info.size > toolchain.MAX_ASSET_BYTES) {
    throw new Error('Invalid setup release asset: ' + name);
  }
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return {name, size:info.size, sha256:hash.digest('hex')};
}

async function jsonAsset(directory, name) {
  const file = path.join(directory, name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 ** 2) throw new Error('Invalid setup metadata: ' + name);
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

function releaseSelection(qualification, version) {
  if (qualification.schemaVersion === NATIVE_SETUP_SCHEMA) {
    const {targets, modes} = qualification;
    if (!Array.isArray(targets) || targets.length !== NATIVE_SETUP_TARGETS.length ||
        NATIVE_SETUP_TARGETS.some(target => !targets.includes(target)) ||
        !Array.isArray(modes) || modes.length !== 1 || modes[0] !== 'online') {
      throw Error('Expected Windows, Apple Silicon and Ubuntu online installers');
    }
    return {targets:NATIVE_SETUP_TARGETS, modes:['online']};
  }
  const windowsUbuntu = usesWindowsAndUbuntu(version);
  if (qualification.schemaVersion === 1 && /^1\.8\./.test(version)) {
    return {targets:toolchain.TARGETS, modes:MODES};
  }
  const {targets, modes} = qualification;
  const valid = (items, supported) => Array.isArray(items) && items.length > 0 &&
    new Set(items).size === items.length && items.every(item => supported.includes(item));
  if (qualification.schemaVersion !== 2 || !valid(targets,toolchain.TARGETS) || !valid(modes,MODES)) {
    throw new Error('Invalid setup release targets or modes');
  }
  if (windowsUbuntu && (targets.length !== 2 || !targets.includes('windows-x64') ||
      !targets.includes('linux-x64') || modes.length !== 1 || modes[0] !== 'online')) {
    throw new Error(`v${version} requires both the Windows and Ubuntu online installers`);
  }
  if (!windowsUbuntu && !version.includes('-') && REQUIRED_STABLE_TARGETS.some(target => !targets.includes(target))) {
    throw new Error(`v${version} requires Windows x64, macOS Intel and macOS Apple Silicon installers`);
  }
  return {
    targets:toolchain.TARGETS.filter(target => targets.includes(target)),
    modes:MODES.filter(mode => modes.includes(mode)),
  };
}

export async function setupReleaseInventory(directory, {version, sourceCommit, publicKey, schemaVersion, signed = true, privateCollaborators = false}) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('A source commit is required');
  const entries = new Map();
  async function add(name) {
    if (entries.has(name.toLowerCase())) throw new Error('Duplicate setup asset: ' + name);
    const value = await readAsset(directory, name);
    entries.set(name.toLowerCase(), value);
    return value;
  }
  const qualification = await jsonAsset(directory, QUALIFICATION);
  if (schemaVersion === NATIVE_SETUP_SCHEMA && releaseSeries.channel !== (privateCollaborators ? 'private' : 'public')) {
    throw Error('Signing channel differs from release source');
  }
  if (qualification.privateCollaborators !== (privateCollaborators ? true : undefined)) {
    throw new Error('Setup qualification does not match the requested distribution');
  }
  if (schemaVersion !== undefined && qualification.schemaVersion !== schemaVersion) {
    throw Error('Qualification uses a different packaging protocol');
  }
  const native = qualification.schemaVersion === NATIVE_SETUP_SCHEMA;
  const {targets, modes} = releaseSelection(qualification, version);
  await add(QUALIFICATION);
  if (qualification.version !== version ||
      qualification.sourceCommit !== sourceCommit || !Array.isArray(qualification.runs) ||
      qualification.runs.length !== targets.length * modes.length) {
    throw new Error('A clean-device qualification run from this source commit is required for each installer');
  }
  for (const target of targets) {
    const manifestTarget = native && target === 'macos-arm64' ? 'linux-x64' : target;
    const name = `toolchain-${manifestTarget}.json`;
    const manifestFile = entries.get(name) ?? await add(name);
    const manifest = toolchain.verifySetupToolchain(await jsonAsset(directory, name),
      {appVersion:native ? releaseSeries.toolchainManifestVersion : version, target:manifestTarget, publicKey});
    for (const component of native ? [] : manifest.components) {
      for (const part of component.parts) {
        const sharedVolume = qualification.schemaVersion === 2 && part.name === 'chipgo-manuals.json.part001';
        const volume = (sharedVolume && entries.get(part.name.toLowerCase())) || await add(part.name);
        if (volume.sha256 !== part.sha256 || volume.size !== part.size) {
          throw new Error('Offline volume differs from signed manifest: ' + part.name);
        }
      }
    }
    for (const mode of modes) {
      const installer = await add(installerName(version, target, mode, qualification.schemaVersion));
      const matching = qualification.runs.filter(run => run?.target === target && run?.mode === mode);
      const [run] = matching;
      if (matching.length !== 1 || !validSetupQualificationRun(run, {installer, manifestFile, mode,
        schemaVersion:qualification.schemaVersion, version, privateCollaborators})) {
        throw new Error('Setup qualification failed or does not match the installer: ' + target + '/' + mode);
      }
    }
  }
  const names = [...entries.values()].map(row => row.name);
  if (signed) names.push(INTEGRITY);
  if (JSON.stringify((await fs.readdir(directory)).sort()) !== JSON.stringify(names.sort())) {
    throw new Error('Setup release directory contains unexpected assets');
  }
  const selection = qualification.schemaVersion >= 2 ? {targets, modes} : {};
  const payload = {schemaVersion:qualification.schemaVersion, version, sourceCommit, channel:privateCollaborators ? 'private' : 'public', ...selection,
    assets:[...entries.values()].sort((a,b) => a.name.localeCompare(b.name,'en'))};
  return payload;
}

export function validSetupQualificationRun(run, {installer, manifestFile, mode, schemaVersion = 2, version = '', privateCollaborators = false}) {
  const native = schemaVersion === NATIVE_SETUP_SCHEMA;
  if (native && run?.channel !== (privateCollaborators ? "private" : "public")) return false;
  const strict = native || needsPublicQualification(version);
  const freshInstall = run?.cleanDevice === true || (schemaVersion === 2 &&
    run?.cleanProfile === true && run?.freshToolchain === true);
  if ((!privateCollaborators || native) && strict && (run?.cleanDevice !== true ||
      run.verifiedPayloadCache !== false || run.defaultSystemPolicy !== true)) return false;
  if ((privateCollaborators || strict) && !(native && version === releaseSeries.firstVersion) &&
      (!/^\d+\.\d+\.\d+$/.test(run?.upgrade?.fromVersion ?? '') ||
      !isNewerVersion(version, run.upgrade.fromVersion) ||
      run.upgrade.hostReady !== true || run.upgrade.workbenchReady !== true ||
      run.upgrade.dataPreserved !== true)) return false;
  const verdict = run?.verdict;
  const lvsAccepted = verdict?.lvsMode==='skipped_non_native'
    ? verdict.lvsPassed===null && isOrfsPdk(verdict.platform) && PDK_PLATFORMS[verdict.platform].capabilities.nativeLvs===false
    : verdict?.lvsPassed===true && [undefined,'full','macro_blackbox'].includes(verdict.lvsMode);
  return run?.installerSha256 === installer.sha256 && run.toolchainManifestSha256 === manifestFile.sha256 &&
    freshInstall && run.network === (mode === 'offline' ? 'disconnected' : 'connected') &&
    run.hostReady === true && run.workbenchReady === true &&
    run.verdict?.passed === true && run.verdict?.verifierExit === 0 &&
    run.verdict?.drcPassed === true && lvsAccepted &&
    HASH.test(run.verdict?.gdsSha256 ?? '') && HASH.test(run.verdict?.reportSha256 ?? '');
}

export async function verifySetupRelease(directory, options) {
  const payload = await setupReleaseInventory(directory, options);
  const manifest = await jsonAsset(directory, INTEGRITY);
  const {signature, ...signed} = manifest;
  const canonical = Buffer.from(JSON.stringify(payload));
  if (JSON.stringify(signed) !== canonical.toString() || typeof signature !== 'string' ||
      !verify(null, canonical, options.installerPublicKey ?? options.publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('Setup release signature verification failed');
  }
  const integrity = await readAsset(directory, INTEGRITY);
  return [...payload.assets, integrity].map(row => ({name:row.name, size:row.size, digest:'sha256:' + row.sha256}));
}

export function setupToolchainAsset(name) {
  return /^toolchain-[a-z0-9-]+\.json$|\.part\d{3}$/.test(name);
}

// Sign and verify the full inventory locally. Only the installers are assets.
export function installerUploads(rows, version, schemaVersion) {
  return NATIVE_SETUP_TARGETS.map(target => {
    const name = setupInstallerName(version,target,'online',schemaVersion);
    const matches = rows.filter(row => row.name === name);
    if (matches.length !== 1) throw Error('Missing or duplicate installer: '+name);
    return matches[0];
  });
}

export function verifySetupUpload(expected, uploaded) {
  if (!Array.isArray(uploaded) || uploaded.length !== expected.length) {
    throw new Error('Incomplete setup asset upload');
  }
  const remote = new Map(uploaded.map(asset => [asset.name, asset]));
  for (const row of expected) {
    const asset = remote.get(row.name);
    if (asset?.state !== 'uploaded' || asset.size !== row.size || asset.digest !== row.digest) {
      throw new Error('Remote setup asset differs: ' + row.name);
    }
  }
}
