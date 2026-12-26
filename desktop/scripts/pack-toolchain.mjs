import {createHash, sign, verify} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import integrity from '../src/setup/toolchain-manifest.cjs';
import manuals from '../src/manual-library.cjs';

const VOLUME_SIZE = 256 * 1024 ** 2;
const catalog = new URL('../../toolchain/'+manuals.asset,import.meta.url);
const engineLock = new URL('../../engine/chipgo_engine/orfs-lock.json',import.meta.url);

async function checkedCatalog(file, lockFile) {
  const raw = await fs.readFile(file);
  manuals.decodeBundle(raw);
  const {toolchain} = JSON.parse(raw);
  const lock = JSON.parse(await fs.readFile(lockFile,'utf8'));
  if (toolchain?.image_id !== lock.image_id || toolchain?.simulation_image_id !== lock.simulation_image_id)
    throw Error('Refresh the offline manual reference for the locked toolchain images');
  return raw;
}

// A previous manifest can still have a valid signature and the same version.
// Its signed catalog digest binds the installer to a specific pair of images.
export async function verifyInstallerToolchain(manifest, options, lockFile = engineLock) {
  const {components} = integrity.verifySetupToolchain(manifest,{...options,requireManuals:true});
  const entry = components.find(manuals.isManual);
  const raw = await checkedCatalog(catalog,lockFile);
  // Verify the exact bytes signed for the original catalog, including spelling.
  const signed = entry.name === integrity.legacyManualAsset
    ? Buffer.from(raw.toString('utf8').replaceAll('ChipGO','ChipMind').replaceAll('0.30.12-chipgo.1','0.30.12-chipmind.1'))
    : raw;
  if (entry.size !== signed.length || entry.sha256 !== createHash('sha256').update(signed).digest('hex'))
    throw Error('Signed installer manifest does not match the toolchain catalog');
}

export async function packToolchain({appVersion, target, files, output, privateKey, publicKey, volumeSize = VOLUME_SIZE}) {
  // Full setup payloads always include the offline library in the signed volumes.
  if (integrity.SETUP_COMPONENTS[target]?.every(name=>files.some(file=>path.basename(file)===name))) {
    let library=files.find(file=>path.basename(file)===manuals.asset);
    if (!library) {
      library=fileURLToPath(catalog);
      files=[...files,library];
    }
    await checkedCatalog(library,engineLock);
  }
  if (!integrity.TARGETS.includes(target) || !Number.isSafeInteger(volumeSize) ||
    volumeSize < 1 || volumeSize > integrity.MAX_ASSET_BYTES || files.length < 1 || files.length > 32) {
    throw new Error('Invalid toolchain pack options');
  }
  const challenge = Buffer.from('ChipGO toolchain release key');
  const proof = sign(null, challenge, privateKey);
  if (proof.length !== 64 || !verify(null, challenge, publicKey, proof)) {
    throw new Error('Release key does not match the pinned Ed25519 public key');
  }
  const names = new Set();
  const inputs = [];
  for (const file of files) {
    const name = path.basename(file);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !stat.size || stat.size > volumeSize * 128 ||
      !/^[a-z0-9][a-z0-9._-]{0,110}$/i.test(name) || name.endsWith('.') || names.has(name.toLowerCase())) {
      throw new Error('Invalid or duplicate toolchain component: ' + name);
    }
    names.add(name.toLowerCase());
    inputs.push({file, name, size:stat.size});
  }
  // Exclusive creation prevents signing a mix of stale and current volumes.
  await fs.mkdir(output, {mode:0o700});
  const written = [];
  try {
    const components = [];
    for (const {file, name, size} of inputs) {
      const whole = createHash('sha256');
      const parts = [];
      for (let start = 0, number = 1; start < size; start += volumeSize, number++) {
        const prefix = appVersion.includes('-') && name === 'orfs-images.tar' ? name : `${target}-${name}`;
        const volumeName = `${prefix}.part${String(number).padStart(3, '0')}`;
        const destination = path.join(output, volumeName);
        const partSize = Math.min(volumeSize, size - start);
        const partHash = createHash('sha256');
        let bytes = 0;
        const hash = new Transform({transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          whole.update(chunk);
          partHash.update(chunk);
          callback(null, chunk);
        }});
        written.push(destination);
        await pipeline(createReadStream(file, {start, end:start + partSize - 1}), hash,
          createWriteStream(destination, {flags:'wx', mode:0o600}));
        if (bytes !== partSize) throw new Error('Toolchain component changed while packing: ' + name);
        parts.push({name:volumeName, size:partSize, sha256:partHash.digest('hex')});
      }
      components.push({name, size, sha256:whole.digest('hex'), parts});
    }
    const payload = integrity.manifestPayload({schemaVersion:1, appVersion, target, components});
    const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
    const manifest = {...payload, signature};
    integrity.verifyToolchainManifest(manifest, {publicKey, appVersion, target});
    const manifestPath = path.join(output, `toolchain-${target}.json`);
    written.push(manifestPath);
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', {flag:'wx'});
    return manifestPath;
  } catch (error) {
    for (const file of written) await fs.rm(file, {force:true});
    await fs.rmdir(output);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const {values} = parseArgs({options:{
    target:{type:'string'}, output:{type:'string'}, key:{type:'string'}, component:{type:'string',multiple:true},
  }});
  if (!values.target || !values.output || !values.key || !values.component?.length) {
    throw new Error('Usage: pack-toolchain.mjs --target <platform-arch> --output <new-directory> --key <signing-key> --component <archive> [--component <archive>...]');
  }
  const appVersion = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url))).version;
  const privateKey = await fs.readFile(values.key);
  const publicKey = integrity.readSetupPublicKey(appVersion);
  console.log(await packToolchain({appVersion, target:values.target, output:values.output,
    privateKey, publicKey, files:values.component}));
}
