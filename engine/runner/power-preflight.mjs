import fs from 'node:fs';
import path from 'node:path';
import {projectMetadataName} from './project-metadata.mjs';
import {inventory,digestFile} from './inputs.mjs';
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

export function needsPowerPreflight(source) {
  const paths=new Set(inventory(source).files.map(row=>row.path));
  const config = name => JSON.parse(fs.readFileSync(path.join(source,name),'utf8').replace(/^\uFEFF/,''));
  const resolve = kind => projectMetadataName(kind, name => paths.has(name));
  const flow = resolve('flow');
  if(paths.has(flow) && !isBuiltinOrfs(config(flow).flowProfile)) return false;
  const required=[resolve('input'),resolve('evaluation-input'),'orfs.json',
    'tests/power/tb.sv','tests/power/run.py'];
  if(required.some(file=>!paths.has(file))) return true;
  let cfg;
  try {
    cfg=config('orfs.json');
    const evaluation=config(resolve('evaluation-input')), input=config(resolve('input'));
    // Older snapshots keep only their original source and revision in this file.
    // Preserve those bytes because task confirmation verifies the source hash.
    const originOnly=evaluation && typeof evaluation==='object' &&
      Object.keys(evaluation).length>0 &&
      Object.entries(evaluation).every(([key,value])=>
        ['source','revision'].includes(key) && typeof value==='string' && value.trim());
    if(input?.design?.config!=='orfs.json' || (!originOnly && evaluation?.top!==cfg?.DESIGN_NAME) ||
       (evaluation?.provenance && !paths.has(evaluation.provenance)))return true;
  } catch (error) { if (error instanceof SyntaxError) return true; throw error; }
  if (!Array.isArray(cfg?.VERILOG_FILES) || !cfg.VERILOG_FILES.length) return true;
  if(cfg.VERILOG_FILES.some(ref=>typeof ref==='string' && ref.replace(/^dir::/,'').startsWith('rtl/rtl/')))return true;
  const supplied=[...cfg.VERILOG_FILES,cfg.PNR_SDC_FILE,cfg.SIGNOFF_SDC_FILE];
  return !cfg.DESIGN_NAME || !cfg.CLOCK_PORT || !(cfg.CLOCK_PERIOD>0) ||
    supplied.some(ref=>typeof ref!=='string' || !paths.has(ref.replace(/^dir::/,'').replace(/^\.\//,'')));
}

// The agent selects inputs from read-only project evidence. Only indexed files can be copied.
export function preparePowerProject(source, staging, plan) {
  const entries = inventory(source).files;
  const inputs = new Map(entries.map(entry=>[entry.path,entry.absolute]));
  const origins = {};
  const copiedFrom = {};
  function put(relative, content, origin) {
    if (!/^[\w.\-/]+$/.test(relative) || relative.split('/').some(part=>!part || part==='..' || part==='.'))
      throw Error('Invalid preflight output path: '+relative);
    const file = path.join(staging,relative);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,content,{flag:'wx'});
    origins[relative]={origin,sha256:digestFile(file)};
  }
  function copy(relative, from) {
    if (!inputs.has(from)) throw Error('Preflight source missing: '+from);
    put(relative,fs.readFileSync(inputs.get(from)),from);
    copiedFrom[relative]=from;
  }
  const {top,clock,period,pdk=DEFAULT_PDK,sources,headers=[],support={},sdc,workload}=plan;
  if(typeof top!=='string'||!/^[a-zA-Z_]\w*$/.test(top)||!PDK_PLATFORMS[pdk]||!Array.isArray(sources)||!sources.length)
    throw Error('Supply top, pdk and ordered RTL sources from the project specification');
  const constraints=renderSdc({...plan.constraints,clock,period},PDK_PLATFORMS[pdk]);
  const rtl=rel=>'rtl/'+rel.replace(/^(?:rtl\/)+/,'');
  for(const rel of new Set([...sources,...headers])) copy(rtl(rel),rel);
  for(const [target,from] of Object.entries(support)) copy(target,from);
  for(const name of ['pnr','signoff']) {
    const target='constraints/'+name+'.sdc';
    if(name==='signoff' && plan.signoff_sdc) copy(target,plan.signoff_sdc);
    else if(plan.sdc_text) put(target,plan.sdc_text,'agent constraints derived from project specification');
    else if(sdc) copy(target,sdc); else put(target,constraints.text,'generated from clock and I/O constraints');
  }
  if(!workload?.description?.trim()) throw Error('Describe the workload inputs, request cadence and capture window');
  if(workload.source) copy('tests/power/tb.sv',workload.source);
  else if(typeof workload.tb==='string' && workload.tb.trim()) put('tests/power/tb.sv',workload.tb,'agent-generated from project specification');
  else throw Error('Supply workload.tb or workload.source');
  const scope = workloadScope(workload.scope);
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
  put('tests/power/workload.json',JSON.stringify({scope,description:workload.description,data_files,simulation:workload.simulation,rtl_smoke:true},null,2),'workload definition');
  const config={...plan.config,DESIGN_NAME:top,CLOCK_PORT:clock,CLOCK_PERIOD:period,PDK:pdk,
    STD_CELL_LIBRARY:PDK_PLATFORMS[pdk].library,VERILOG_FILES:sources.map(rel=>'dir::'+rtl(rel)),
    VERILOG_INCLUDE_DIRS:[...new Set([...headers,...sources].map(rel=>'dir::'+path.posix.dirname(rtl(rel))))],
    PNR_SDC_FILE:'dir::constraints/pnr.sdc',SIGNOFF_SDC_FILE:plan.signoff_sdc?'dir::constraints/signoff.sdc':'dir::constraints/pnr.sdc'};
  put('orfs.json',JSON.stringify(config,null,2),'implementation configuration');
  put('chipgo-input.json',JSON.stringify({design:{config:'orfs.json'},verification_policy:'physical-signoff'},null,2),'ChipGO input');
  const hashes = paths => Object.fromEntries(paths.map(name=>[name,origins[name].sha256]));
  const provenance='support/provenance.json';
  const helper = (name, resource) => {
    const target = 'tests/power/' + name;
    if (!origins[target]) put(target, fs.readFileSync(new URL(resource, import.meta.url)), 'ChipGO RTL waveform runner');
  };
  helper('run.py', './workload-runner.py');
  for (const [name, file] of Object.entries(inventoryFiles.powerHelpers)) helper(name, '../chipgo_engine/' + file);
  if(!origins['tests/power/README.md'])put('tests/power/README.md',
    workload.description+'\n\nRun: `python tests/power/run.py`\n', 'workload instructions');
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
  // Project confinement resolves real paths. Use the same root for prepared
  // inputs when the temporary directory is an alias (e.g. /var on macOS).
  const prepared = fs.realpathSync(staging);
  const {files}=resolveDesignPaths(prepared,path.join(prepared,'orfs.json'),config);
  admitPowerWorkload(prepared,null,files,(from,name)=>files.set(name,from));
  if(needsPowerPreflight(prepared))throw Error('Prepared project metadata or file references disagree with orfs.json');
  put('preflight.json',JSON.stringify({files:origins},null,2),'preflight inventory');
  return {copiedFrom, captureHash:origins['tests/power/capture.svh'].sha256};
}
