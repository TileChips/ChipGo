import {PHYSICAL_POLICY} from '@chipgo/core/policy/verification-policy';
import {admitVerification} from './verification.mjs';
// Admit an arbitrary, self-contained digital RTL design into an immutable input snapshot.
import fs from 'node:fs';
import path from 'node:path';
import {confined,blocked,digest} from './project.mjs';
import {buildBenchmarkSpec,writeBenchmarkSpec} from './benchmark-spec.mjs';
import {coverageDeclaration} from './implementation-results.mjs';
import {PDK_PLATFORMS, platformId} from './platforms.mjs';
import {assertOracleIdentity, oracleFiles} from './oracle-identity.mjs';
import {adaptSdc,renderSdc} from './sdc.mjs';
import {isGeneratedInput,resolveDesignPaths} from './design-paths.mjs';
import {collectRtlDependencies,verificationDependencies} from './verification-dependencies.mjs';
import {admitPowerWorkload} from './power-workload.mjs';
export function prepareDesign(spec,design){
  const dest=path.join(spec.traceDir,'design-input');
  if(fs.existsSync(dest))throw Error('Design snapshot already created for this run');
  try{return admitDesign(spec,design);}catch(error){if(fs.existsSync(dest))fs.rmSync(dest,{recursive:true,force:true});throw error;}
}

function normalizeDesign(design, physical) {
  if(!design||typeof design!=='object'||Array.isArray(design))throw Error('Inspect the project and provide design.config or sources/top/clock/period and a functional testbench');
  const supported=new Set(['config','sources','includes','top','clock','period','sdc','testbench','testbench_top','pass_marker','data_files','simulator','verification','expected_checks','test_vector_hash','coverage']);
  const deprecated = physical
    ? ['testbench','testbench_top','pass_marker','simulator','verification','expected_checks','test_vector_hash','coverage'].filter(key => Object.hasOwn(design,key))
    : [];
  if (deprecated.length) design = Object.fromEntries(Object.entries(design).filter(([key]) => !deprecated.includes(key)));
  if(design.simulator!==undefined&&!['iverilog','verilator'].includes(design.simulator))throw Error('Invalid simulator');
  const unknown=Object.keys(design).filter(k=>!supported.has(k));if(unknown.length)throw Error('Unsupported design parameter: '+unknown.join(', ')+'. Put other flow settings in config JSON. Unknown settings cannot be ignored.');
  if(design.config&&['sources','includes','top','clock','period','sdc'].some(k=>Object.hasOwn(design,k)))throw Error('Use either config or sources/top/clock/period. Edit the configuration file to change configured designs.');
  if(Object.hasOwn(design,'expected_checks')&&(!Number.isInteger(design.expected_checks)||design.expected_checks<0))throw Error('expected_checks must be a nonnegative integer');
  if(Object.hasOwn(design,'test_vector_hash')&&(!/^[a-f0-9]{64}$/i.test(design.test_vector_hash)))throw Error('test_vector_hash must be SHA-256');
  return {design, deprecated};
}

function writeVerificationContract({spec, design, config, dest, root, base, files}) {
  // A maintained reference is injected by the host, never by a model-supplied path.
  if (spec.reference && !design.testbench && !design.verification) {
    const ref=spec.reference, c=ref.contract;
    if(c.design_name && c.design_name!==config.DESIGN_NAME)throw Error('REFERENCE_TOP_MISMATCH');
    fs.cpSync(ref.dir,path.join(dest,'verification/reference'),{recursive:true});
    fs.writeFileSync(path.join(dest,'verification-contract.json'),JSON.stringify({...c,simulator:c.simulator??design.simulator??'iverilog',
      testbench:'verification/reference/'+c.testbench,
      data_files:Object.entries(c.data_files||{}).map(([target,source])=>({target,source:'verification/reference/'+source,sha256:digest(path.join(ref.dir,source))}))},null,2));
  }
  // No fake behavioral oracle: custom designs must supply a real assertion testbench.
  if(design.verification){if(design.testbench)throw Error('Choose verification or testbench, never both');admitVerification(root,dest,design.verification);}
  else if(design.testbench){const tb=confined(root,design.testbench),rel=path.relative(base,tb).replaceAll('\\','/');const target=rel.startsWith('../')?'verification/project_tb.sv':rel;
    fs.mkdirSync(path.dirname(path.join(dest,target)),{recursive:true});fs.copyFileSync(tb,path.join(dest,target));
    const tbTop=design.testbench_top||'tb',marker=design.pass_marker||'FUNCTIONAL_PASS';if(!/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(tbTop)||typeof marker!=='string'||!marker||marker.length>200)throw Error('Invalid simulation top or pass marker');
    // Resolve literal memory inputs relative to the original testbench or design.
    // Freeze both source and runtime name; the verifier never reads live project data.
    const data=new Map();
    if(design.data_files&&(typeof design.data_files!=='object'||Array.isArray(design.data_files)))throw Error('data_files must map runtime paths to project paths');
    const addData=(source,runtime)=>{
      if(typeof runtime!=='string'||!runtime||path.isAbsolute(runtime)||/^[A-Za-z]:/.test(runtime)||runtime.split(/[\\/]/).some(p=>p==='..'||blocked(p)))throw Error('Test data paths must be local and relative');
      runtime=runtime.replaceAll('\\','/');
      if(!fs.statSync(source).isFile()||fs.statSync(source).size>8*1024*1024)throw Error('Test data must be regular files up to 8 MB');
      if(['tb.vvp','verdict.json','simulation.log','iverilog.log','compile.log','link.log'].includes(runtime))throw Error('Test data cannot overwrite verification artifacts');
      const rel=path.relative(base,source).replaceAll('\\','/'),frozen=rel.startsWith('../')?'verification/data/'+data.size+'/'+path.basename(source):rel;
      if(data.has(runtime)){if(data.get(runtime).sha256!==digest(source))throw Error('Conflicting runtime path for test data: '+runtime);return;}
      const out=path.join(dest,frozen);fs.mkdirSync(path.dirname(out),{recursive:true});if(path.resolve(source)!==path.resolve(out))fs.copyFileSync(source,out);
      data.set(runtime,{source:frozen,target:runtime,sha256:digest(source)});
    };
    for(const [runtime,relative] of Object.entries(design.data_files||{}))addData(confined(root,relative),runtime);
    const memory=/\$readmem[hb]\s*\(\s*"([^"\r\n]+)"/g;
    for(const match of fs.readFileSync(tb,'utf8').matchAll(memory)){
      const runtime=match[1];if(data.has(runtime.replaceAll('\\','/')))continue;
      const candidates=[path.resolve(path.dirname(tb),runtime),path.resolve(base,runtime)];
      const found=[...new Set(candidates)].filter(p=>fs.existsSync(p));
      if(!found.length)throw Error('Missing test data: '+runtime+'. Generate the file in the project or provide design.data_files.');
      const sources=found.map(p=>confined(root,path.relative(root,p)));
      if(new Set(sources.map(digest)).size>1)throw Error('Ambiguous test data path: '+runtime+'. Provide design.data_files.');
      addData(sources[0],runtime);
    }
    if([...data.values()].reduce((sum,d)=>sum+fs.statSync(path.join(dest,d.source)).size,0)>20*1024*1024)throw Error('Test data exceeds 20 MB');
    const simulator=design.simulator||'iverilog';if(!['iverilog','verilator'].includes(simulator))throw Error('Simulator must be iverilog or verilator');
    fs.writeFileSync(path.join(dest,'verification-contract.json'),JSON.stringify({testbench:target,top:tbTop,pass_marker:marker,simulator,data_files:[...data.values()],...(design.expected_checks != null ? {expected_checks:design.expected_checks} : {}),...(design.test_vector_hash ? {test_vector_hash:design.test_vector_hash} : {}),scope:'User or agent assertions replayed in separate RTL and zero-delay gate simulations. Formal equivalence unverified'+(simulator==='verilator'?'. Verilator uses two-state simulation and excludes X/Z behavior':'')},null,2));
  }else if(!spec.reference && !files.has('verification-contract.json') &&
           (files.has('verification/tb.v') || (design.config && fs.existsSync(path.join(root,'verification/tb.v'))))) {
    throw Error('TESTBENCH_REQUIRED: specify the testbench for this design');
  }
}

function collectPhysicalData(design, root, files, add) {
  if (design.data_files !== undefined) {
    if (!design.data_files || typeof design.data_files !== 'object' || Array.isArray(design.data_files))
      throw Error('design.data_files must map implementation paths to project files');
    for (const [relative, source] of Object.entries(design.data_files)) {
      const target = relative.replaceAll('\\','/');
      if (!target || /^[A-Za-z]:|^\//.test(target) || target.split('/').some(part => !part || part === '.' || part === '..' || blocked(part))
          || isGeneratedInput(target))
        throw Error('Invalid design.data_files destination: '+relative);
      const file = confined(root,source);
      if (files.has(target) && digest(files.get(target)) !== digest(file))
        throw Error('design.data_files conflicts with another implementation input: '+relative);
      add(file,target);
    }
  }
}

function validatePlatformInputs(spec, config) {
  const target = spec.technology?.pdk ?? platformId(spec.targetPdk ?? config.PDK);
  const platform = spec.technology ?? PDK_PLATFORMS[target];
  if ((config.PDK && (spec.technology?config.PDK:platformId(config.PDK))!==target) ||
      (config.STD_CELL_LIBRARY && config.STD_CELL_LIBRARY!==platform.library))
    throw Error('Configuration differs from the confirmed PDK');
  config.PDK=target;
  config.STD_CELL_LIBRARY=platform.library;
  if(!/^[a-zA-Z_][a-zA-Z0-9_$]{0,100}$/.test(config.DESIGN_NAME)||!/^[a-zA-Z_][a-zA-Z0-9_]{0,100}$/.test(config.CLOCK_PORT)||typeof config.CLOCK_PERIOD!=='number'||!Number.isFinite(config.CLOCK_PERIOD)||config.CLOCK_PERIOD<=0||config.CLOCK_PERIOD>10000)throw Error('Provide DESIGN_NAME, a single CLOCK_PORT and CLOCK_PERIOD');
  if(!Array.isArray(config.VERILOG_FILES)||!config.VERILOG_FILES.length)throw Error('Missing VERILOG_FILES');
  const local=value=>{if(typeof value!=='string'||!value.startsWith('dir::')||value.slice(5).split(/[\\/]/).includes('..')||path.isAbsolute(value.slice(5)))throw Error('Use local dir:: paths within the design snapshot');};
  for(const value of config.VERILOG_FILES)local(value);
  for(const value of config.VERILOG_INCLUDE_DIRS||[])local(value);
  for(const key of ['PNR_SDC_FILE','SIGNOFF_SDC_FILE'])if(config[key])local(config[key]);
  return platform;
}

function admitDesign(spec,input){
  const physical = spec.verificationPolicy === PHYSICAL_POLICY;
  const {design, deprecated} = normalizeDesign(input, physical);
  const root=fs.realpathSync(spec.projectFolder),dest=path.join(spec.traceDir,'design-input');if(fs.existsSync(dest))throw Error('Design snapshot already created for this turn');
  let config,base=root;const files=new Map();
  const add=(p,rel)=>{const info=fs.statSync(p);if(!info.isFile())throw Error('List files individually in sources/includes. Directory supplied: '+rel+'. Header directories are inferred from file paths.');files.set(rel,p);};
  const addProjectFile=rel=>{
    const file=confined(root,rel);
    add(file,path.relative(root,file).replaceAll('\\','/'));
  };
  let pathResolution=[];
  if(design.config){const p=confined(root,design.config);
    if (path.extname(p).toLowerCase()!=='.json') throw Error('design.config requires a project JSON file.' + (spec.technology ? '' : ' ChipGO generates the ORFS Make configuration.'));
    const resolved=resolveDesignPaths(root,p,JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,'')),{registered:Boolean(spec.technology)});
    config=resolved.config;pathResolution=resolved.records;
    for(const [rel,file] of resolved.files)add(file,rel);
    addProjectFile(design.config);
  }else{
    if(!Array.isArray(design.sources)||!design.sources.length||design.sources.length>200)throw Error('sources must be an array of project RTL paths');
    config={DESIGN_NAME:design.top,CLOCK_PORT:design.clock,CLOCK_PERIOD:design.period,VERILOG_FILES:[]};
    for(const rel of design.sources){const p=confined(root,rel);add(p,rel.replaceAll('\\','/'));config.VERILOG_FILES.push('dir::'+rel.replaceAll('\\','/'));}
    for(const rel of design.includes||[]){const p=confined(root,rel);add(p,rel.replaceAll('\\','/'));}
    const includeDirs=[...new Set([...files.keys()].map(rel=>path.posix.dirname(rel)))];
    config.VERILOG_INCLUDE_DIRS=includeDirs.map(rel=>'dir::'+rel);
    if(design.sdc){const p=confined(root,design.sdc);add(p,'constraints.sdc');config.PNR_SDC_FILE='dir::constraints.sdc';config.SIGNOFF_SDC_FILE='dir::constraints.sdc';}
  }
  let hdlTestbench=design.testbench;
  if (!physical) {
    const observerManifest = 'chipgo-verification-observer.json';
    if (fs.existsSync(path.join(root, observerManifest))) add(confined(root, observerManifest), observerManifest);
    const smokeManifest = 'chipgo-gate-smoke.json';
    if (fs.existsSync(path.join(root, smokeManifest))) {
      const manifest = confined(root, smokeManifest);
      const {testbench, data_files} = JSON.parse(fs.readFileSync(manifest,'utf8'));
      if (typeof testbench !== 'string' || !data_files || typeof data_files !== 'object' || Array.isArray(data_files))
        throw Error('Invalid gate smoke input manifest');
      for (const ref of [smokeManifest, testbench, ...Object.values(data_files)]) addProjectFile(ref);
    }
    const manifest = 'verification-contract.json';
    if (design.config && !design.testbench && !design.verification && !spec.reference && fs.existsSync(path.join(root,manifest))) {
      const contract = JSON.parse(fs.readFileSync(confined(root,manifest),'utf8'));
      const sources = [contract.testbench, contract.runner, ...oracleFiles(contract).map(item=>item.source),
        ...Object.keys(contract.asset_hashes ?? {}), ...Object.keys(contract.implementation_hashes ?? {})];
      for (const ref of new Set([manifest,...sources.filter(Boolean)])) addProjectFile(ref);
      if(contract.kind!=='cpp-python')hdlTestbench=contract.testbench;
    }
    if(hdlTestbench && design.config)
      for(const ref of Object.keys(verificationDependencies(root,hdlTestbench,config)))addProjectFile(ref);
  }
  if (physical) collectPhysicalData(design, root, files, add);
  const powerPolicy = spec.requireWorkload ? admitPowerWorkload(root, spec.previousPowerInput, files, add) : null;
  const platform = validatePlatformInputs(spec, config);
  if(physical && !spec.technology) collectRtlDependencies(root, config, files);
  fs.mkdirSync(dest,{recursive:true});for(const [rel,p]of files){const out=path.join(dest,rel);fs.mkdirSync(path.dirname(out),{recursive:true});fs.copyFileSync(p,out);}
  if(pathResolution.length)fs.writeFileSync(path.join(dest,'input-paths.json'),JSON.stringify(pathResolution,null,2));
  if(!config.SIGNOFF_SDC_FILE && config.PNR_SDC_FILE)config.SIGNOFF_SDC_FILE=config.PNR_SDC_FILE;
  if (!config.SIGNOFF_SDC_FILE) {
    const sdc=renderSdc({clock:config.CLOCK_PORT,period:config.CLOCK_PERIOD},platform).text;
    fs.writeFileSync(path.join(dest,'constraints.sdc'),sdc);
    config.SIGNOFF_SDC_FILE='dir::constraints.sdc';
  }
  config.PNR_SDC_FILE??=config.SIGNOFF_SDC_FILE;
  if (!spec.technology && config.PNR_SDC_FILE!==config.SIGNOFF_SDC_FILE) {
    const a=path.join(dest,config.PNR_SDC_FILE.slice(5));
    const b=path.join(dest,config.SIGNOFF_SDC_FILE.slice(5));
    if (digest(a)!==digest(b)) throw Error('ORFS requires the same frozen SDC for implementation and final STA');
    config.SIGNOFF_SDC_FILE=config.PNR_SDC_FILE;
  }
  if(powerPolicy) fs.writeFileSync(path.join(dest,'power-policy.json'),JSON.stringify(powerPolicy));
  const sdcAdaptations=spec.technology?[]:adaptSdc(dest,config);
  if(sdcAdaptations.length)fs.writeFileSync(path.join(dest,'sdc-compatibility.json'),JSON.stringify({files:sdcAdaptations},null,2));
  if (!physical) writeVerificationContract({spec, design, config, dest, root, base, files});
  fs.writeFileSync(path.join(dest,'config.json'),JSON.stringify(config,null,2));
  const contract=!physical && fs.existsSync(path.join(dest,'verification-contract.json')) ? JSON.parse(fs.readFileSync(path.join(dest,'verification-contract.json'),'utf8')) : null;
  if(contract)assertOracleIdentity(dest,contract);
  if(design.coverage !== undefined){
    if(!contract)throw Error('coverage requires an admitted verification contract');
    contract.coverage=coverageDeclaration(design.coverage);
    fs.writeFileSync(path.join(dest,'verification-contract.json'),JSON.stringify(contract,null,2));
  }
  if (physical) fs.writeFileSync(path.join(dest,'implementation-policy.json'),JSON.stringify({verificationPolicy:PHYSICAL_POLICY}));
  writeBenchmarkSpec(dest,buildBenchmarkSpec({dir:dest,config,contract}));
  const sdc_source_paths=Object.fromEntries(['PNR_SDC_FILE','SIGNOFF_SDC_FILE'].map(k=>{const p=files.get(config[k].slice(5));return [k,p?path.relative(root,p).replaceAll('\\','/'):null];}));
  return {dir:dest,verificationPolicy:spec.verificationPolicy,deprecated,name:config.DESIGN_NAME,config,pathResolution,excludedExecutables:[],sdc_source_paths,source_hashes:Object.fromEntries([...files].map(([rel,p])=>[rel,digest(p)]))};
}
