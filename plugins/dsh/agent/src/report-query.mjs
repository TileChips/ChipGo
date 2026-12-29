import fs from 'node:fs';
import definition from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};
import path from 'node:path';
import {orfsCheckpointOrder} from '../../../../engine/runner/api/planning.mjs';
import {reportStage, reportIndex} from '../../../../engine/runner/api/results.mjs';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {recordedOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import {adapterFailureLabel} from './evaluation-events.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {currentRun} from './runs.mjs';
import {artifactRoots,artifactReference} from './session-artifacts.mjs';
import {violationIndex} from './violation-index.mjs';
import {parseTimingPaths} from './engineering-reports.mjs';
import {checkpointSourceAttempt} from './repair-candidates.mjs';
import {readJson,readMetricsJson} from './state.mjs';
import {compactAntennaSources,suggestedRepairs} from './advance-result.mjs';

export function stageFindings(session,runId,attempt) {
  if(!Number.isInteger(attempt))return null;
  const owner=artifactRoots(session).find(r=>r.runId===runId && r.tag);
  const index=owner&&violationIndex(owner.root,owner.tag,attempt,{limit:1});
  return index?{summary:index.summary,worst:index.worst}:null;
}

function artifactFile(root,relative) {
  try {
    const file=confined(root,relative);
    return fs.statSync(file).isFile()?file:null;
  } catch { return null; }
}

const latestAttempt = root => fs.readdirSync(root,{withFileTypes:true})
  .filter(row=>row.isDirectory() && /^attempt-\d+$/.test(row.name))
  .map(row=>Number(row.name.slice(8))).sort((a,b)=>b-a);
const attemptFolder = attempt => 'attempt-'+String(attempt).padStart(2,'0');

export function attemptResults(root,tag,attempt,runningStage=null) {
  if(!Number.isInteger(attempt))return [];
  const folder=attemptFolder(attempt);
  const manifest=readJson(path.join(root,'manifest.json'));
  const stages=manifest?.flowSchema===definition.schema
    ?definition.stages:['synthesis','floorplan','placement','route','extracted_sta','signoff'];
  const checkpointOrder=manifest?.flowProfile?.adapters?stages:orfsCheckpointOrder();
  const names=['input-lock.json','input/config.json','input/project-physical-hints.json','input/implementation-intent.json','implementation/config.mk','checkpoint-reuse.json','verdict.json',
    ...stages.flatMap(stage=>[stage+'-execution.json',stage+'.log']),
    'routing-progress.json','route-probe-progress.json','verification-progress.json',
    ...checkpointOrder.map(stage=>'checkpoints/'+stage+'.json')];
  return names.map(name=>{
    const relative=folder+'/'+name;
    const stage=stages.find(key=>name===key+'.log' || name===key+'-execution.json');
    const exists=artifactFile(root,relative);
    const live=runningStage===stage && stage || runningStage==='route' && name==='routing-progress.json' ||
      runningStage==='route_probe' && name==='route-probe-progress.json';
    return exists?{...artifactReference(relative,tag),status:live?'generating':'available'}:
      {path:relative,status:live?'generating':'not_generated'};
  });
}

export function diagnosticSources(job,tag,attempt,requested='') {
  const available=attemptResults(job,tag,attempt).filter(row=>row.status==='available');
  const normalized=requested.replaceAll('\\','/'),basename=path.posix.basename(normalized);
  const recent=available.filter(row=>path.posix.basename(row.path)===basename);
  const folder=attemptFolder(attempt),prefix=folder+'/implementation/';
  const siblings=[];
  if(normalized.startsWith(prefix)){
    const reuse=readJson(path.join(job,folder,'checkpoint-reuse.json'));
    const previous=checkpointSourceAttempt(reuse);
    const origins=[attempt];
    if(previous>0 && previous<attempt && (!reuse.source_run || reuse.source_run===tag))origins.push(previous);
    const suffix=path.posix.dirname(normalized.slice(folder.length+1));
    const stem=path.posix.parse(basename).name,extension=path.posix.extname(basename);
    for(const origin of origins){
      const directory=attemptFolder(origin)+'/'+suffix;
      let names;
      try{names=fs.readdirSync(confined(job,directory));}catch{continue;}
      for(const name of names.filter(n=>n===basename || (stem.length>=3 && n.startsWith(stem+'_') && n.endsWith(extension))).sort().slice(0,3)){
        const relative=directory+'/'+name;
        if(artifactFile(job,relative))siblings.push({...artifactReference(relative,tag),status:'available',sourceAttempt:origin});
      }
    }
  }
  const failure=available.findLast(row=>row.path.endsWith('-execution.json'));
  const preferred=[...siblings,...recent,failure,...available.filter(row=>/\/(project-physical-hints\.json|config\.mk|implementation-intent\.json)$/.test(row.path))].filter(Boolean);
  return preferred.filter((row,i)=>preferred.findIndex(r=>r.evidenceId===row.evidenceId)===i).slice(0,6)
    .map(row=>({...row,read:{name:'eda_read',arguments:{evidence_id:row.evidenceId}}}));
}

export function physicalHintSummary(job,tag,attempt){
  if(!Number.isInteger(attempt))return null;
  const folder=attemptFolder(attempt),rel=folder+'/input/project-physical-hints.json';
  const file=artifactFile(job,rel),hint=file&&readJson(file);
  if(!hint)return null;
  const make=folder+'/implementation/config.mk',config=artifactFile(job,make);
  const exports=config?Object.fromEntries([...fs.readFileSync(config,'utf8').matchAll(/^export (\w+) = (.+)$/gm)].map(m=>[m[1],m[2].trim()])):{};
  return {source:hint.source,sourceHash:hint.sha256,applied:hint.applied,suggested:hint.changes,
    effective:Object.fromEntries(Object.keys(hint.changes??{}).map(k=>[k,exports[k]??null])),
    evidence:artifactReference(rel,tag),config:config?artifactReference(make,tag):null};
}

export function synthesisResults(job,tag,attempt) {
  const folder=attemptFolder(attempt),ref=file=>artifactReference(file,tag);
  const configPath=artifactFile(job,folder+'/input/config.json');
  const config=configPath&&readJson(configPath);
  const platform=recordedOrfsPdk(config?.PDK);
  if(!config?.DESIGN_NAME || !platform)return null;
  const base=[platform,config.DESIGN_NAME,'base'].join('/');
  const memoryPath=folder+'/implementation/results/'+base+'/mem.json';
  const memoryFile=artifactFile(job,memoryPath);
  // A diagnostic read must stay bounded even for large hierarchical designs.
  const data=memoryFile&&fs.statSync(memoryFile).size<=8*1024*1024?readJson(memoryFile):null;
  let memories=null;
  if(data?.modules?.[config.DESIGN_NAME]?.cells){
    let count=0,fullyInitialized=0,partial=0,unknown=0,largest=null;
    for(const [module,design] of Object.entries(data.modules)){
      for(const [name,cell] of Object.entries(design.cells??{})){
        if(!['$mem','$mem_v2'].includes(cell.type))continue;
        const params=cell.parameters??{},init=params.INIT;
        const depth=/^[01]+$/.test(params.SIZE)?parseInt(params.SIZE,2):null;
        const width=/^[01]+$/.test(params.WIDTH)?parseInt(params.WIDTH,2):null;
        const bits=depth&&width?depth*width:null;
        const known=typeof init==='string' && /^[01xz]+$/i.test(init)?init.length-init.replace(/[01]/g,'').length:null;
        count++;
        if(bits && known===bits && init.length===bits)fullyInitialized++;
        else if(known>0)partial++;
        else unknown++;
        if(bits && (!largest || largest.bits<bits))largest={instance:module+'/'+name,depth,width,bits,knownBits:known};
      }
    }
    memories={count,fullyInitialized,partial,unknown,largest};
  }
  const statsPath=folder+'/implementation/reports/'+base+'/synth_stat.txt';
  const statsFile=artifactFile(job,statsPath);
  const stats=statsFile && fs.statSync(statsFile).size<=1024*1024?fs.readFileSync(statsFile,'utf8'):'';
  const section=stats.split(/^=== (.+?) ===\s*$/m),idx=section.findIndex((v,i)=>i%2===1 && v===config.DESIGN_NAME);
  const cells=idx>=0?section[idx+1].match(/^\s*(\d+)\s+\S+\s+\S+\s+\S+\s+cells\s*$/m):null;
  return {scope:'memory INIT per elaborated module definition; mapped top cell statistics',memories,mappedCells:cells?Number(cells[1]):null,
    evidence:[...(memoryFile?[ref(memoryPath)]:[]),...(statsFile?[ref(statsPath)]:[])]};
}

export function routeFailureReports(job,tag,attempt){
  const folder=attemptFolder(attempt),relative=folder+'/route-execution.json';
  const file=artifactFile(job,relative),receipt=file&&readJson(file);
  if(!receipt?.failure_category)return null;
  const rows=Array.isArray(receipt.congestion_reports)?receipt.congestion_reports:[];
  return {category:receipt.failure_category,returncode:receipt.returncode,seconds:receipt.seconds,
    diagnosis:receipt.failure_diagnosis,sampleCount:rows.length,
    samples:rows.slice().sort((a,b)=>(a.round??0)-(b.round??0) || (a.iteration??0)-(b.iteration??0)).slice(-6).map(row=>({round:row.round??null,iteration:row.iteration,markers:row.markers,
      overflow:row.overflow_sum,peak:row.peak,coverage:row.coverage,
      evidence:row.path&&artifactFile(job,folder+'/'+row.path)?artifactReference(folder+'/'+row.path,tag):null})),
    evidence:artifactReference(relative,tag)};
}

function timingMetrics(root,relative,phase) {
  const file=artifactFile(root,relative);
  if (!file) return [];
  const values=readMetricsJson(file,{}) ?? {};
  const aliases={timing__setup__ws:'setup_ns',timing__hold__ws:'hold_ns',
    timing__setup__tns:'setup_tns_ns',timing__hold__tns:'hold_tns_ns',
    timing__setup__violating__endpoints:'setup_endpoints',timing__hold__violating__endpoints:'hold_endpoints',
    design__instance__area:'area_um2',design__instance__count:'cells',route__wirelength:'wirelength_um'};
  return Object.entries(values).flatMap(([metric,value])=>{
    const [key,corner]=metric.split('__corner:');
    return aliases[key] && Number.isFinite(value) ? [{key:aliases[key],value,corner:corner??null,phase,source:{path:relative}}] : [];
  });
}

function metricRows(root,folder,stage) {
  const rows=[];
  for (const phase of stage ? [stage] : ['signoff','route']) {
    for (const kind of ['timing','physical','power']) {
      const file=artifactFile(root,`${folder}/metrics-${phase}-${kind}.json`);
      const data=file?readJson(file):null;
      if (Array.isArray(data?.metrics)) rows.push(...data.metrics);
    }
    if (phase==='signoff') {
      const indexed = new Set(rows.filter(row=>row.phase===phase).map(row=>row.key+'\0'+(row.corner??'')));
      rows.push(...timingMetrics(root,`${folder}/input/runs/flow/final/metrics.json`,phase)
        .filter(row=>!indexed.has(row.key+'\0'+(row.corner??''))));
    }
  }
  return rows;
}

function configDiff(before,after,folder,attempt,tag) {
  if (!before || !after) return null;
  const keys=[...new Set([...Object.keys(before.value),...Object.keys(after)])].sort()
    .filter(key=>canonical(before.value[key])!==canonical(after[key]));
  const preview=value=>value===undefined?null:JSON.stringify(value).length>400?{inEvidence:true}:value;
  return {previous:{tag:before.tag,attempt:before.attempt,config:before.ref},current:{tag,attempt,config:artifactReference(folder+'/input/config.json',tag)},
    changed:keys.length,changes:keys.slice(0,16).map(key=>({key,before:preview(before.value[key]),after:preview(after[key])}))};
}

function stageReceipts({folder, read, ref, stage, metric}) {
  const profile=read('manifest.json')?.flowProfile;
  const receipts=profile && folder?Object.keys(profile.stages).filter(key=>!stage||stage==='run'||key===stage).flatMap(key=>{
    const file=folder+'/'+key+'-execution.json', r=read(file);
    if(!r)return [];
    const preview=r.status==='running'?read(folder+'/'+key+'-diagnostic.json'):null;
    return [{stage:key,passed:r.passed,evidence:ref(file),tools:r.tools??profile.stages[key],returncode:r.returncode,
      ...(preview?{collectionPending:true,diagnostic:preview.diagnostic,evidencePreview:ref(folder+'/'+key+'-diagnostic.json')} : {}),
      metrics:r.metrics??[],artifacts:r.handoffs??r.artifacts,
      failure_category:r.failure_category,failureLabel:adapterFailureLabel(r.failure_category),
      steps:r.steps?.map(step=>({adapter:step.adapter,substep:step.substep,returncode:step.returncode,error:step.error,
        ...(step.observationReports?{observationReports:step.observationReports.map(row=>({
          format:row.format,sha256:row.sha256,evidence:ref(folder+'/'+row.path)}))}:{}),
        ...(step.layoutView?{layoutView:{format:step.layoutView.format,sha256:step.layoutView.sha256,
          evidence:ref(folder+'/'+step.layoutView.path)}}:{}),
        ...(step.layoutWarning?{layoutWarning:step.layoutWarning}:{}),
        ...(step.postprocess?{postprocess:{...step.postprocess,evidence:ref(folder+'/'+step.postprocess.path)}}:{}),
        budget:step.budget,terminationLimit:step.terminationLimit,wrapperExitCode:step.wrapperExitCode, vendorExitCode:step.vendorExitCode,
        diagnostic:step.diagnostic && {...step.diagnostic,observations:step.diagnostic.observations.map(row=>({...row,evidence:ref(folder+'/'+row.path),sourceEvidence:row.sourcePath?ref(folder+'/'+row.sourcePath):undefined}))},
        report:step.report?ref(folder+'/'+step.report):null}))}];
  }):[];
  const measurements=receipts.flatMap(row=>row.metrics.map(m=>({...m,stage:row.stage,
    source:m.report?ref(folder+'/'+m.report):null}))).filter(m=>!metric||m.key===metric);
  return {profile, receipts, measurements};
}

function timingDetails({folder, root, stage, ref, metric, offset, limit}) {
  const rows=folder?metricRows(root,folder,stage):[];
  const metricRow=row=>({id:row.id,key:row.key,value:row.value,unit:row.unit,corner:row.corner,stage:row.phase,
    source:artifactFile(root,row.source?.path)?ref(row.source.path):null,
    ...(row.report?.path && artifactFile(root,row.report.path)?{report:ref(row.report.path)}:{})});
  const timingRows=rows.some(row=>row.phase==='signoff')?rows.filter(row=>row.phase==='signoff'):rows;
  const worst = key => {
    const measured=timingRows.filter(row=>row.key===key && Number.isFinite(row.value));
    const corners=measured.filter(row=>row.corner && row.corner!=='aggregate');
    const row=(corners.length?corners:measured).sort((a,b)=>a.value-b.value)[0];
    return row ? metricRow(row) : null;
  };
  const reportOptions={prefix:folder?folder+'/':'',stage};
  const reports=reportIndex(root,{...reportOptions,offset:metric?0:offset,limit:metric?1:limit});
  const timingStage=stage ?? (timingRows.some(row=>row.phase==='signoff')?'signoff':'route');
  const timingReports=folder?reportIndex(root,{prefix:folder+'/',stage:timingStage,limit:24,
    filter:name=>/\.(rpt|txt)$/i.test(name) && /sta|timing|setup|hold/i.test(name)}).reports:[];
  const endpoints=timingReports
    .flatMap(name=>{
      const file=artifactFile(root,name);
      if (!file) return [];
      const fd=fs.openSync(file,'r');
      try {
        const buffer=Buffer.alloc(64*1024), size=fs.readSync(fd,buffer,0,buffer.length,0);
        return parseTimingPaths(buffer.subarray(0,size).toString('utf8'),name);
      } finally { fs.closeSync(fd); }
    }).filter(row=>row.endpoint && Number.isFinite(row.slack)).sort((a,b)=>a.slack-b.slack).slice(0,5)
    .map(row=>({startpoint:row.startpoint?.slice(0,240),endpoint:row.endpoint.slice(0,240),type:row.type,slack:row.slack,source:ref(row.reportPath)}));
  return {rows, metricRow, worst, reports, timingStage, endpoints};
}

function previousConfiguration({attempts, attempt, root, tag, folder, read, roots}) {
  const previous=attempts.find(value=>value<attempt);
  let prior=previous ? {root,tag,attempt:previous} : null;
  if (!prior && folder) {
    const harness=read('desktop-task.json')?.harness ?? read('manifest.json')?.harness;
    const supersedes=harness?.supersedes ?? harness?.rerun_of;
    const priorRun=roots.find(row=>supersedes && row.tag===supersedes);
    if (priorRun) prior={...priorRun,attempt:latestAttempt(priorRun.root)[0]};
  }
  if (prior?.attempt) {
    const relative=attemptFolder(prior.attempt)+'/input/config.json';
    prior={...prior,value:read(relative,prior.root),ref:artifactReference(relative,prior.tag)};
    if (!prior.value) prior=null;
  }
  return prior;
}

function reportViolations(verdict, folder, read, ref) {
  const status=read('status.json');
  const checkProgress=folder?read(folder+'/verification-progress.json'):null;
  const receiptPath=/^verification-[0-9]+\/physical-checks\.json$/.test(checkProgress?.receipt ?? '')
    ?folder+'/'+checkProgress.receipt:null;
  const checkReceipts=receiptPath?read(receiptPath):null;
  return {categories:verdict?.failure_categories ?? [status?.stage_failure?.category].filter(Boolean),
  timing:(verdict?.failed_timing ?? []).slice(0,12),physical:(verdict?.failed_physical ?? []).slice(0,12),
  electrical:verdict?.electrical_checks ?? null,
  lvs:verdict?.lvs_diagnosis ?? null,
  ...(verdict?.lvs_mode ? {lvsMode:verdict.lvs_mode, lvsPass:verdict.lvs_pass,
    macroInternalsVerified:verdict.lvs_verification?.macro_internals_verified} : {}),
  measuredRepairs:suggestedRepairs(verdict?.measured_repairs) ?? null,
  antennaSources:compactAntennaSources(verdict?.antenna_sources) ?? null,
  checks:Object.fromEntries(Object.entries(verdict?.physical_checks??checkReceipts?.checks??{}).map(([name,row])=>
    [name,{status:row.status,returncode:row.returncode??null,seconds:row.seconds??null,
      timeoutStage:row.timeout_stage??null,count:row.count??null}])),
  checkProgress,
  checkReceipt:checkReceipts?ref(receiptPath):null,
  verdict:verdict?ref(folder+'/verdict.json'):null,
  ...(verdict?.layout_verification?{klayout:{count:verdict.layout_verification.violations,
    ...(verdict.layout_verification.well_review ? {wellReview:verdict.layout_verification.well_review,
      nativeReport:ref(folder+'/'+verdict.layout_verification.native_report)} : {}),
    categories:verdict.layout_verification.categories,report:verdict.layout_verification.report &&
      ref(folder+'/'+verdict.layout_verification.report)}}:{})};
}

export function queryReports(session,{run,attempt,stage,metric,check,object,offset=0,limit=16}={}) {
  if (!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1)
    throw Error('Evidence range');
  limit=Math.min(limit,40);
  const roots=artifactRoots(session);
  const reference=run ?? currentRun(session)?.runId;
  const selected=roots.find(row=>row.tag && (row.runId===reference || row.tag===reference));
  if (!selected) {
    if(run)throw Error('EVIDENCE_NOT_FOUND: run is unavailable in this session');
    const reports=reportIndex(session.dir,{prefix:'admissions/',stage,offset,limit});
    return {runId:null,attempt:null,entries:reports.reports.map(p=>artifactReference(p)),nextOffset:reports.next_offset};
  }
  const {root,tag,runId}=selected, attempts=latestAttempt(root);
  if (attempt!==undefined && (!Number.isSafeInteger(attempt)||!attempts.includes(attempt))) throw Error('Attempt unavailable');
  attempt ??= attempts[0];
  const folder=attempt?attemptFolder(attempt):null;
  const ref=relative=>artifactReference(relative,tag);
  const read=(relative,base=root)=>{const file=artifactFile(base,relative);return file?readJson(file):null;};
  const verdict=folder?read(folder+'/verdict.json'):null;
  const {profile, receipts, measurements} = stageReceipts({folder, read, ref, stage, metric});
  if(profile?.adapters && folder){
    const checker=verdict?.verification_receipt?read(folder+'/'+verdict.verification_receipt):null;
    return {runId,tag,attempt,flowProfile:profile.id,testOnly:profile.testOnly,receipts:receipts.slice(offset,offset+limit).map(({metrics,...receipt})=>receipt),
      metrics:measurements.slice(offset,offset+limit),nextOffset:offset+limit<(metric?measurements.length:receipts.length)?offset+limit:null,
      ...(check?{check,measurement:verdict?.checks?.[check]??checker?.checks?.[check]??null}:{}),
      verdict:verdict?{status:verdict.result_status,passed:verdict.passed,acceptanceId:verdict.acceptance_id,checkCoverage:verdict.checkCoverage,evidence:ref(folder+'/verdict.json')}:null};
  }
  const stageReceipt=folder && profile && stage && Object.hasOwn(profile.stages,stage)?read(folder+'/'+stage+'-execution.json'):null;
  const findings=folder?violationIndex(root,tag,attempt,{stage,check,object,offset,limit}):null;
  if(check||object)return {runId,tag,attempt,findings};
  const architecture=folder?read(folder+'/accelerator-diagnosis.json'):null;
  const boundary=folder?read(folder+'/design-boundary.json'):null;
  const {rows, metricRow, worst, reports, timingStage, endpoints} = timingDetails({folder, root, stage, ref, metric, offset, limit});
  const prior=previousConfiguration({attempts,attempt,root,tag,folder,read,roots});
  const indexed=metric?rows.filter(row=>row.key===metric).map(metricRow):[];
  const matched=indexed.length?indexed:measurements;
  const changes=folder?configDiff(prior,read(folder+'/input/config.json'),folder,attempt,tag):null;
  if (changes && ['route','signoff'].includes(timingStage)) {
    const earlier=metricRows(prior.root,attemptFolder(prior.attempt),timingStage);
    changes.timing=['setup_ns','hold_ns'].flatMap(key=>{
      const current=worst(key);
      const previous=earlier.find(row=>row.key===key && row.corner===current?.corner && Number.isFinite(row.value));
      if (!current || !previous || !artifactFile(prior.root,previous.source?.path)) return [];
      return [{key,corner:current.corner,before:previous.value,after:current.value,delta:current.value-previous.value,
        previousEvidence:artifactReference(previous.source.path,prior.tag),currentEvidence:current.source}];
    });
  }
  const active=currentRun(session);
  const runningStage=active?.runId===runId && active.state?.status==='running'
    ? active.state.actionStage || read('desktop-status.json')?.activity?.replace(/^EDA · /,'') : null;
  return {runId,tag,attempt:attempt??null,stage:stage??null,
    ...(stageReceipt?{stageReceipt:{stage,tools:profile.stages[stage],returncode:stageReceipt.returncode,handoffs:stageReceipt.handoffs,metrics:stageReceipt.metrics??[],steps:stageReceipt.steps??[],evidence:ref(folder+'/'+stage+'-execution.json')}}:{}),
    ...(folder && stage==='synthesis'?{synthesis:synthesisResults(root,tag,attempt)}:{}),
    ...(folder && stage==='route'?{formalRouteFailure:routeFailureReports(root,tag,attempt)}:{}),
    receipts:attemptResults(root,tag,attempt,attempt===attempts[0]?runningStage:null),
    ...(boundary?{designBoundary:{kind:boundary.kind,passed:boundary.passed,signalPins:boundary.signal_pins,
      pinsByRole:boundary.pins_by_role,area:boundary.area,differences:boundary.differences,evidence:ref(folder+'/design-boundary.json')}}:{}),
    ...(architecture?{acceleratorDiagnosis:{bottleneck:architecture.bottleneck,structure:architecture.structure && {
      ...architecture.structure,evidence:architecture.structure.evidence && {...architecture.structure.evidence,
        ...artifactReference(architecture.structure.evidence.path,architecture.structure.evidence.run??tag)}},
      finding:architecture.finding,evidence:ref(folder+'/accelerator-diagnosis.json')}}:{}),
    ...(findings?{findings:{summary:findings.summary,worst:findings.worst}}:{}),
    worstTiming:{setup:worst('setup_ns'),hold:worst('hold_ns')},endpoints,
    violations:reportViolations(verdict,folder,read,ref),
    changes,
    ...(metric?{metric,metrics:matched.slice(offset,offset+limit),nextOffset:offset+limit<matched.length?offset+limit:null}
      :{entries:reports.reports.map(name=>({...ref(name),stage:reportStage(name)})),nextOffset:reports.next_offset,scanTruncated:reports.scan_truncated})};
}
