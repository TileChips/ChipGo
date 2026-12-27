// Resolve a release by digest, without modifying the checkout or pushing an image.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest} from '../engine/runner/image-identity.cjs';

function inspect(ref) {
  return execFileSync('docker', ['buildx','imagetools','inspect','--raw',ref],
    {timeout:120000, maxBuffer:4*1024*1024});
}

export function imageIdentity(ref, read = inspect) {
  const [repository, pin, ...extra] = ref.split('@');
  if (!/^[a-z0-9][a-z0-9.:/_-]+$/.test(repository) || !digest.test(pin) || extra.length)
    throw Error('Supply an immutable repository@sha256:... reference');
  const manifest = id => {
    if (!digest.test(id)) throw Error('Invalid manifest digest');
    const bytes = read(repository + '@' + id);
    if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== id)
      throw Error('Registry manifest digest mismatch');
    return JSON.parse(bytes);
  };
  const index = manifest(pin);
  const matches = index.manifests?.filter(item => item.platform?.os === 'linux' && item.platform.architecture === 'amd64');
  if (matches && matches.length !== 1) throw Error('Expected one linux/amd64 manifest');
  const id = matches ? matches[0].digest : pin;
  const image = matches ? manifest(id) : index;
  if (!digest.test(image.config?.digest)) throw Error('Missing image config digest');
  return {image:repository + '@' + id, image_id:id, identities:{[id]:{manifest:id,config:image.config.digest}}};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(imageIdentity(process.argv[2] || ''),null,2));
