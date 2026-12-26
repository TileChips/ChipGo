const {createHash} = require('node:crypto');
const {createReadStream, createWriteStream} = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const {Readable, Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {verifyToolchainManifest,localAssetName} = require('./toolchain-manifest.cjs');
const {publicRelease: RELEASE_REPO, toolchainTesting} = require('../../harness/repositories.json');

const registry = require('./registry.cjs');
const DOWNLOAD_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

async function fileStat(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('Toolchain asset must be a regular file: ' + path.basename(file));
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function matches(file, expected) {
  const stat = await fileStat(file);
  if (!stat || stat.size !== expected.size) return false;
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex') === expected.sha256;
}

async function download(component, appVersion, fetchImpl, signal) {
  const upstream = process.env.CHIPGO_TEST_TOOLCHAIN === '1' ? toolchainTesting : RELEASE_REPO;
  let url = new URL(`https://github.com/${upstream}/releases/download/v${appVersion}/${component.name}`);
  for (let hops = 0; hops < 5; hops++) {
    if (url.protocol !== 'https:' || !DOWNLOAD_HOSTS.has(url.hostname) || url.port || url.username || url.password) {
      throw new Error('Unexpected toolchain download origin');
    }
    const response = await fetchImpl(url, {redirect:'manual', signal});
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Toolchain download redirect has no destination');
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`Toolchain download failed for ${localAssetName(component.name)} (HTTP ${response.status})`);
    }
    return Readable.fromWeb(response.body);
  }
  throw new Error('Too many toolchain download redirects');
}

async function writeVerified(source, destination, expected, temporaryDirectory, signal, onBytes) {
  const temp = path.join(temporaryDirectory, expected.sha256);
  const hash = createHash('sha256');
  let size = 0;
  const check = new Transform({
    transform(bytes, _encoding, callback) {
      size += bytes.length;
      if (size > expected.size) return callback(new Error('Toolchain asset exceeds signed size: ' + localAssetName(expected.name)));
      hash.update(bytes);
      onBytes?.(size);
      callback(null, bytes);
    },
  });
  try {
    await pipeline(source, check, createWriteStream(temp, {flags:'wx', mode:0o600}), {signal});
    if (size !== expected.size || hash.digest('hex') !== expected.sha256) {
      throw new Error('Toolchain asset failed SHA-256 verification: ' + localAssetName(expected.name));
    }
    await fs.rename(temp, destination);
  } finally {
    await fs.rm(temp, {force:true});
  }
}

async function* volumes(files) {
  for (const file of files) yield* createReadStream(file);
}

// Stages verified bytes only. Native adapters own unpacking and provisioning.
// Completing each volume commits it to the content cache so retries reuse it.
async function stageToolchain(manifest, {
  publicKey, appVersion, target, cacheDir, mode, volumeDir,
  fetchImpl = globalThis.fetch, signal, onProgress = () => {}, componentNames, fromRegistry = false,
}) {
  const verified = verifyToolchainManifest(manifest, {publicKey, appVersion, target});
  const components = verified.components.map(component => ({...component, name:localAssetName(component.name)}));
  if (!['offline', 'online'].includes(mode) || (mode === 'offline' && !volumeDir)) {
    throw new Error('Toolchain setup mode or offline directory is missing');
  }
  const selected = componentNames ? components.filter(component => componentNames.includes(component.name)) : components;
  if (componentNames && selected.length !== componentNames.length) {
    throw new Error('Required setup component is missing: ' + componentNames.filter(name => !selected.some(item => item.name === name)).join(', '));
  }
  await fs.mkdir(cacheDir, {recursive:true, mode:0o700});
  const temporaryDirectory = await fs.mkdtemp(path.join(cacheDir, '.staging-'));
  const staged = [];
  const totalBytes = selected.reduce((sum, component) => sum + component.size, 0);
  let verifiedBytes = 0;
  let lastPercent = 0;
  const reportBytes = (name, bytes) => {
    const fraction = bytes / totalBytes;
    const percent = Math.floor(fraction * 100);
    if (percent > lastPercent) {
      lastPercent = percent;
      onProgress({component:name, state:'transferring', fraction});
    }
  };
  try {
    for (const component of selected) {
      signal?.throwIfAborted();
      const destination = path.join(cacheDir, component.sha256);
      const bytesBeforeComponent = verifiedBytes;
      const cachedComponent = await matches(destination, component);
      if (!cachedComponent && fromRegistry && mode === 'online') {
        const layer = await registry.bootstrapLayer(component,fetchImpl,signal);
        await writeVerified(Readable.from(registry.payloadBytes(layer,component)),destination,component,temporaryDirectory,signal,
          bytes => reportBytes(component.name,verifiedBytes+bytes));
        await registry.record(cacheDir,{appVersion,target,name:component.name,size:component.size,sha256:component.sha256});
      } else if (!cachedComponent) {
        const parts = [];
        for (const part of component.parts) {
          signal?.throwIfAborted();
          const cached = path.join(cacheDir, part.sha256);
          if (!await matches(cached, part)) {
            let source;
            if (mode === 'offline') {
              const name = localAssetName(part.name);
              let local = path.join(volumeDir, name);
              let stat = await fileStat(local);
              if (!stat && name !== part.name) {
                local = path.join(volumeDir,part.name);
                stat = await fileStat(local);
              }
              if (!stat) throw new Error('Missing offline volume: ' + localAssetName(part.name));
              if (stat.size !== part.size) throw new Error('Offline volume has the wrong size: ' + localAssetName(part.name));
              source = createReadStream(local);
            } else {
              source = await download(part, appVersion, fetchImpl, signal);
            }
            await writeVerified(source, cached, part, temporaryDirectory, signal,
              bytes => reportBytes(component.name, verifiedBytes + bytes));
          }
          verifiedBytes += part.size;
          reportBytes(component.name, verifiedBytes);
          parts.push(cached);
          onProgress({component:component.name, volume:localAssetName(part.name), state:'verified'});
        }
        if (parts.length > 1) {
          await writeVerified(Readable.from(volumes(parts)), destination, component, temporaryDirectory, signal);
        }
      }
      verifiedBytes = bytesBeforeComponent + component.size;
      reportBytes(component.name, verifiedBytes);
      staged.push({name:component.name, path:destination});
      onProgress({component:component.name, state:'staged'});
    }
    return staged;
  } finally {
    await fs.rmdir(temporaryDirectory);
  }
}

module.exports = {RELEASE_REPO, stageToolchain};
