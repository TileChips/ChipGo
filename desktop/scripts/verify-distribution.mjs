import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import distributionPolicy from '../dsh-shell/distribution.cjs';
import repositories from '../harness/repositories.json' with {type:'json'};
import series from '../harness/release-series.json' with {type:'json'};
import security from '../dsh-shell/setup/toolchain-manifest.cjs';

export function verifyDistribution(resources, privateBuild, {mac = false, testOnly = false, target} = {}) {
  const read = file => JSON.parse(fs.readFileSync(path.join(resources,file),'utf8'));
  const config = read('app.asar.unpacked/harness/repositories.json');
  const policy = distributionPolicy.distribution(resources,config);
  if (policy.channel !== (privateBuild ? 'private' : 'public') ||
      policy.updates !== (privateBuild ? repositories.privateDevelopment : repositories.publicRelease) ||
      policy.toolchain !== (privateBuild ? repositories.toolchainTesting : repositories.publicRelease)) {
    throw Error('Unexpected package distribution channel or repository');
  }
  if (mac || target) {
    const manifestTarget = mac ? 'linux-x64' : target;
    const manifest = read((mac ? 'macos-eda/' : 'eda-setup/')+'toolchain-'+manifestTarget+'.json');
    security.verifySetupToolchain(manifest,{appVersion:series.toolchainManifestVersion,target:manifestTarget,
      publicKey:security.readStableSetupPublicKey(), requireManuals:true});
  }
  if (mac && process.platform === 'darwin') {
    const app = path.resolve(resources,'../..');
    execFileSync('codesign',['--verify','--deep','--strict',app]);
    if (!privateBuild && !testOnly) {
      execFileSync('spctl',['--assess','--type','execute',app]);
      execFileSync('codesign',['--verify','-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists',app]);
    }
  }
  return policy;
}
