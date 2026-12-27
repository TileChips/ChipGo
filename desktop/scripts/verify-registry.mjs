import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import registry from '../src/setup/registry.cjs';
import security from '../src/setup/toolchain-manifest.cjs';
import releaseSeries from '../src/runtime/release-series.json' with {type:'json'};
import runtime from '../../engine/runner/api/runtime.cjs';
const {controller} = runtime;
import identities from '../../engine/chipgo_engine/docker-identities.json' with {type:'json'};
import lock from '../../engine/chipgo_engine/orfs-lock.json' with {type:'json'};

export async function verifyRegistry(directory) {
  const seen=new Set();
  for (const target of ['windows-x64','linux-x64']) {
    const manifest=JSON.parse(await fs.readFile(path.join(directory,'toolchain-'+target+'.json'),'utf8'));
    const {components}=security.verifySetupToolchain(manifest,{appVersion:releaseSeries.toolchainManifestVersion,target,publicKey:security.readStableSetupPublicKey()});
    for (const c of components) {
      if (c.name==='orfs-images.tar' || seen.has(c.sha256)) continue;
      const layer=await registry.bootstrapLayer(c,fetch,AbortSignal.timeout(30*60*1000));
      const hash=createHash('sha256');
      for await (const bytes of registry.payloadBytes(layer,c)) hash.update(bytes);
      if (hash.digest('hex')!==c.sha256) throw Error('Published bootstrap digest mismatch: '+security.localAssetName(c.name));
      seen.add(c.sha256);
      console.log('Verified anonymous OCI pull: '+security.localAssetName(c.name));
    }
  }
  await verifyImageIdentities();
}

export async function verifyImageIdentities() {
  const bearer=await registry.pullToken(fetch,AbortSignal.timeout(30000));
  async function readManifest(id) {
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw Error('Invalid OCI digest');
    const response=await fetch(registry.api+'/manifests/'+id,{headers:{Authorization:'Bearer '+bearer,
      Accept:'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json'},signal:AbortSignal.timeout(30000)});
    const raw=Buffer.from(await response.arrayBuffer());
    if (!response.ok || 'sha256:'+createHash('sha256').update(raw).digest('hex')!==id)
      throw Error('Locked OCI manifest unavailable: '+id);
    return JSON.parse(raw);
  }
  const images=[{id:controller.id,ref:registry.registry+'@'+controller.digest},...registry.runtimeImages(lock)];
  for (const {ref,id:pin} of images) {
    const [repository,id]=ref.split('@');
    if(repository!==registry.registry) {
      const {execFileSync}=await import('node:child_process');
      const raw=execFileSync('docker',['buildx','imagetools','inspect','--raw',ref]);
      if('sha256:'+createHash('sha256').update(raw).digest('hex')!==id)throw Error('Unexpected OCI manifest: '+ref);
      continue;
    }
    const index=await readManifest(id);
    const children=index.manifests?.filter(x=>x.platform?.os==='linux' && x.platform.architecture==='amd64');
    if (children && children.length!==1) throw Error('Expected one linux/amd64 manifest: '+ref);
    const manifest=children ? children[0].digest : id;
    const image=children ? await readManifest(manifest) : index;
    const aliases=identities[pin];
    if (!aliases || aliases.manifest!==manifest || aliases.config!==image.config.digest)
      throw Error('Docker identity pins differ from the registry: '+ref);
    console.log('Verified anonymous runtime manifest: '+id);
  }
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await verifyRegistry(process.argv[2]);
}
