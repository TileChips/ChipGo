import fs from 'node:fs';
import path from 'node:path';
import {projectMetadataName} from './project-metadata.mjs';
import {copyInputSnapshot,exclusion,inventory,digestFile} from './inputs.mjs';
import {renderSdc} from './sdc.mjs';
import {DEFAULT_PDK,PDK_PLATFORMS} from './platforms.mjs';
import {isBuiltinOrfs} from './flow-profiles.mjs';
import {resolveDesignPaths} from './design-paths.mjs';
import {admitPowerWorkload,workloadPath,workloadScope} from './power-workload.mjs';
import inventoryFiles from './engine-inventory.cjs';

const capture = scope => `task automatic capture;
  $timeformat(-9,3,"",0);
  $display("VCD_WINDOW_START_NS %0t",$realtime);
  $dumpfile("power.vcd");
  $dumpvars(0,${scope.replaceAll('/','.')});
endtask
task automatic stop_capture;
  $timeformat(-9,3,"",0);
  $display("VCD_WINDOW_END_NS %0t",$realtime);
  $dumpoff;
endtask
`;

const projectFiles = source => new Set(inventory(source).files.map(row=>row.path));
const readConfig = (source,name) => JSON.parse(fs.readFileSync(path.join(source,name),'utf8').replace(/^\uFEFF/,''));

// Native ORFS input is independent of the optional simulation package. Check
// every declared file (including binary macro views) with the same resolver
// used by admission. A missing dependency must not trigger a lossy re-import.
function nativeOrfs(source, paths) {
  if (!paths.has('orfs.json')) return null;
  const cfg=readConfig(source,'orfs.json');
  if (!cfg?.DESIGN_NAME || !cfg.CLOCK_PORT || !(cfg.CLOCK_PERIOD>0) ||
      !Array.isArray(cfg.VERILOG_FILES) || !cfg.VERILOG_FILES.length ||
      !cfg.VERILOG_FILES.every(ref=>typeof ref==='string' && ref.length) ||
      (!cfg.PNR_SDC_FILE && !cfg.SIGNOFF_SDC_FILE && [...paths].some(name=>/\.sdc$/i.test(name)))) return null;
  const root=fs.realpathSync(source);
  resolveDesignPaths(root,path.join(root,'orfs.json'),cfg);
  const resolve = kind => projectMetadataName(kind, name => paths.has(name));
  if (paths.has(resolve('input')) && !['orfs.json','./orfs.json'].includes(readConfig(source,resolve('input'))?.design?.config)) return null;
  if (paths.has(resolve('evaluation-input'))) {
    const evaluation=readConfig(source,resolve('evaluation-input'));
    // Older snapshots keep only their original source and revision in this file.
    // Preserve those bytes because task confirmation verifies the source hash.
    const originOnly=evaluation && typeof evaluation==='object' &&
      Object.keys(evaluation).length>0 &&
      Object.entries(evaluation).every(([key,value])=>
        ['source','revision'].includes(key) && typeof value==='string' && value.trim());
    if((!originOnly && evaluation?.top!==cfg?.DESIGN_NAME) ||
       (evaluation?.provenance && !paths.has(evaluation.provenance)))return null;
  }
  return cfg;
}

export function hasNativeOrfs(source) {
  return Boolean(nativeOrfs(source,projectFiles(source)));
}

function includesWorkload(paths) {
  return [...paths].some(name=>name==='power-policy.json' ||
    /^tests\/power\/(?:tb\.sv|capture\.svh|run\.py|workload\.json|(?:models|data-files)\/.+)$/.test(name));
}

export function hasPowerInputs(source, frozenHashes={}) {
  return includesWorkload(Object.keys(frozenHashes)) || includesWorkload(projectFiles(source));
}

export function needsPowerPreflight(source, {requireWorkload=false}={}) {
  const paths=projectFiles(source);
  const flow = projectMetadataName('flow', name=>paths.has(name));
  if(paths.has(flow) && !isBuiltinOrfs(readConfig(source,flow).flowProfile)) return false;
  if(!nativeOrfs(source,paths)) return true;
  return (requireWorkload || includesWorkload(paths)) && !paths.has('tests/power/tb.sv');
}

// The agent selects inputs from read-only project evidence. Only indexed files can be copied.
export function preparePowerProject(source, staging, plan) {
  // Freeze the complete, policy-filtered tree first. A plan may add aliases,
  // but source lists and support maps never define the scope of a snapshot.
  const snapshot = copyInputSnapshot(source, staging);
  const sourceHashes = snapshot.hashes;
  const paths = new Set(Object.keys(sourceHashes));
  const origins = Object.create(null);
  const copiedFrom = Object.create(null);
  for (const name of paths) {
    origins[name]={origin:name,sha256:sourceHashes[name]};
    copiedFrom[name]=name;
  }
  function put(relative, content, origin) {
    if (!/^[\w.\-/]+$/.test(relative) || relative.split('/').some(part=>!part || part==='..' || part==='.' || exclusion(part)))
      throw Error('Invalid preflight output path: '+relative);
    if (origins[relative]) throw Error('Preflight cannot replace existing project input: '+relative);
    const file = path.join(staging,relative);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,content,{flag:'wx'});
    origins[relative]={origin,sha256:digestFile(file)};
  }
  function copy(relative, from) {
    if (!paths.has(from)) throw Error('Preflight source missing: '+from);
    if (origins[relative]?.sha256===sourceHashes[from]) return;
    put(relative,fs.readFileSync(path.join(staging,from)),from);
    copiedFrom[relative]=from;
  }
  const {support={},workload}=plan;
  for(const [target,from] of Object.entries(support)) copy(target,from);
  let config=nativeOrfs(staging,paths);
  if(!config) {
    if(paths.has('orfs.json')) throw Error('Check the existing orfs.json, project metadata and SDC references before preparing a workload.');
    const {top,clock,period,pdk=DEFAULT_PDK,sources,headers=[]}=plan;
    if(typeof top!=='string'||!/^[a-zA-Z_]\w*$/.test(top)||!PDK_PLATFORMS[pdk]||!Array.isArray(sources)||!sources.length)
      throw Error('Supply top, pdk and ordered RTL sources from the project specification');
    const rtl=rel=>'rtl/'+rel.replace(/^(?:rtl\/)+/,'');
    for(const rel of new Set([...sources,...headers])) copy(rtl(rel),rel);
    const existing=[...paths].filter(file=>/\.sdc$/i.test(file));
    if(!plan.sdc && !plan.sdc_text && existing.length>1)
      throw Error('Multiple project constraints found. Select the original SDC with preflight.sdc');
    const sdc=plan.sdc ?? existing[0];
    for(const name of ['pnr','signoff']) {
      const target='constraints/'+name+'.sdc';
      if(name==='signoff' && plan.signoff_sdc) copy(target,plan.signoff_sdc);
      else if(plan.sdc_text) put(target,plan.sdc_text,'agent constraints derived from project specification');
      else if(sdc) copy(target,sdc);
      else put(target,renderSdc({...plan.constraints,clock,period},PDK_PLATFORMS[pdk]).text,'generated from clock and I/O constraints');
    }
    config={...plan.config,DESIGN_NAME:top,CLOCK_PORT:clock,CLOCK_PERIOD:period,PDK:pdk,
      STD_CELL_LIBRARY:PDK_PLATFORMS[pdk].library,VERILOG_FILES:sources.map(rel=>'dir::'+rtl(rel)),
      VERILOG_INCLUDE_DIRS:[...new Set([...headers,...sources].map(rel=>'dir::'+path.posix.dirname(rtl(rel))))],
      PNR_SDC_FILE:'dir::constraints/pnr.sdc',SIGNOFF_SDC_FILE:plan.signoff_sdc?'dir::constraints/signoff.sdc':'dir::constraints/pnr.sdc'};
    put('orfs.json',JSON.stringify(config,null,2),'implementation configuration');
    const input = projectMetadataName('input', name=>Object.hasOwn(origins,name));
    if(!origins[input])put(input,JSON.stringify({design:{config:'orfs.json'},verification_policy:'physical-signoff'},null,2),'ChipGO input');
    const hashes = paths => Object.fromEntries(paths.map(name=>[name,origins[name].sha256]));
    const provenance='support/provenance.json';
    if(!origins['README.md'])put('README.md','# '+top+'\n\n'+
      'Configuration: `orfs.json`\n\nPower workload: [tests/power](tests/power/README.md)\n',
      'project documentation');
    if(!origins[provenance])put(provenance,JSON.stringify({kind:'local-snapshot',files:copiedFrom},null,2),'project input mapping');
    const metadata = projectMetadataName('evaluation-input', name => Object.hasOwn(origins,name));
    if(!origins[metadata])put(metadata,JSON.stringify({
      schema:1,project:path.basename(source),top,clock,period_ns:period,pdk,
      library:config.STD_CELL_LIBRARY,corner:PDK_PLATFORMS[pdk].corner,
      design:{config:'orfs.json'},verification_policy:'physical-signoff',
      config_sha256:origins['orfs.json'].sha256,rtl_sha256:hashes([...new Set([...sources,...headers].map(rtl))]),
      sdc_sha256:hashes(['constraints/pnr.sdc','constraints/signoff.sdc']),provenance,
      functional_inputs:[]
    },null,2),'local evaluation inputs');
  }
  if(!workload?.description?.trim()) throw Error('Describe the workload inputs, request cadence and capture window');
  if(workload.source) copy('tests/power/tb.sv',workload.source);
  else if(typeof workload.tb==='string' && workload.tb.trim()) put('tests/power/tb.sv',workload.tb,'agent-generated from project specification');
  else throw Error('Supply workload.tb or workload.source');
  const manifest='tests/power/workload.json';
  const supplied=origins[manifest] ? readConfig(staging,manifest) : null;
  const scope = workloadScope(workload.scope ?? supplied?.scope);
  if (supplied && (scope!==workloadScope(supplied.scope) || workload.data_files || workload.simulation))
    throw Error('Use the original scope and inputs from tests/power/workload.json');
  if(!fs.existsSync(path.join(staging,'tests/power/capture.svh'))) put('tests/power/capture.svh',capture(scope),'ChipGO VCD window');
  if (workload.data_files !== undefined &&
      (!workload.data_files || typeof workload.data_files !== 'object' || Array.isArray(workload.data_files))) {
    throw Error('workload.data_files must map simulation paths to project files');
  }
  const data_files = Object.fromEntries(Object.entries(workload.data_files ?? {}).map(([runtime, from]) => {
    const relative = 'tests/power/data-files/' + workloadPath(runtime);
    copy(relative, from);
    return [runtime, relative];
  }));
  if(!supplied)put(manifest,JSON.stringify({scope,description:workload.description,data_files,simulation:workload.simulation,rtl_smoke:true},null,2),'workload definition');
  const helper = (name, resource) => {
    const target = 'tests/power/' + name;
    if (!origins[target]) put(target, fs.readFileSync(new URL(resource, import.meta.url)), 'ChipGO RTL waveform runner');
  };
  helper('run.py', './workload-runner.py');
  for (const [name, file] of Object.entries(inventoryFiles.powerHelpers)) helper(name, '../chipgo_engine/' + file);
  if(!origins['tests/power/README.md'])put('tests/power/README.md',
    workload.description+'\n\nRun: `python tests/power/run.py`\n', 'workload instructions');
  // Project confinement resolves real paths. Use the same root for prepared
  // inputs when the temporary directory is an alias (e.g. /var on macOS).
  const prepared = fs.realpathSync(staging);
  const {files}=resolveDesignPaths(prepared,path.join(prepared,'orfs.json'),config);
  admitPowerWorkload(prepared,null,files,(from,name)=>files.set(name,from));
  if(needsPowerPreflight(prepared))throw Error('Prepared project metadata or file references disagree with orfs.json');
  if(!origins['preflight.json'])put('preflight.json',JSON.stringify({files:origins},null,2),'preflight inventory');
  return {snapshot, copiedFrom};
}
