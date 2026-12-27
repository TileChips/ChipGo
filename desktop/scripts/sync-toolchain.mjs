// Generate the standalone bootstrap and simulator build inputs from the release lock.
// Only release artifacts are written. A project profile never alters installed defaults.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import toolchains from '../../engine/runner/toolchain.cjs';
import {registry} from '../tooling/setup.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
const json=name=>JSON.parse(read(name));
const hash=text=>createHash('sha256').update(text).digest('hex');
const generated=/# BEGIN generated toolchain\n[\s\S]*?# END generated toolchain/;
function inject(name, lines){
  const source=read(name);
  if(!generated.test(source))throw Error('Missing generated section in '+name);
  return source.replace(generated,['# BEGIN generated toolchain',...lines,'# END generated toolchain'].join('\n'));
}
export function releaseFiles(){
  const lock=toolchains.validate(json('engine/chipgo_engine/orfs-lock.json'));
  const {toolchainVersion:version}=json('desktop/src/runtime/release-series.json');
  const {build}=lock;
  const image=registry.runtimeImage(lock);
  const {root:home,tools={}}=lock;
  const openroad=tools.openroad??home+'/tools/install/OpenROAD/bin/openroad';
  const yosys=tools.yosys??home+'/tools/install/yosys/bin/yosys';
  if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('Invalid runtime manifest');
  const deploy='toolchain/cloud/deploy.sh';
  const files=new Map();
  const pdk=json('engine/chipgo_engine/platforms/index.json').default;
  const technology=json('engine/chipgo_engine/platforms/'+pdk+'/platform.json');
  const assets=lock.platformHashes?.[pdk]??json('engine/chipgo_engine/platforms/'+pdk+'/lock.json').assetHashes;
  const checks={};
  for(const role of ['liberty','drc']){
    const name=technology.files[role];
    if(!/^[\w./+-]+$/.test(name)||!(/^[a-f0-9]{64}$/.test(assets[name])))throw Error('Invalid platform file '+role);
    checks[role]=home+'/flow/platforms/'+pdk+'/'+name;
    checks[role+'_sha']=assets[name];
  }
  if(!/^sha256:[a-f0-9]{64}$/.test(image.config))throw Error('Invalid Docker digest');
  const vars={version,architecture:lock.architecture,image_id:image.id,image_config:image.config,
    image_ref:image.ref,image_published:build?.published ? 'yes' : 'no',environment:tools.environment??home+'/env.sh',
    openroad,yosys,klayout_cmd:tools.klayout??'klayout',...checks};
  const script=inject(deploy,Object.entries(vars).map(([k,v])=>k+'='+v));
  files.set(deploy,script);
  if(build){
    for(const name of ['iverilog','verilator']){
      if(!/^\d+\.\d+(\.\d+)?$/.test(build[name])||!/^[a-f0-9]{64}$/.test(build[name+'Sha256']))
        throw Error('Invalid simulator release '+name);
    }
    const dockerfile='toolchain/Dockerfile';
    const [repository,digest]=build.baseImage.split('@');
    files.set(dockerfile,inject(dockerfile,[
      'ARG ORFS_REPOSITORY='+repository,
      'ARG VERILATOR_VERSION='+build.verilator,'ARG VERILATOR_SHA='+build.verilatorSha256,
      'ARG IVERILOG_VERSION='+build.iverilog,'ARG IVERILOG_TAG='+build.iverilog.replaceAll('.','_'),
      'ARG IVERILOG_SHA='+build.iverilogSha256,
      'ARG TOOL_PATH='+path.posix.dirname(openroad)+':'+path.posix.dirname(yosys),
      'FROM ${ORFS_REPOSITORY}@'+digest+' AS orfs',
    ]));
  }
  const checksums='toolchain/bootstrap.sha256';
  const bootstrap = ['install.sh','install.ps1',deploy,'desktop/scripts/download-stable.mjs'];
  files.set(checksums,bootstrap.map(file=>hash(files.get(file) ?? read(file))+'  '+file+'\n').join(''));
  return files;
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  for(const [file,text] of releaseFiles()){
    if(read(file)===text) continue;
    if(process.argv.includes('--check'))throw Error('Run npm run toolchain:sync to refresh '+file);
    fs.writeFileSync(path.join(root,file),text);
  }
}
