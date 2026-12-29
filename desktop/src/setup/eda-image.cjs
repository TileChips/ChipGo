'use strict';

const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const {digest, matchesImage, runtimeImage} = require('../../../engine/runner/image-identity.cjs');
const {nativePython} = require('../../../engine/runner/environment-command.cjs');

const format = '{{.Id}} {{.Os}}/{{.Architecture}}';

async function inspectImage(cli, name, platform, expected) {
  const inspect = async ref => (await cli(['image','inspect',ref,'--format',format])).stdout.trim();
  const result = await inspect(name).catch(()=>null);
  if (!result) return null;
  const [actual,arch] = result.split(' ');
  if (arch!==platform || !matchesImage(expected,actual,platform)) return null;
  if (actual!==name && await inspect(actual).catch(()=>null)!==result) return null;
  return actual;
}

function selectImage(manifest, arch) {
  if (manifest?.schema !== 1 || !Array.isArray(manifest.images)) throw Error('Invalid EDA runtime manifest');
  const platforms = new Map();
  for (const image of manifest.images) {
    if (!digest.test(image?.id) || !/^linux\/(amd64|arm64)$/.test(image.platform) || platforms.has(image.platform) ||
        Object.keys(image).some(key => !['id','platform'].includes(key)))
      throw Error('Invalid EDA runtime image or platform');
    platforms.set(image.platform,image);
  }
  const platform = {aarch64:'linux/arm64',arm64:'linux/arm64',x86_64:'linux/amd64',amd64:'linux/amd64'}[arch];
  const selected = platforms.get(platform) ?? (platform==='linux/arm64' && platforms.get('linux/amd64'));
  if (!selected) throw Error('No compatible EDA runtime for '+arch);
  return selected;
}

// This is an operator or installer file, never a design-controlled setting.
function runtimeManifest({userData, resources, sourceWorkspace}, env = process.env) {
  const explicit = env.CHIPGO_RUNTIME_MANIFEST;
  if (explicit && !path.isAbsolute(explicit)) throw Error('Expected an absolute runtime manifest path');
  const candidates = [userData && path.join(userData,'eda-environment','runtime.json'),
    sourceWorkspace ? path.join(sourceWorkspace,'desktop','.runtime','eda-runtime.json')
                    : path.join(resources,'eda-setup','eda-runtime.json')];
  const file = explicit || candidates.find(name => name && fs.existsSync(name));
  if (!file) return undefined;
  const manifest = JSON.parse(fs.readFileSync(file,'utf8'));
  if (!manifest) throw Error('Invalid EDA runtime manifest');
  return manifest;
}

function enginePython() {
  // Resolve before switching into the engine workspace or launching a job.
  const file = execFileSync(nativePython(), ['-I','-S','-c','import sys; print(sys.executable)'],
    {encoding:'utf8',timeout:3000,windowsHide:true}).trim();
  if (!path.isAbsolute(file)) throw Error('Expected an absolute Python interpreter path');
  return file;
}

// A mirror changes the download location only. The lock owns both digests.
function hubImage(lock, repository) {
  if (!repository) return lock;
  const name = repository.replace(/^docker\.io\//,'');
  if (!/^[a-z0-9][a-z0-9_-]*\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/.test(name))
    throw Error('Expected a Docker Hub repository in namespace/name form');
  return {...lock, image:'docker.io/'+name+'@'+lock.image_id};
}

async function imageSource({manifest, lock, repository, preferred, previous, choose, askAgain = false}) {
  if (manifest !== undefined) return 'manifest';
  if (preferred && !['pull','build'].includes(preferred)) throw Error('CHIPGO_EDA_IMAGE_SOURCE must be pull or build');
  const canPull = lock.build?.published === true || !!repository;
  // A missing receipt (including a changed daemon endpoint) is a normal first
  // launch. The pull path inspects the pinned local image before any download.
  const source = preferred || (!askAgain && previous?.source) ||
    (canPull ? (askAgain && choose ? await choose() : 'pull') : 'build');
  if (source === 'pull' && !canPull)
    throw Error('No published image configured. Set CHIPGO_EDA_REPOSITORY or build locally.');
  if (!['pull','build','cancel'].includes(source)) throw Error('Choose pull or build for the EDA image');
  return source;
}

async function resolveImage(cli, manifest, {lock,pull='never',onStage=()=>{},architecture,download} = {}) {
  const arch = architecture || (await cli(['info','--format','{{.Architecture}}'])).stdout.trim();
  const selectedLock = lock ?? require('../../../engine/chipgo_engine/orfs-lock.json');
  const stock = manifest === undefined ? runtimeImage(selectedLock) : null;
  const available = stock ? {schema:1,images:[{id:stock.config,platform:selectedLock.architecture}]} : manifest;
  const {id,platform} = selectImage(available,arch);
  // Operator manifests name an exact local ID. Only the published default
  // may use verified registry aliases or initiate a download on first launch.
  const refs = stock ? new Set([id,stock.id,stock.ref]) : [id];
  for (const ref of stock && pull==='always' ? [] : refs) {
    const actual = await inspectImage(cli,ref,platform,stock?.id ?? id);
    if (actual) return {id:actual,platform};
  }
  if (!stock || !['missing','always'].includes(pull)) throw Error('Locked EDA image unavailable for '+platform+': '+id);
  onStage('image-pull');
  if (download) await download(stock.ref,platform);
  else await cli(['pull','--platform='+platform,stock.ref]);
  onStage('image-check');
  const actual = await inspectImage(cli,stock.ref,platform,stock.id);
  if (!actual) throw Error('Docker image identity mismatch for '+stock.ref);
  return {id:actual,platform};
}

async function prepareImage(cli, manifest, env, {interpreter=enginePython,recipe,...options} = {}) {
  const python = interpreter();
  const local = recipe && manifest === undefined;
  let cachedImage;
  if (local) {
    const onStage = options.onStage ?? (()=>{});
    const platform = options.lock.architecture;
    const cached = recipe.cached;
    let id = cached?.recipe === recipe.sha256 && digest.test(cached.id) &&
      await inspectImage(cli,cached.id,platform,cached.id);
    if (id) {
      const arch = options.architecture || (await cli(['info','--format','{{.Architecture}}'])).stdout.trim();
      cachedImage = selectImage({schema:1,images:[{id,platform}]},arch);
    } else {
      onStage('image-build');
      id = await recipe.build();
    }
    onStage('image-check');
    manifest = {schema:1,images:[{id,platform}]};
  }
  const {id,platform} = cachedImage || await resolveImage(cli,manifest,options);
  Object.assign(env,{CHIPGO_EDA_IMAGE:id,CHIPGO_EDA_PLATFORM:platform,CHIPGO_ENGINE_PYTHON:python});
  return local ? {id,platform,python,recipe:recipe.sha256} : {id,platform,python};
}

module.exports = {inspectImage, selectImage, runtimeManifest, resolveImage, prepareImage, hubImage, imageSource};
