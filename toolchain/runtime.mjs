// Verify the selected image before publishing the local runtime manifest.
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {buildImage} from '../desktop/src/setup/build-image.cjs';
import lock from '../engine/chipgo_engine/orfs-lock.json' with {type:'json'};
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {digest} from '../engine/runner/image-identity.cjs';
import {prepareImage,resolveImage,hubImage,imageSource} from '../desktop/src/setup/eda-image.cjs';
import {hostEngine} from '../engine/runner/backends.cjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const {positionals:[action],values} = parseArgs({allowPositionals:true,options:{
  'no-cache': {type:'boolean'},
  ...Object.fromEntries(['manifest','platform','image','archive','sha256','ref'].map(key=>[key,{type:'string'}])),
}});
if (values['no-cache'] && action !== 'build') throw Error('--no-cache requires build');
const selected = values.manifest ?? process.env.CHIPGO_RUNTIME_MANIFEST;
if (process.env.CHIPGO_RUNTIME_MANIFEST && !values.manifest && !['check','prepare','export'].includes(action))
  throw Error('Unset CHIPGO_RUNTIME_MANIFEST or specify an explicit --manifest output');
const repository = process.env.CHIPGO_EDA_REPOSITORY;
const file = path.resolve(selected ?? path.join(root,'desktop/.runtime/eda-runtime.json'));
const platform = values.platform ?? lock.architecture;
if (!/^linux\/(arm64|amd64)$/.test(platform)) throw Error('Expected a Linux amd64 or arm64 image');
const docker = (args,opts={}) => execFileSync(process.env.CHIPGO_DOCKER_CLI || 'docker',args,
  {encoding:'utf8',timeout:1800000,windowsHide:true,...opts});
function checked(id) {
  if (!digest.test(id) || docker(['image','inspect',id,'--format','{{.Id}} {{.Os}}/{{.Architecture}}']).trim() !== id+' '+platform)
    throw Error('Expected an immutable local image ID for '+platform);
  return id;
}
async function build() {
  const recipe = readFileSync(path.join(root,'toolchain/Dockerfile'));
  const id = await buildImage(recipe, {cli:process.env.CHIPGO_DOCKER_CLI || 'docker',
    env:process.env,platform,noCache:values['no-cache'],verbose:true});
  return checked(id);
}
async function archiveDigest() {
  const hash = createHash('sha256');
  for await (const block of createReadStream(values.archive)) hash.update(block);
  return hash.digest('hex');
}
const cli = async args => ({stdout:docker(args,args[0]==='pull' ? {stdio:'inherit'} : {})});
async function verify(manifest) {
  const env = {...process.env,EDA_WORKSPACE:root};
  const {id} = await prepareImage(cli,manifest,env);
  for (const profile of ['orfs','orfs-sky130hd','orfs-gf180']) {
    const script = path.join(root,'engine/chipgo_engine/doctor.py');
    const plan = hostEngine(['env','CHIPGO_ORFS_PROFILE='+profile,'python3',script,'--managed-setup'],env);
    const started=Date.now();
    const result=JSON.parse(execFileSync(plan.executable,plan.args,{env,timeout:180000,encoding:'utf8'}));
    if (!result.passed || result.image_id!==id || !result.versions.klayout || !result.simulators.iverilog) throw Error('Failed '+profile);
    console.log(profile,id,Date.now()-started+' ms');
  }
  return id;
}
const preparing = action==='prepare' && !selected && !existsSync(file);
if (!preparing && ['prepare','check','export'].includes(action)) {
  const id=await verify(selected || existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : undefined);
  if (action==='export') {
    if (!values.archive || existsSync(values.archive)) throw Error('Provide an unused --archive path');
    docker(['image','save','-o',values.archive,id]);
    console.log('Image',id,'archive SHA256',await archiveDigest());
  }
} else {
  let id;
  if (preparing || (action==='pull' && !values.ref && !values.image)) {
    if (platform!==lock.architecture) throw Error('The published EDA image requires '+lock.architecture);
    const source = await imageSource({lock,repository,preferred:preparing ? undefined : 'pull'});
    if (source==='build') id=await build();
    else {
      const release=hubImage(lock,repository);
      console.log('Docker Hub',release.image);
      id=(await resolveImage(cli,undefined,{lock:release,pull:preparing ? 'missing' : 'always'})).id;
    }
  } else if (action==='build') id=await build();
  else if (action==='use') id=checked(values.image);
  else if (action==='import') {
    if (!digest.test(values.image) || !/^[a-f0-9]{64}$/.test(values.sha256) || await archiveDigest()!==values.sha256)
      throw Error('Provide trusted image ID and matching archive SHA256');
    docker(['image','load','-i',values.archive]);
    id=checked(values.image);
  } else if (action==='pull') {
    if (!/^[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}$/.test(values.ref) || !digest.test(values.image))
      throw Error('Provide a registry reference by digest and expected local ID');
    docker(['pull','--platform='+platform,values.ref],{stdio:'inherit'});
    id=checked(values.image);
    if (docker(['image','inspect','--format','{{.Id}}',values.ref]).trim()!==id) throw Error('Registry image mismatch');
  } else throw Error('Expected prepare, build, check, use, export, import or pull');
  const manifest={schema:1,images:[{id,platform}]};
  await verify(manifest);
  mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(tmp,file);
  console.log('Verified runtime manifest',file);
}
