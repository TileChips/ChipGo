const {Readable} = require('node:stream');
const {createGunzip} = require('node:zlib');
const {pipeline} = require('node:stream/promises');
const fs = require('node:fs/promises');
const path = require('node:path');

const repository = 'ericyexuanzhe/chipgo-toolchain';
const registry = 'docker.io/' + repository;
const registryOrigin = 'https://registry-1.docker.io';
const api = registryOrigin + '/v2/' + repository;
const digest = /^sha256:[a-f0-9]{64}$/;

async function json(url, options, fetchImpl) {
  const response = await fetchImpl(url, {...options, redirect:'error'});
  if (!response.ok) throw Error('Docker Hub metadata request failed (HTTP '+response.status+')');
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 65536) throw Error('Oversized Docker Hub metadata');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function pullToken(fetchImpl, signal) {
  const auth = await json('https://auth.docker.io/token?service=registry.docker.io&scope=repository:'+repository+':pull',{signal},fetchImpl);
  if (typeof auth.token !== 'string' || !auth.token) throw Error('Missing Docker Hub pull token');
  return auth.token;
}

async function bootstrapLayer(component, fetchImpl, signal) {
  const token = await pullToken(fetchImpl,signal);
  const headers = {Authorization:'Bearer '+token, Accept:'application/vnd.oci.image.manifest.v1+json'};
  const image = await json(api+'/manifests/sha256-'+component.sha256,{headers,signal},fetchImpl);
  const layer = image.layers?.[0];
  if (image.schemaVersion !== 2 || image.layers?.length !== 1 || !digest.test(layer?.digest) ||
      layer.mediaType !== 'application/vnd.oci.image.layer.v1.tar+gzip') throw Error('Invalid bootstrap OCI image');
  let url = new URL(api+'/blobs/'+layer.digest);
  for (let i = 0; i < 6; i++) {
    const response = await fetchImpl(url,{signal,redirect:'manual',headers:url.origin===registryOrigin ? headers : {}});
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw Error('Missing OCI redirect location');
      url = new URL(location,url);
      if (url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid OCI redirect');
      continue;
    }
    if (response.status !== 200 || !response.body) throw Error('Docker Hub layer request failed (HTTP '+response.status+')');
    return Readable.fromWeb(response.body);
  }
  throw Error('Too many OCI redirects');
}

// Only accept the publisher's single regular /payload member. The caller verifies
// its signed length and SHA-256 before committing the file to the download cache.
async function* payloadBytes(source, component) {
  const unzip = createGunzip();
  const transfer = pipeline(source,unzip);
  transfer.catch(()=>{});
  let header = Buffer.alloc(0);
  let remaining = component.size;
  let padding = 0;
  // tarfile appends two EOF blocks, then pads to the next 10 KiB record.
  const tailLimit = Math.ceil((512+component.size+1024)/10240)*10240-512-component.size;
  try {
    for await (let bytes of unzip) {
      if (header.length < 512) {
        const take = Math.min(512-header.length,bytes.length);
        header = Buffer.concat([header,bytes.subarray(0,take)]);
        bytes = bytes.subarray(take);
        if (header.length < 512) continue;
        if (header.toString('ascii',0,100).replace(/\0+$/,'') !== 'payload' || header[156] !== 48 ||
            parseInt(header.toString('ascii',124,136),8) !== component.size) throw Error('Unexpected OCI payload header');
      }
      const take = Math.min(remaining,bytes.length);
      if (take) yield bytes.subarray(0,take);
      remaining -= take;
      padding += bytes.length-take;
      if (padding > tailLimit || bytes.subarray(take).some(value=>value!==0)) throw Error('Unexpected OCI payload trailer');
    }
    await transfer;
    if (remaining || padding < 1024) throw Error('Truncated OCI payload');
  } finally {
    unzip.destroy();
    source.destroy();
  }
}

async function record(cacheDir, data) {
  await fs.appendFile(path.join(cacheDir,'verified-downloads.jsonl'),JSON.stringify({...data,repository:registry,at:Date.now()})+'\n',{mode:0o600});
}

function runtimeImages(lock) {
  const dist=lock.distribution??{};
  const repository=dist.repository??registry;
  if (!/^[a-z0-9][a-z0-9.:/_-]+$/i.test(repository)) throw Error('Invalid toolchain repository');
  return [[lock.image_id,dist.imageDigest],[lock.simulation_image_id,dist.simulationDigest]].map(([id,manifest],index)=>{
    if (!digest.test(id) || !digest.test(manifest??id)) throw Error('Invalid locked OCI digest');
    return {id,ref:repository+'@'+(manifest??id),simulation:index===1};
  });
}

async function pullImages(cli, lock, options) {
  for (const {id,ref,simulation} of runtimeImages(lock)) {
    await cli(['pull',ref]);
    const result = await cli(['image','inspect',ref,'--format','{{.Id}} {{.Os}}/{{.Architecture}}']);
    const [local,platform]=result.stdout.trim().split(' ');
    if (platform!==(lock.architecture??'linux/amd64') || !require('./image-identity.cjs').matchesImage(id,local,platform)) throw Error('Pulled runtime differs from its lock');
    if (simulation) await cli(['tag',ref,lock.simulation_image]);
    if (options) await record(options.cacheDir,{appVersion:options.version,target:options.target,name:id,sha256:id.slice(7)});
  }
}

module.exports = {runtimeImages,bootstrapLayer,payloadBytes,pullImages,record,registry,api,pullToken};
