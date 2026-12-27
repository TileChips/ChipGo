import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {attemptBudget} from '@chipgo/core/policy/execution-policy';
import {costBudget} from '@chipgo/core/policy/cost-budget';
import {atomicJsonWrite,readJson} from './state.mjs';
import {evidenceRoots,evidenceReference} from './session-evidence.mjs';
import {repairCandidates,compareRepairObservations,hypothesisFingerprint,checkpointSourceAttempt} from './repair-candidates.mjs';
import definition from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};

const {stages}=definition;
const ordinalFolder=ordinal=>'attempt-'+String(ordinal).padStart(2,'0');
const statKey=file=>{
  try {const stat=fs.statSync(file);return [stat.size,stat.mtimeMs,stat.ctimeMs];}
  catch {return null;}
};
const fingerprint=value=>createHash('sha256').update(canonical(value)).digest('hex');
const shortened=value=>value===undefined?null:JSON.stringify(value).length>320?{inConfigEvidence:true}:value;
const id=(tag,attempt)=>tag+'/'+attempt;

function attemptEvidenceKey(root){
  if(!fs.existsSync(root))return [];
  const registered=Boolean(readJson(path.join(root,'manifest.json'))?.flowProfile?.adapters);
  return fs.readdirSync(root,{withFileTypes:true})
    .filter(row=>row.isDirectory() && /^attempt-\d+$/.test(row.name)).sort((a,b)=>a.name.localeCompare(b.name))
    .map(({name})=>{
      const folder=path.join(root,name),flow=path.join(folder,'input/runs/flow');
      const receipts=['input-lock.json','input/config.json','input/task-requirements.json',
        'verdict.json','attempt-change.json','checkpoint-reuse.json','design-boundary.json','accelerator-diagnosis.json',
        'harness-review-failure.json',...(registered?[]:['input/runs/flow/final/metrics.json']),
        ...stages.flatMap(stage=>[stage+'-execution.json',registered?'checkpoints/'+stage+'.json':'checkpoint-'+stage+'.json'])];
      if(registered) for(const stage of stages){
        const rows=readJson(path.join(folder,stage+'-execution.json'))?.metrics;
        if(Array.isArray(rows))for(const row of rows)if(typeof row?.report==='string' && row.report.startsWith('steps/'+stage+'/')){
          try {confined(folder,row.report);receipts.push(row.report);} catch { /* No readable source. */ }
        }
      }
      const extracted=!registered&&fs.existsSync(flow)?fs.readdirSync(flow,{withFileTypes:true})
        .filter(row=>row.isDirectory() && /-openroad-stapostpnr$/.test(row.name))
        .map(row=>[row.name,statKey(path.join(flow,row.name,'state_out.json'))]):[];
      const inputs=readJson(path.join(folder,'input-lock.json'),{});
      const lockedInputs=Object.keys(inputs??{}).sort().map(relative=>{
        try{return [relative,statKey(confined(path.join(folder,'input'),relative))];}catch{return [relative,null];}
      });
      return [name,...receipts.map(file=>statKey(path.join(folder,file))),extracted,lockedInputs];
    });
}

function runProjection({root,tag,runId},taskId,lifecycle){
  const file=relative=>{
    try{const target=confined(root,relative);return fs.statSync(target).isFile()?target:null;}catch{return null;}
  };
  const read=(relative,fallback=null)=>{
    const target=file(relative);
    return target?readJson(target,fallback):fallback;
  };
  const ref=relative=>file(relative)?evidenceReference(relative,tag):null;
  const manifest=read('manifest.json');
  const harness=read('desktop-task.json')?.harness ?? manifest?.harness ?? {};
  if (!manifest) return [];
  const status=read('status.json',{});
  const candidates=repairCandidates(root,tag,{includeFrontier:false}).candidates;
  return candidates.flatMap((candidate,index)=>{
    const {attempt}=candidate,folder=ordinalFolder(attempt);
    const identity=read(folder+'/input/task-requirements.json',manifest.task);
    if(identity?.id!==taskId)return [];
    const verdict=read(folder+'/verdict.json');
    const config=read(folder+'/input/config.json');
    const receipt=read(folder+'/checkpoint-reuse.json') ?? read(folder+'/synthesis-execution.json')?.synthesis_reuse;
    const reused=receipt?{stages:stages.slice(0,receipt.completed??receipt.count??1),sourceTag:receipt.source_run??tag,
      sourceAttempt:checkpointSourceAttempt(receipt),
      evidence:ref(folder+'/checkpoint-reuse.json')??ref(folder+'/synthesis-execution.json')}:null;
    let failure=null,stage=null;
    for(const name of stages){
      const relative=folder+'/'+name+'-execution.json',execution=read(relative);
      if(!execution)continue;
      stage=name;
      if(execution.returncode!==0 && execution.returncode!=null || execution.passed===false)
        failure={category:execution.failure_category??execution.termination_reason??'tool_failure',stage:name,evidence:ref(relative)};
    }
    if(status.attempt===attempt && status.failed && !failure){
      const last=status.last_event?.result??{};
      failure={category:last.failure_category??'tool_failure',stage:status.last_event?.stage??stage,evidence:ref('status.json')};
    }
    if(verdict?.passed===false)
      failure={category:'independent_acceptance_failed',categories:(verdict.failure_categories??[]).slice(0,8),
        stage:'independent_verify',evidence:ref(folder+'/verdict.json')};
    const boundary=read(folder+'/design-boundary.json');
    if(boundary?.passed===false)
      failure={category:boundary.failure_category??'design_interface_changed',stage:'synthesis',evidence:ref(folder+'/design-boundary.json')};
    const review=ref(folder+'/harness-review-failure.json');
    if(failure && review)failure.review=review;
    const rtl=Object.values(identity.rtlHashes??Object.fromEntries(Object.entries(manifest.inputs??{})
      .filter(([name])=>/\.(?:v|sv|vh|svh|vhd|vhdl)$/i.test(name)&&!/(^|[\\/])verification[\\/]/i.test(name)))).sort();
    const stopped=status.attempt===attempt && ['cancelled','interrupted','closed'].includes(lifecycle)?lifecycle:null;
    return [{...candidate,kind:'implementation',runId,tag,version:identity.version,index,
      time:fs.statSync(file(folder+'/input-lock.json')??file('manifest.json')).mtimeMs,
      toolchain:manifest.tool_identity??null,platform:config?.PDK??identity.requirements?.definition?.pdk??null,
      controller:manifest.controller?fingerprint(manifest.controller):null, designTop:config?.DESIGN_NAME??null,
      designIdentity:rtl.length?fingerprint(rtl):null,verificationPolicy:identity.verificationPolicy??manifest.verificationPolicy??null,
      config,configEvidence:ref(folder+'/input/config.json'),reused,stage,failure,
      designBoundary:ref(folder+'/design-boundary.json'),acceleratorDiagnosis:ref(folder+'/accelerator-diagnosis.json'),
      accepted:candidate.accepted,status:candidate.accepted?'accepted':failure?'failed':stopped??(stage?'in-progress':'input-frozen'),
      priorTag:harness.supersedes??harness.rerun_of??null,
      reason:candidate.reason??harness.recovery_reason??null}];
  });
}

// The durable projection is reconstructed from receipts when a worker publishes
// new state or the host starts after an interruption.
export function refreshAttemptLedger(session,{readOnly=false}={}){
  const task=session.task();
  if(!task?.id)return {roots:[],rows:[]};
  const roots=evidenceRoots(session).filter(row=>row.tag);
  const target=path.join(session.taskDir,'attempt-ledger.json');
  const saved=readJson(target,{});
  const prior=saved.schema===1 && saved.taskId===task.id?saved.runs:{};
  const runs=Object.fromEntries(roots.map(row=>{
    const {root,tag,runId}=row;
    const lifecycle=/^run-[A-Za-z0-9_-]+$/.test(runId??'')?readJson(path.join(session.runsDir,runId,'state.json'),{})?.status??null:null;
    const files=['manifest.json','desktop-task.json','status.json','repair-attempts.json'];
    const key=fingerprint([runId,lifecycle,statKey(root),...files.map(file=>statKey(path.join(root,file))),attemptEvidenceKey(root)]);
    return [tag,prior?.[tag]?.key===key?prior[tag]:{key,rows:runProjection(row,task.id,lifecycle)}];
  }));
  if(!readOnly && (Object.keys(prior??{}).length!==Object.keys(runs).length ||
    Object.entries(runs).some(([tag,record])=>prior?.[tag]!==record)))
    atomicJsonWrite(target,{schema:1,taskId:task.id,runs});
  return {roots,rows:Object.values(runs).flatMap(run=>run.rows)};
}

function publicMetrics(row){
  return Object.fromEntries(Object.entries(row.metrics).map(([key,value])=>
    [key,value?{value:value.value,corner:value.corner}:null]));
}

function compatible(before,after){
  return before && (before.tag===after.tag ||
    before.toolchain && after.toolchain && canonical(before.toolchain)===canonical(after.toolchain) &&
    before.platform===after.platform && before.verificationPolicy===after.verificationPolicy && before.controller===after.controller);
}

function transferResult(row,byId){
  const reference=row.hypothesis?.transferFrom;
  if(!reference)return null;
  const source=byId.get(id(reference.tag,reference.attempt));
  const sameScope=compatible(source,row) && source.controller && source.designIdentity && row.designIdentity &&
    source.designIdentity!==row.designIdentity && source.designTop && row.designTop && source.designTop!==row.designTop &&
    source.observed?.hypothesisStatus==='supported' && row.sameCheckpoint &&
    source.comparison?.stage===row.comparison?.stage &&
    canonical(source.changes)===canonical(row.changes) &&
    hypothesisFingerprint(source.hypothesis,source.changes)===reference.fingerprint;
  const status=!sameScope?'unvalidated':row.observed?.hypothesisStatus==='refuted'?'refuted':
    row.accepted && row.observed?.hypothesisStatus==='supported'?'validated-on-different-design':'unvalidated';
  return {status,source:{tag:reference.tag,attempt:reference.attempt,evidenceId:reference.evidenceId}};
}

export function taskAttemptSummary(session,{offset=0,limit=4,task_version:version}={}){
  const task=session.task();
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>20||
      version!==undefined && (!Number.isSafeInteger(version)||version<1||version>(task?.version??0)))
    throw Error('Invalid attempt ledger range');
  if(!task)return {taskVersion:null,attempts:[],total:0,nextOffset:null,budget:null};
  const {roots,rows}=refreshAttemptLedger(session);
  const sorted=rows.sort((a,b)=>a.time-b.time||a.index-b.index);
  const byId=new Map(sorted.map(row=>[id(row.tag,row.attempt),row]));
  const scoped=sorted.filter(row=>row.version===(version??task.version));
  const budget=version!==undefined && version!==task.version?null:{
    attempts:attemptBudget(task,session.taskDir,roots.map(row=>row.root)),
    ...costBudget(session.taskDir,task),
  };
  const attempts=scoped.slice().reverse().slice(offset,offset+limit).map(row=>{
    const sameRun=row.attempt>1?byId.get(id(row.tag,row.comparison?.attempt??row.attempt-1)):null;
    const priorRun=row.priorTag && (row.priorAttempt?byId.get(id(row.priorTag,row.priorAttempt)):
      sorted.findLast(other=>other.tag===row.priorTag && other.version===row.version && other.kind===row.kind));
    const previous=sameRun??(row.previous?byId.get(row.previous):priorRun??null);
    const changed=previous && row.config && previous.config?
      [...new Set([...Object.keys(previous.config),...Object.keys(row.config)])].sort()
        .filter(key=>canonical(previous.config[key])!==canonical(row.config[key])):[];
    const delta=compatible(previous,row)?
      {...compareRepairObservations(previous.metrics,row.metrics),scope:'matched-corner-set'}:null;
    const hypothesis=row.hypothesis?{
      cause:row.hypothesis.cause, status:row.observed?.hypothesisStatus??'inconclusive',
      thresholdStatus:row.observed?.thresholdStatus??null,sameCheckpoint:row.sameCheckpoint===true,
      applicability:{toolchain:row.toolchain,controller:row.controller,platform:row.platform,verificationPolicy:row.verificationPolicy,
        checkpointStage:row.comparison?.stage??null,designIdentity:row.designIdentity,designTop:row.designTop,parameterNames:Object.keys(row.changes??{})},
      counterexample:row.observed?.hypothesisStatus==='refuted'?row.evidence:null,
      transfer:transferResult(row,byId),evidence:row.repairEvidence,
    }:null;
    return {runId:row.runId,tag:row.tag,attempt:row.attempt,kind:row.kind,status:row.status,stage:row.stage??null,
      reason:row.reason??null,
      config:{previous:previous?{tag:previous.tag,attempt:previous.attempt,evidence:previous.configEvidence}:null,
        current:row.configEvidence,changeCount:changed.length,
        changes:changed.slice(0,12).map(key=>({key,before:shortened(previous.config[key]),after:shortened(row.config[key])}))},
      reused:row.reused??null,metrics:publicMetrics(row),metricEvidence:row.evidence??row.metricEvidence??null,
      delta,failure:row.failure,hypothesis,designBoundary:row.designBoundary??null,acceleratorDiagnosis:row.acceleratorDiagnosis??null};
  });
  return {taskVersion:version??task.version,attempts,total:scoped.length,nextOffset:offset+limit<scoped.length?offset+limit:null,budget};
}
