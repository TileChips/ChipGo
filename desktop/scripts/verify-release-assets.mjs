import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {updateIntegrity as integrity} from '../tooling/setup.mjs';
import {requiresSetupRelease} from './verify-setup-release.mjs';

// Verify the entire remote draft before making it public, including retried uploads.
export function releaseAssetNames(version, macFormat = 'dmg+zip', signed = false) {
  if (requiresSetupRelease(version)) {
    throw Error('The legacy publisher cannot certify the four-platform online and offline installer set');
  }
  if (!['dmg+zip','zip'].includes(macFormat)) throw Error('Invalid macOS release format');
  const prefix = `ChipGO-${version}`;
  const expected = [`${prefix}.exe`, 'SHA256SUMS-windows-x64.txt'];
  if(signed)expected.push(integrity.MANIFEST_NAME);
  for (const arch of ['x64', 'arm64']) {
    if (macFormat === 'dmg+zip') expected.push(`${prefix}-macOS-${arch}.dmg`);
    expected.push(`${prefix}-macOS-${arch}.zip`, `SHA256SUMS-macOS-${arch}.txt`);
  }
  return expected.sort();
}

export async function verifyLocalRelease(directory, version, macFormat = 'dmg+zip', signed = false) {
  const expected = releaseAssetNames(version,macFormat,signed);
  if (JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify(expected)) throw Error('Local release must contain exactly the expected Windows and both macOS platform/checksum assets');
  const hashes = new Map();
  for (const name of expected) {
    const file = path.join(directory,name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size) throw Error('Invalid release file: '+name);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    hashes.set(name,{name,size:stat.size,state:'uploaded',digest:'sha256:'+hash.digest('hex')});
  }
  for (const platform of ['windows-x64','macOS-x64','macOS-arm64']) {
    const file = `SHA256SUMS-${platform}.txt`;
    const packages = platform === 'windows-x64' ? expected.filter(x=>x.endsWith('.exe')) : expected.filter(x=>x.includes('-'+platform+'.') && /\.(zip|dmg)$/.test(x));
    const lines = fs.readFileSync(path.join(directory,file),'utf8').trim().split(/\r?\n/);
    const seen = new Set();
    for (const line of lines) {
      const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
      if (!match || !packages.includes(match[2]) || seen.has(match[2]) || hashes.get(match[2]).digest !== 'sha256:'+match[1]) throw Error('Invalid or stale checksum file: '+file);
      seen.add(match[2]);
    }
    if (seen.size !== packages.length) throw Error('Incomplete checksum file: '+file);
  }
  if(signed){
    const manifest=JSON.parse(fs.readFileSync(path.join(directory,integrity.MANIFEST_NAME),'utf8'));
    const value=integrity.verifyManifest(manifest,fs.readFileSync(new URL('../src/release-public-key.pem',import.meta.url)));
    const packages=expected.filter(name=>/\.(exe|zip|dmg)$/.test(name));
    if(value.version!==version || JSON.stringify(value.assets.map(x=>x.name).sort())!==JSON.stringify(packages.sort()))throw Error('Signed package inventory/version mismatch');
    for(const asset of value.assets)if(hashes.get(asset.name).size!==asset.size || hashes.get(asset.name).digest!=='sha256:'+asset.sha256)throw Error('Signed package digest/size mismatch');
  }
  return [...hashes.values()];
}

export async function verifyReleaseAssets(directory, assets, version, macFormat = 'dmg+zip', signed = false) {
  const expected = releaseAssetNames(version,macFormat,signed);
  if(signed)await verifyLocalRelease(directory,version,macFormat,true);
  const sameNames = names => JSON.stringify(names.sort()) === JSON.stringify(expected);
  if (!sameNames(fs.readdirSync(directory))) throw Error('Local release must contain exactly the expected platform/checksum assets');
  if (!Array.isArray(assets) || !sameNames(assets.map(x => x.name))) throw Error('Remote release has missing, duplicate or unexpected assets');
  for (const name of expected) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    const remote = assets.find(x => x.name === name);
    if (!stat.isFile() || remote.state !== 'uploaded' || remote.size !== stat.size || stat.size === 0) throw Error(`Incomplete release asset: ${name}`);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (remote.digest !== `sha256:${hash.digest('hex')}`) throw Error(`Remote SHA256 mismatch: ${name}`);
  }
  return expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  const remote = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const names = await verifyReleaseAssets(process.argv[2], remote.assets, pkg.version,process.argv.includes('--zip')?'zip':'dmg+zip',process.argv.includes('--signed'));
  console.log(`Verified remote size and SHA256 for all ${names.length} release assets`);
}
