import fs from 'node:fs';
import path from 'node:path';
import {confined,digest} from './project.mjs';
import {resolveDesignPaths} from './design-paths.mjs';
import {canonical} from './task.mjs';
import {PDK_PLATFORMS, recordedOrfsPdk} from './platforms.mjs';

let cachedContract;
export function orfsParameters(){
  if(!cachedContract){
    const config=JSON.parse(fs.readFileSync(new URL('../chipgo_engine/implementation-parameters.json',import.meta.url),'utf8'));
    config.readmission.push(...config.orfsTcl);
    cachedContract=config;
  }
  return cachedContract;
}
export const orfsCheckpointOrder=()=>Object.keys(orfsParameters().orfsCheckpoints);

export function checkpointPlan(keys,config={}){
  const checkpointOrder=orfsCheckpointOrder();
  const firstUse=Object.fromEntries(keys.map(key=>[key,orfsParameters().firstUse[key]??'canonicalize']));
  if(config.ADDITIONAL_LEFS?.length){
    for(const key of ['PLACE_DENSITY','CELL_PAD_IN_SITES_GLOBAL_PLACEMENT'])
      if(Object.hasOwn(firstUse,key))firstUse[key]='macro_place';
  }
  if(config.IO_PIN_GROUPS?.length && Object.hasOwn(firstUse,'IO_PIN_MIN_DISTANCE_TRACKS'))
    firstUse.IO_PIN_MIN_DISTANCE_TRACKS='global_place_skip_io';
  const first=checkpointOrder.find(name=>Object.values(firstUse).includes(name));
  const limit=first?checkpointOrder.indexOf(first):checkpointOrder.length;
  return {firstUse,earliestStage:orfsParameters().orfsCheckpoints[first]?.stage??null,
    latestAllowed:checkpointOrder[limit-1]??null,invalidatedCheckpoints:checkpointOrder.slice(limit)};
}

// Preview the working copy against frozen input digests, including same-path
// edits and a script shared by multiple hook variables. Python checks again
// after admission, before copying any checkpoint evidence.
export function projectCheckpointEdits(root,configPath,job,attempt){
  const file=confined(root,configPath);
  const {config,files}=resolveDesignPaths(root,file,JSON.parse(fs.readFileSync(file,'utf8')));
  const read=rel=>JSON.parse(fs.readFileSync(confined(job,rel),'utf8'));
  const prior=read('manifest.json').admitted_config;
  const locks=read('attempt-'+String(attempt).padStart(2,'0')+'/input-lock.json');
  const edits={};
  for(const key of new Set([...Object.keys(prior),...Object.keys(config)])){
    if(['PDK','STD_CELL_LIBRARY','SIGNOFF_SDC_FILE'].includes(key) && !(key in config))continue;
    if(canonical(prior[key])!==canonical(config[key]))edits[key]=config[key]??null;
  }
  for(const [rel,source] of files){
    if(locks[rel]===digest(source))continue;
    const keys=orfsParameters().orfsTcl.filter(key=>config[key]==='dir::'+rel);
    if(!keys.length)throw Error('Checkpoint requires unchanged non-Tcl input: '+rel);
    for(const key of keys)edits[key]=config[key];
  }
  return edits;
}

export function checkpointReviewPhase(key,schema){
  const stage=orfsParameters().orfsCheckpoints[key]?.stage;
  if(!stage)return key;
  const phases=orfsParameters().stages.filter(name=>schema===2 || name!=='cts');
  if(stage==='cts' && schema!==2)return 'placement';
  return key===stage?stage:phases[phases.indexOf(stage)-1]??'input';
}

export function implementationPlan(keys,locks={},sdcPolicy,config={}){
  const {frozen,implementation}=orfsParameters();
  const canonicalName=key=>implementation[key]?.aliasFor??key;
  const locked=new Set(Object.keys(locks).map(canonicalName));
  const groups={frozen:[],implementation:[],readmission:[],unsupported:[]};
  for(const key of [...new Set(keys)].sort()){
    const group=key==='CLOCK_PERIOD' && sdcPolicy==='adaptive' && !Object.hasOwn(locks,key)?'readmission':
      frozen.includes(key) || locked.has(canonicalName(key))?'frozen':
      Object.hasOwn(implementation,key)?'implementation':orfsParameters().readmission.includes(key)?'readmission':'unsupported';
    groups[group].push(key);
  }
  return {...groups,...checkpointPlan(keys,config),
    validation:keys.length?'independent-acceptance':null};
}

export const taskParameterLocks=task=>({
  ...task?.definition?.execution?.physical_locks,
  ...(task?.definition?.physical?.die_area_um?{DIE_AREA:task.definition.physical.die_area_um}:{}),
});

const rectangle=value=>{
  const values=typeof value==='string'?value.trim().split(/\s+/).map(Number):value;
  return Array.isArray(values) && values.length===4 && values.every(Number.isFinite) &&
    values[2]>values[0] && values[3]>values[1]?values:null;
};

const physicalName=value=>typeof value==='string' && /^[A-Za-z0-9_.$/\\\[\]-]{1,512}$/.test(value);
const hasFields=(row, fields)=>row && Object.keys(row).length===fields.length && fields.every(field=>Object.hasOwn(row,field));

function validChannelSize(value, [low, high]) {
  const widths = typeof value==='string' ? value.trim().split(/\s+/) : Array.isArray(value) ? value : [value];
  if ((Array.isArray(value) && widths.length!==2) || widths.length>2) return false;
  return widths.every(width=>{
    if (typeof value==='string') {
      if (!/^[0-9]+(?:\.[0-9]+)?$/.test(width)) return false;
      width=Number(width);
    }
    return Number.isFinite(width) && width>=low && width<=high;
  });
}

function validAntennaSources(type, names) {
  if (!Array.isArray(names) || !names.length || new Set(names).size!==names.length) return false;
  if (names.length===1 && names[0]==='*') return true;
  const pattern=type==='port-list' ? /^[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?$/ :
    /^[A-Za-z0-9_.$/\[\]-]+\/[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?$/;
  return names.every(name=>typeof name==='string' && pattern.test(name));
}

export function validateImplementationPatch(base,changes,{locks={}}={}){
  const {implementation}=orfsParameters();
  const pdk=recordedOrfsPdk(base.PDK);
  const technology=PDK_PLATFORMS[pdk];
  const combined={...base,...changes};
  const plan=implementationPlan(Object.keys(changes),locks,undefined,combined);
  for(const [name, spec] of Object.entries(implementation)){
    if(spec.aliasFor && Object.hasOwn(combined,name) && Object.hasOwn(combined,spec.aliasFor))
      throw Error('Use only one spelling of '+spec.aliasFor+' and '+name);
  }
  if(plan.frozen.length)throw Error('FROZEN_TASK_PARAMETER: '+plan.frozen.join(', '));
  if(plan.unsupported.length)throw Error('UNSUPPORTED_IMPLEMENTATION_PARAMETER: '+plan.unsupported.join(', '));
  if(plan.readmission.length)throw Error('READMISSION_REQUIRED: '+plan.readmission.join(', '));
  for(const [key,value] of Object.entries(changes)){
    const spec=implementation[key];
    if(spec.type==='number' || spec.type==='integer'){
      if(!Number.isFinite(value) || value<spec.minimum || value>spec.maximum || (spec.type==='integer' && !Number.isInteger(value)))
        throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    }
    if(spec.type==='rectangle' && !rectangle(value))throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    if(spec.type==='macro-placement-list' && (!Array.isArray(value) ||
        value.some(row=>!hasFields(row,['instance','x_um','y_um','orientation']) || !physicalName(row.instance) ||
          ![row.x_um,row.y_um].every(Number.isFinite) || !['R0','R180','MX','MY'].includes(row.orientation)) ||
        new Set(value.map(row=>row.instance)).size!==value.length))
      throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    if(spec.type==='io-pin-group-list'){
      if(!Array.isArray(value) || value.some(row=>!hasFields(row,['pins','edge','start_um','end_um']) ||
          !['top','bottom','left','right'].includes(row.edge) || ![row.start_um,row.end_um].every(Number.isFinite) ||
          row.start_um>=row.end_um || !Array.isArray(row.pins) || !row.pins.length || !row.pins.every(physicalName)))
        throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
      const pins=value.flatMap(row=>row.pins);
      if(new Set(pins).size!==pins.length)throw Error('DUPLICATE_IO_PIN');
    }
    if(spec.type==='routing-layer' && !spec.layers[pdk]?.includes(value))
      throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    if(spec.type==='channel-size' && !validChannelSize(value,spec.limits))
      throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    if(['port-list','macro-output-list','macro-tie-list'].includes(spec.type) &&
        (!technology?.cellRepairs.includes(key) || !validAntennaSources(spec.type,value)))
      throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    if(['macro-output-list','macro-tie-list'].includes(spec.type) && base.ADDITIONAL_DONT_USE_CELLS?.includes('BUF_X4'))
      throw Error(key+' needs BUF_X4, excluded by frozen library policy');
    if(spec.type==='cell-remap-list'){
      const sources = Array.isArray(value) && new Set(value.map(row=>row?.from));
      if(!technology?.cellRepairs.includes(key) || !sources || !sources.size || sources.size!==value.length ||
          value.some(row=>{
            if(!hasFields(row,['from','to']) || typeof row.from!=='string' || typeof row.to!=='string')return true;
            const master=/^([A-Z0-9]+)_X[124]$/.exec(row.from);
            return !master || !implementation.ELECTRICAL_UPSIZE.families.includes(master[1]) ||
              ![1,2,4].some(size=>row.to===master[1]+'_X'+size) || sources.has(row.to) ||
              technology.defaultExclusions.includes(row.to) || base.ADDITIONAL_DONT_USE_CELLS?.includes(row.to);
          }))throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
    }
    if(spec.type==='driver-list' && (!Array.isArray(value) || value.length<1 ||
        new Set(value.map(row=>row?.instance)).size!==value.length || value.some(row=>{
          const master=typeof row?.from==='string' && /^([A-Z0-9]+)_X([12])$/.exec(row.from);
          const target=Object.hasOwn(spec.driveSteps,row?.from) ? spec.driveSteps[row.from] :
            master && spec.families.includes(master[1]) ? master[1]+'_X'+Number(master[2])*2 : null;
          return !target || !technology?.cellRepairs.includes(key) ||
            technology.defaultExclusions.includes(row.to) || base.ADDITIONAL_DONT_USE_CELLS?.includes(row.to) ||
            Object.keys(row).length!==3 || typeof row.instance!=='string' ||
            !/^[A-Za-z0-9_.$/\[\]-]+$/.test(row.instance) || row.to!==target;
        }))) throw Error('INVALID_IMPLEMENTATION_VALUE: '+key);
  }
  if (Object.hasOwn(combined,'ANTENNA_BUFFER_INSET_UM') &&
      !(combined.ANTENNA_BUFFER_PORTS?.length || combined.ANTENNA_BUFFER_MACRO_OUTPUTS?.length))
    throw Error('ANTENNA_BUFFER_INSET_UM requires port or macro output isolation');
  if(plan.implementation.some(key=>implementation[key].check==='geometry')){
    const config={...base,...changes},die=rectangle(config.DIE_AREA),core=rectangle(config.CORE_AREA);
    if(!die || !core)throw Error('An explicit ORFS floorplan requires DIE_AREA and CORE_AREA');
    if(core[0]<die[0] || core[1]<die[1] || core[2]>die[2] || core[3]>die[3])
      throw Error('CORE_AREA must lie inside DIE_AREA');
  }
  return plan;
}

// A re-admitted project config still observes the same task-level config rules.
// The input and acceptance contract is separately checked by enforceRequirements.
export function readmissionConfig(previous,config,sdcPolicy){
  const before={...previous}, after={...config};
  const keys=[...new Set([...Object.keys(before),...Object.keys(after)])]
    .filter(key=>canonical(before[key])!==canonical(after[key]));
  const plan=implementationPlan(keys,{},sdcPolicy);
  if(plan.frozen.length)throw Error('FROZEN_TASK_PARAMETER: '+plan.frozen.join(', '));
  const patch=Object.fromEntries(plan.implementation.filter(key=>after[key]!==undefined)
    .map(key=>[key,after[key]]));
  validateImplementationPatch(after,patch);
  return after;
}

export function recoveryConfigFromRun(job,attempt,task,config){
  if(!task || !Number.isSafeInteger(attempt))return config;
  const read=relative=>{
    try{return JSON.parse(fs.readFileSync(path.join(job,relative),'utf8'));}
    catch(error){if(error.code==='ENOENT')return null;throw error;}
  };
  const folder='attempt-'+String(attempt).padStart(2,'0')+'/input/';
  const prior=read('manifest.json')?.admitted_config;
  const identity=read(folder+'task-requirements.json');
  if(!prior || identity?.id!==task.id || identity.version!==task.version)return config;
  return readmissionConfig(prior,config,task.definition?.sdcPolicy);
}
