import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import registry from '../dsh-shell/setup/registry.cjs';
import security from '../dsh-shell/setup/toolchain-manifest.cjs';
import releaseSeries from '../harness/release-series.json' with {type:'json'};
import lock from '../eda/orfs-lock.json' with {type:'json'};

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
  const bearer=await registry.pullToken(fetch,AbortSignal.timeout(30000));
  for (const {ref} of registry.runtimeImages(lock)) {
    const [repository,id]=ref.split('@');
    if(repository!==registry.registry) {
      const {execFileSync}=await import('node:child_process');
      const raw=execFileSync('docker',['buildx','imagetools','inspect','--raw',ref]);
      if('sha256:'+createHash('sha256').update(raw).digest('hex')!==id)throw Error('Unexpected OCI manifest: '+ref);
      continue;
    }
    const response=await fetch(registry.api+'/manifests/'+id,{headers:{Authorization:'Bearer '+bearer,
      Accept:'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json'},signal:AbortSignal.timeout(30000)});
    if (!response.ok || 'sha256:'+createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex')!==id)
      throw Error('Locked OCI manifest unavailable: '+id);
    console.log('Verified anonymous runtime manifest: '+id);
  }
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await verifyRegistry(process.argv[2]);
}
