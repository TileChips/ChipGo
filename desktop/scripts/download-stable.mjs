import {createHash, verify} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {createWriteStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';

// This script also runs standalone when fetched by the one-line installers.
const repository = 'TileChips/ChipGO';
const legacyKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAyxz8hth6Y/u8dIXOeqvnCrAivsODlXyMhoUTXz81+GE=
-----END PUBLIC KEY-----`;
// Native installer inventories are pinned by channel, independently of the EDA toolchain.
const publicReleaseKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXB0VU6ZmOvOOanU0lYwUra3iPZvxSVln+oTCeZWb6sQ=
-----END PUBLIC KEY-----`;
const privateReleaseKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAu4kbfc51hkCSvTuwUfRcjc+EPyqx5uTE7pBaZiVibEA=
-----END PUBLIC KEY-----`;
const downloadHosts = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];

export function stableInstaller(manifest, version, target, publicKey, channel = 'public') {
  if (!['public', 'private'].includes(channel)) throw Error('Invalid release channel');
  publicKey ??= manifest?.schemaVersion === 3
    ? (channel === 'public' ? publicReleaseKey : privateReleaseKey) : legacyKey;
  const suffix = {'windows-x64':'windows-x64-online.exe', 'linux-x64':'linux-x64-online.deb',
    'macos-arm64':'macOS-arm64.dmg'}[target];
  if (!suffix || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid installer target or version');
  const {signature, ...payload} = manifest ?? {};
  const previousPrivate = channel === 'private' && payload.channel === undefined && ['1.10.15','1.10.16','1.10.17'].includes(version);
  if ((payload.channel !== channel && !previousPrivate) || payload.version !== version || ![1, 2, 3].includes(payload.schemaVersion) ||
      (target === 'macos-arm64' && payload.schemaVersion !== 3) ||
      (payload.schemaVersion === 3 && (!Array.isArray(payload.targets) || !payload.targets.includes(target) ||
        payload.modes?.length !== 1 || payload.modes[0] !== 'online')) ||
      typeof signature !== 'string' || !verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(signature,'base64')) || !Array.isArray(payload.assets)) {
    throw Error('Invalid signed setup release manifest');
  }
  const name = `ChipGO-${version}-${suffix}`;
  const entries = payload.assets.filter(asset => asset?.name === name);
  const [asset] = entries;
  if (entries.length !== 1 || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 * 1024 ** 3) {
    throw Error('The signed release does not contain the requested installer');
  }
  return asset;
}

async function fetchAsset(url, timeout) {
  for (let hops = 0; hops < 5; hops++) {
    if (url.protocol !== 'https:' || !downloadHosts.includes(url.hostname) || url.port || url.username || url.password) throw Error('Unexpected download origin');
    const response = await fetch(url,{redirect:'manual',signal:timeout});
    if ([301,302,303,307,308].includes(response.status)) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next) throw Error('Missing download redirect');
      url = new URL(next,url);
      continue;
    }
    if (!response.ok || !response.body) throw Error(`Release download failed (HTTP ${response.status})`);
    return response;
  }
  throw Error('Too many release redirects');
}

export function receiptFromNotes(body) {
  const entry = /<!-- chipgo-integrity:([A-Za-z0-9+/=]+) -->/.exec(body || '');
  if (!entry) return null;
  if (entry[1].length > 1024*1024) throw Error('Oversized release receipt');
  return JSON.parse(Buffer.from(entry[1],'base64').toString('utf8'));
}

// GitHub strips HTML comments from its rendered release page. The verification
// link carries the same signed receipt when the API is rate limited.
export async function pageReceipt() {
  const response = await fetchAsset(new URL('https://github.com/'+repository+'/releases/latest'),AbortSignal.timeout(15000));
  const url = new URL(response.url);
  const tag = /^\/TileChips\/ChipGo\/releases\/tag\/v(\d+\.\d+\.\d+)$/i.exec(url.pathname);
  if (url.hostname !== 'github.com' || !tag) throw Error('Unexpected stable release page');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    bytes += chunk.length;
    if (bytes > 4*1024*1024) throw Error('Release page exceeds 4 MiB');
    chunks.push(chunk);
  }
  const entry = /[?]chipgo-receipt=([A-Za-z0-9_-]+)#verify-downloads/.exec(Buffer.concat(chunks).toString('utf8'));
  if (!entry || entry[1].length > 1024*1024) throw Error('Missing or oversized release receipt');
  return {version:tag[1],manifest:JSON.parse(Buffer.from(entry[1],'base64url').toString('utf8'))};
}

async function latestInstaller(target, output) {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`,{signal:AbortSignal.timeout(10000)});
  if (response.status === 403 || response.status === 429) {
    await response.body?.cancel();
    output.write(`GitHub API returned HTTP ${response.status}. Checking the signed release manifest directly...\n`);
    const {version,manifest} = await pageReceipt();
    const asset = stableInstaller(manifest,version,target);
    return {version,asset};
  }
  if (!response.ok) throw Error(`Could not check the latest ChipGO release (HTTP ${response.status})`);
  const release = await response.json();
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) throw Error('No public stable release is available');
  const manifest = receiptFromNotes(release.body);
  const version = release.tag_name.slice(1);
  return {version,asset:stableInstaller(manifest,version,target)};
}

// Half-block rendering of docs/brand/chipgo/chipgo-lockup-dark.svg.
// Each painted cell of the folded G uses a color sampled from the original.
// Keep this self-contained so installation needs neither fonts nor another fetch.
const mark = [
  ['   ▄▄████▄▄',    '3ddef0 68eefc 57d8f4 59caf6 58baf5 64adf4 97aff5 949ff3'],
  [' ▄██████████▄',  '30d1ed 5ae5f6 7ff2f9 74eff8 6ae6f7 59cdf4 4eabf0 558ce9 6b7fe6 8a7be7 a889f1 9e7ef5'],
  ['▄████▀   ▀▀▀▀',  '2dcbee 53e6f9 5be5f3 4fdff5 34c5f5 35c0f0 4941d5 7948dc 8e62e7 cc89ff'],
  ['████   ▄▄▄▄▄▄',  '20c9ee 24d2eb 2fcdfd 29abf9 16acf2 1e98ff 2777f8 3b65f7 4d52f5 6e43f4'],
  ['████   ▀█████',  '15bbee 26b7f6 4bc4ff 47b9fb 19a0f3 2284fb 316bf8 4758f6 604af5 8f41ff'],
  [' ████▄▄▄▄▄▄▄',   '1189fb 1e8ef9 2693fb 2780f7 3562f5 3a5ef3 4a55f1 7a5ef4 a868f7 bd6cf7 b861f3'],
  ['  ▀█████████',   '106df1 1765f0 1a64f0 235df0 3e55f2 695af6 a072f9 ca8efa d791fc d97afa'],
  ['    ▀▀▀▀▀▀',     '1849e9 2244e8 3641eb 483bec 6036ef 762eee'],
];

const wordmark = [
  [' ▄▄████▄▄  ██      ██',           '  ▄▄████▄▄    ▄▄████▄▄'],
  ['▄██▀  ▀▀▀  ██▄▄▄▄  ▄▄  ▄▄▄▄▄▄',   '▄██▀   ▀▀▀  ▄██▀   ▀██▄'],
  ['██         ██▀▀▀██ ██  ██▀▀▀██▄', '██   ▄▄▄▄▄  ██       ██'],
  ['██         ██   ██ ██  ██    ██', '██   ▀▀▀██  ██       ██'],
  ['▀██▄  ▄▄▄  ██   ██ ██  ██▄▄▄██▀', '▀██▄  ▄▄██  ▀██▄   ▄██▀'],
  [' ▀▀████▀▀  ▀▀   ▀▀ ▀▀  ██▀▀▀▀',   '  ▀▀████▀     ▀▀████▀▀'],
  ['                       ██',       ''],
];

function ink(rgb, depth) {
  if (depth < 4) return '';
  if (depth >= 24) return `\x1b[38;2;${rgb.join(';')}m`;
  if (depth >= 8) {
    const [r,g,b] = rgb.map(value => Math.round(value / 51));
    return `\x1b[38;5;${16 + 36*r + 6*g + b}m`;
  }
  return rgb[1] >= 170 ? '\x1b[96m' : rgb[0] >= 120 ? '\x1b[95m' : '\x1b[94m';
}

// The GO lettering uses the three stops of the brand's diagonal gradient.
const cyan = [54,215,255], blue = [102,141,255], violet = [177,129,255];
function goColor(t) {
  const [start,end,fraction] = t < 0.5 ? [cyan,blue,2*t] : [blue,violet,2*t-1];
  return start.map((v,i) => Math.round(v + (end[i] - v) * fraction));
}

export function installationBanner(output = process.stderr, env = process.env) {
  const message = 'ChipGO installed successfully.';
  if (!output.isTTY || env.TERM === 'dumb') return message + '\n';
  const depth = env.NO_COLOR ? 1 : output.getColorDepth?.() ?? 1;
  const reset = depth >= 4 ? '\x1b[39m' : '';
  const width = output.columns || 80;
  if (width < 60) {
    const name = `Chip${ink(cyan,depth)}G${ink(violet,depth)}O${reset}`;
    return name + (width > message.length ? ' installed successfully.\n' : ' installed.\n');
  }

  const full = width >= 76;
  const rows = mark.map(([shape,palette],y) => {
    const colors = palette.split(' ');
    const icon = full ? shape.replace(/[^ ]/g, c => {
      const rgb = colors.shift().match(/../g).map(pair => parseInt(pair,16));
      return ink(rgb,depth) + c;
    }) + reset + ' '.repeat(16 - shape.length) : '';
    if (!y) return icon;
    const [chip,go] = wordmark[y-1];
    if (!go) return icon + chip;
    let text = chip.padEnd(33);
    if (y === 1) text = text.replace(/██(?= +$)/, ink([53,212,239],depth) + '██' + reset);
    const gradient = go.replace(/[^ ]/g,(c,x) => ink(goColor((x + y - 1) / 27),depth) + c);
    return icon + text + gradient + reset;
  });
  const art = rows.slice(full ? 0 : 1).map(row => '  ' + row.trimEnd()).join('\n');
  return `\n${art}\n\n  ${message}\n\n`;
}

// The launcher supplies the progress stream independently of the verified filename.
function downloadProgress(total, output) {
  const interactive = output.isTTY;
  const color = interactive && output.hasColors?.() && !process.env.NO_COLOR;
  const mib = bytes => (bytes / 2 ** 20).toFixed(1);
  const totalMiB = mib(total);
  let lastTime = -Infinity, lastPercent = -1, previousWidth = 0;
  return (bytes, verified = false) => {
    const now = performance.now();
    const percent = verified ? 100 : Math.min(99, Math.floor(100 * bytes / total));
    if (!verified && (interactive ? now - lastTime < 120 :
      Math.floor(percent / 25) === Math.floor(lastPercent / 25))) return;
    lastTime = now;
    lastPercent = percent;
    const width = output.columns || 80;
    const size = width >= 48 ? `  ${mib(bytes).padStart(totalMiB.length)} / ${totalMiB} MiB` : '';
    const label = ` ${String(percent).padStart(3)}%${size}`;
    const count = Math.max(0, Math.min(26, width - label.length - 8));
    // Fill in eighths of a cell and reserve the last step for verification.
    const steps = count * 8;
    const units = verified ? steps : Math.max(0, Math.min(steps - 1, Math.floor(steps * bytes / total)));
    const fill = '█'.repeat(Math.floor(units / 8)) + ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'][units % 8];
    const track = '░'.repeat(count - fill.length);
    const bar = color ? `\x1b[${verified ? 32 : 36}m${fill}\x1b[90m${track}\x1b[39m` : fill + track;
    const line = `ChipGO ${bar}${label}`;
    const visibleWidth = 7 + count + label.length;
    const padding = ' '.repeat(Math.max(0, Math.min(width - 1, previousWidth) - visibleWidth));
    output.write((interactive ? '\r' + line + padding : line) + (interactive && !verified ? '' : '\n'));
    previousWidth = visibleWidth;
  };
}

export async function saveInstaller(body, directory, asset, output = process.stderr) {
  const hash = createHash('sha256');
  const destination = path.join(directory,asset.name);
  const progress = downloadProgress(asset.size, output);
  let bytes = 0;
  progress(0);
  try {
    await pipeline(Readable.fromWeb(body),new Transform({transform(chunk,_encoding,callback) {
      bytes += chunk.length;
      if (bytes > asset.size) return callback(Error('Installer exceeds the signed size'));
      hash.update(chunk);
      progress(bytes);
      callback(null,chunk);
    }}),createWriteStream(destination,{flags:'wx',mode:0o600}));
    if (bytes !== asset.size || hash.digest('hex') !== asset.sha256) throw Error('Installer does not match the signed release');
  } catch (error) {
    if (output.isTTY) output.write('\n');
    if (error.code !== 'EEXIST') await fs.rm(destination,{force:true});
    throw error;
  }
  progress(bytes, true);
}

async function main(target,directory) {
  // Windows PowerShell 5.1 turns redirected stderr into terminating errors.
  // Tag informational lines on the pipe, but retain the terminal for live UI.
  const output = process.argv[4] === '--powershell' && !process.stderr.isTTY
    ? {write:line=>process.stdout.write('[progress] '+line)} : process.stderr;
  output.write('Checking the latest ChipGO release...\n');
  const {version,asset} = await latestInstaller(target,output);
  output.write(`Downloading ${asset.name}...\n`);
  const root = `https://github.com/${repository}/releases/download/v${version}/`;
  const {body} = await fetchAsset(new URL(asset.name,root),AbortSignal.timeout(20 * 60 * 1000));
  await saveInstaller(body,directory,asset,output);
  console.log(asset.name);
}

async function privateInstaller(target,directory) {
  const {privateDevelopment:privateRepository} = JSON.parse(await fs.readFile(new URL('../harness/repositories.json',import.meta.url),'utf8'));
  const gh = args => execFileSync('gh',args,{encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
  const release=JSON.parse(gh(['api','--hostname','github.com',`repos/${privateRepository}/releases/latest`]));
  const tag=release.tag_name;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error('No private stable release is available');
  const receipt='setup-release-integrity.json';
  let downloadedReceipt=false;
  try {
    let manifest=receiptFromNotes(release.body);
    if (!manifest) {
      gh(['release','download',tag,'--repo',privateRepository,'--pattern',receipt,'--dir',directory]);
      downloadedReceipt=true;
      const file=path.join(directory,receipt);
      if ((await fs.stat(file)).size>1024*1024) throw Error('Release manifest exceeds 1 MiB');
      manifest=JSON.parse(await fs.readFile(file,'utf8'));
    }
    const asset=stableInstaller(manifest,tag.slice(1),target,undefined,'private');
    const destination=path.join(directory,asset.name);
    if (await fs.stat(destination).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;})) throw Error('Installer destination already exists');
    try {
      gh(['release','download',tag,'--repo',privateRepository,'--pattern',asset.name,'--dir',directory]);
      if ((await fs.stat(destination)).size!==asset.size) throw Error('Installer size does not match the signed release');
      const hash=createHash('sha256');
      for await (const chunk of createReadStream(destination)) hash.update(chunk);
      if (hash.digest('hex')!==asset.sha256) throw Error('Installer does not match the signed release');
    } catch (error) {
      await fs.rm(destination,{force:true});
      throw error;
    }
    console.log(asset.name);
  } finally {
    if (downloadedReceipt) await fs.rm(path.join(directory,receipt),{force:true});
  }
}

let mainModule = import.meta.main;
if (mainModule === undefined && process.argv[1]) {
  // Early versions of Node.js 22 lack import.meta.main.
  const entry = await fs.realpath(process.argv[1]).catch(() => null);
  const moduleFile = await fs.realpath(fileURLToPath(import.meta.url));
  mainModule = entry !== null && path.relative(entry,moduleFile) === '';
}
if (mainModule && process.argv[2] === '--installed') {
  const output = process.argv[3] === '--powershell' && !process.stderr.isTTY ? process.stdout : process.stderr;
  output.write(installationBanner(output));
} else if (mainModule) {
  const download=process.argv[4]==='--private-collaborators' ? privateInstaller : main;
  download(process.argv[2],process.argv[3]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
