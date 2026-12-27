import {createHash} from 'node:crypto';
import {imageIdentity} from '../../toolchain/image-release.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {registry, manifest as security, releaseSeries} from '../tooling/setup.mjs';
import identities from '../../engine/chipgo_engine/docker-identities.json' with {type:'json'};
import lock from '../../engine/chipgo_engine/orfs-lock.json' with {type:'json'};

export async function verifyRegistry(directory) {
  const seen=new Set();
  for (const target of ['windows-x64','linux-x64']) {
    const manifest=JSON.parse(await fs.readFile(path.join(directory,'toolchain-'+target+'.json'),'utf8'));
    const {components}=security.verifySetupToolchain(manifest,{appVersion:releaseSeries.toolchainManifestVersion,target,publicKey:security.readStableSetupPublicKey()});
    for (const c of components) {
      if (!security.SETUP_COMPONENTS[target].includes(c.name) || seen.has(c.sha256)) continue;
      const layer=await registry.bootstrapLayer(c,fetch,AbortSignal.timeout(30*60*1000));
      const hash=createHash('sha256');
      for await (const bytes of registry.payloadBytes(layer,c)) hash.update(bytes);
      if (hash.digest('hex')!==c.sha256) throw Error('Published bootstrap digest mismatch: '+c.name);
      seen.add(c.sha256);
      console.log('Verified anonymous OCI pull: '+c.name);
    }
  }
  await verifyImageIdentities();
}

export async function verifyImageIdentities() {
  if (!lock.build?.published) throw Error('Approve a published EDA image before releasing installers');
  const pin = imageIdentity(lock.image);
  const entry = identities[lock.image_id];
  if (pin.image_id !== lock.image_id || entry?.manifest !== pin.image_id ||
      entry.config !== pin.identities[pin.image_id].config)
    throw Error('Docker identity pins differ from the registry: '+lock.image);
  console.log('Verified runtime manifest: '+pin.image_id);
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await verifyRegistry(process.argv[2]);
}
