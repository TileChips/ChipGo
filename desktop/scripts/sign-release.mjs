import fs from 'node:fs';
import integrity from '../src/update-integrity.cjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {manifest, releaseSeries} from '../tooling/setup.mjs';
import {INTEGRITY, setupReleaseInventory} from './verify-setup-release.mjs';

const [directory,keyFile,distribution,...extra] = process.argv.slice(2);
if (!directory || !keyFile || extra.length || (distribution && distribution !== '--private-collaborators')) {
  throw Error('Usage: node scripts/sign-release.mjs <assets-directory> <private-key-outside-repo> [--private-collaborators]');
}
const privateCollaborators = distribution === '--private-collaborators';
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url)));
const publicKey = manifest.readStableSetupPublicKey();
const key = fs.readFileSync(keyFile);
const sourceCommit = execFileSync('git',['rev-parse','HEAD'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'}).trim();
const payload = await setupReleaseInventory(directory,{version:pkg.version, sourceCommit, publicKey,
  schemaVersion:releaseSeries.schemaVersion, signed:false, privateCollaborators});
const bytes = Buffer.from(JSON.stringify(payload));
const signature = crypto.sign(null,bytes,key);
const installerKey = integrity.installerPublicKey(pkg.version, payload.channel);
if (!crypto.verify(null,bytes,installerKey,signature)) throw Error('Release key does not match the pinned public key');
fs.writeFileSync(path.join(directory,INTEGRITY),JSON.stringify({...payload,signature:signature.toString('base64')},null,2)+'\n',{flag:'wx'});
console.log(`Signed ${payload.assets.length} setup assets for ${pkg.version}`);
