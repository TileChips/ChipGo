// Project input may select a name only. The operator owns the registry, never the design.
const fs = require('node:fs');
const path = require('node:path');
const digest = /^sha256:[0-9a-f]{64}$/;
const name = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const absolute = /^\/(?:[\w+.-]+\/)*[\w+.-]+$/;
const validPath = value => typeof value==='string' && absolute.test(value) && !value.split('/').some(x=>x==='..'||x==='.');
function check(value, message) {
  if (!value) throw Error('Invalid ORFS toolchain '+message);
}
function object(value) {
  return value && typeof value==='object' && !Array.isArray(value);
}
function validate(lock) {
  check(object(lock) && Buffer.byteLength(JSON.stringify(lock))<=16384,'lock');
  check(digest.test(lock.image_id) && digest.test(lock.simulation_image_id) &&
    /^[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}$/i.test(lock.image) &&
    /^[a-z0-9][a-z0-9.:/_-]*:[a-z0-9_.-]+$/i.test(lock.simulation_image),'image identity');
  check(validPath(lock.root) && /^linux\/(amd64|arm64)$/.test(lock.architecture),'root or architecture');
  const keys=['image','image_id','simulation_image','simulation_image_id','root','architecture',
    'tools','targets','reports','metricKeys','scripts','checkpoints','platformHashes','requires','distribution','lvsBundleSha256'];
  for(const key of Object.keys(lock)) check(keys.includes(key),key);
  if(Object.hasOwn(lock,'lvsBundleSha256')) check(/^[a-f0-9]{64}$/.test(lock.lvsBundleSha256),'LVS bundle digest');
  if(lock.distribution!==undefined){
    const dist=lock.distribution;
    check(object(dist) && /^[a-z0-9][a-z0-9.:/_-]+$/i.test(dist.repository??''),'distribution repository');
    for(const key of ['imageDigest','simulationDigest'])
      if(Object.hasOwn(dist,key)) check(digest.test(dist[key]),key);
  }
  for(const key of ['tools','targets','reports','metricKeys','scripts','checkpoints','platformHashes','requires'])
    if(Object.hasOwn(lock,key))check(object(lock[key]),key);
  for(const [key,value] of Object.entries(lock.tools??{}))
    check(['openroad','yosys','klayout','environment'].includes(key) && validPath(value),'tool path '+key);
  for(const [key,value] of Object.entries(lock.targets??{}))
    check(['synthesis','floorplan','placement','cts','route','extracted_sta','grt'].includes(key) && typeof value==='string' && name.test(value),'target '+key);
  for(const [key,value] of Object.entries(lock.reports??{}))
    check(['route','finish'].includes(key) && typeof value==='string' && /^[\w.-]+\.json$/.test(value),'report '+key);
  for(const [key,value] of Object.entries(lock.metricKeys??{}))
    check([key,value].every(s=>typeof s==='string' && /^[\w:.-]+$/.test(s)),'metric '+key);
  const mapped=Object.values(lock.metricKeys??{});
  check(new Set(mapped).size===mapped.length && mapped.every(x=>!Object.hasOwn(lock.metricKeys,x)),'ambiguous metric mapping');
  check((lock.reports?.route??'5_2_route.json')!==(lock.reports?.finish??'6_report.json'),'ambiguous report mapping');
  if(lock.checkpoints){
    const contract=require('../chipgo_engine/implementation-parameters.json').orfsCheckpoints;
    const files=new Set(Object.values(contract).flatMap(spec=>spec.files));
    const outputs=new Set();
    for(const [key,value] of Object.entries(lock.checkpoints)){
      check(files.has(key) && typeof value==='string' && /^[A-Za-z0-9_][\w.-]*$/.test(value) &&
        path.posix.extname(value)===path.posix.extname(key) && !files.has(value) && !outputs.has(value),'checkpoint '+key);
      outputs.add(value);
    }
  }
  for(const [key,value] of Object.entries(lock.scripts??{}))
    check([key,value].every(s=>typeof s==='string' && validPath('/'+s)),'script '+key);
  for(const [key,value] of Object.entries(lock.requires??{}))
    check(['openroad','yosys','klayout','verilator','iverilog','vvp'].includes(key) &&
      typeof value==='string' && /^[\w.+-]{1,100}$/.test(value),'version '+key);
  for(const [pdk,assets] of Object.entries(lock.platformHashes??{})) {
    check(name.test(pdk) && object(assets),'platform');
    for(const [file,hash] of Object.entries(assets))
      check(validPath('/'+file) && /^[a-f0-9]{64}$/.test(hash),'asset '+file);
  }
  return lock;
}
function registered(id) {
  check(typeof id==='string' && name.test(id),'name');
  if(id==='bundled')return {id,lock:validate(require('../chipgo_engine/orfs-lock.json'))};
  const file=process.env.CHIPGO_TOOLCHAIN_REGISTRY;
  check(file && path.isAbsolute(file),'registry. Set CHIPGO_TOOLCHAIN_REGISTRY to an absolute file');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  check(data?.schema===1 && object(data.profiles) && Object.hasOwn(data.profiles,id),'profile '+id);
  return {id,lock:validate(data.profiles[id])};
}
function environment(flow) {
  if(!flow?.toolchain)return [];
  const lock=validate(flow.toolchain.lock);
  check(lock.image_id===flow.version,'frozen image');
  return ['CHIPGO_TOOLCHAIN_B64='+Buffer.from(JSON.stringify(lock)).toString('base64')];
}
module.exports={registered,validate,environment};
