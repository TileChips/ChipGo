import definition from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};
import {recordedOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {digest,confined} from '../../../../engine/runner/api/projects.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {implementationResults} from '../../../../engine/runner/api/results.mjs';
import {readJson,readMetricsJson} from './state.mjs';
import {artifactReference,resolveSessionArtifact} from './session-artifacts.mjs';
import {violationIndex} from './violation-index.mjs';

const directions={setupNs:1,holdNs:1,slewViolations:-1,capViolations:-1};
export function checkpointSourceAttempt(receipt){
  const ordinal=/^(?:attempt-)?(\d+)$/.exec(String(receipt?.source_attempt??''));
  return Number(ordinal?.[1])||null;
}
export const hypothesisFingerprint=(hypothesis,changes)=>createHash('sha256').update(canonical({hypothesis,changes})).digest('hex');
export function repairHypothesis(session,value,tag,{comparison=false}={}) {
  const text=key=>{
    const entry=value?.[key];
    if(typeof entry!=='string'||!entry.trim()||entry.length>1600)throw Error('Invalid hypothesis '+key);
    return entry.trim();
  };
  if(!Array.isArray(value?.evidence_ids)||value.evidence_ids.length<1||value.evidence_ids.length>6)
    throw Error('Provide 1–6 supporting evidence IDs in hypothesis: {cause, evidence_ids:["attempt-01/verdict.json"]}');
  const references=value.evidence_ids.map(id=>{
    const source=typeof id==='string'&&/^attempt-\d+\//.test(id)
      ? resolveSessionArtifact(session,id,{run:tag})
      : resolveSessionArtifact(session,undefined,{evidenceId:id});
    if(!fs.statSync(source.file).isFile())throw Error('Hypothesis evidence must be a file');
    return {evidenceId:source.evidenceId,tag:source.tag ?? null,path:source.path,sha256:digest(source.file)};
  });
  if(!references.some(row=>row.tag===tag))throw Error('Cite evidence from the repaired run');
  const expected=value.expected;
  const quantitative=expected!=null || comparison || value.transfer_from!=null;
  if(quantitative && (!Object.hasOwn(directions,expected?.metric) || !Number.isFinite(expected?.min_gain) || expected.min_gain<=0))
    throw Error('Use a supported metric and positive min_gain for a quantitative comparison. For an ordinary repair, omit expected to record a qualitative hypothesis.');
  const guardrails=value.guardrails??[];
  if(!Array.isArray(guardrails)||(quantitative && !guardrails.length)||guardrails.length>4 || guardrails.some(row=>
    !Object.hasOwn(directions,row?.metric)||!Number.isFinite(row.max_regression)||row.max_regression<0))
    throw Error('Guardrails require supported metrics and nonnegative max_regression');
  let transferFrom=null;
  if(value.transfer_from!=null){
    const reference=value.transfer_from;
    if(!Number.isSafeInteger(reference?.attempt) || reference.attempt<1)throw Error('Invalid transfer source attempt');
    const source=resolveSessionArtifact(session,undefined,{evidenceId:reference.evidence_id});
    const perAttempt='attempt-'+String(reference.attempt).padStart(2,'0')+'/attempt-change.json';
    if(!['repair-attempts.json',perAttempt].includes(source.path) || !source.tag || source.tag===tag)
      throw Error('Transfer requires another owned run repair receipt');
    const record=readJson(source.file);
    const repair=source.path===perAttempt && record?.attempt===reference.attempt?record:
      Array.isArray(record)?record.find(row=>row.attempt===reference.attempt):null;
    if(!repair?.hypothesis || !repair.diff || canonical(repair.hypothesis.expected)!==canonical(expected) ||
        canonical(repair.hypothesis.guardrails)!==canonical(value.guardrails))
      throw Error('Transfer must use the original expected gain and guardrails');
    transferFrom={tag:source.tag,attempt:reference.attempt,evidenceId:reference.evidence_id,
      fingerprint:hypothesisFingerprint(repair.hypothesis,repair.diff),changes:repair.diff};
  }
  const diagnosis=Object.fromEntries(['target','observation','counterevidence','effect_evidence'].filter(key=>value[key]!=null).map(key=>[key,text(key)]));
  return {...diagnosis,cause:text('cause'),evidence:references,
    ...(quantitative || value.side_effects!=null ? {sideEffects:text('side_effects')} : {}),
    ...(quantitative || value.falsify!=null ? {falsify:text('falsify')} : {}),
    ...(transferFrom?{transferFrom}:{}),
    expected:expected?{metric:expected.metric,min_gain:expected.min_gain}:null,guardrails:guardrails.map(({metric,max_regression})=>({metric,max_regression}))};
}

const metricKeys={setupNs:'timing__setup__ws',holdNs:'timing__hold__ws',
  slewViolations:'design__max_slew_violation__count',capViolations:'design__max_cap_violation__count'};
function observations(raw,verdict) {
  const metrics=raw?.metrics ?? raw ?? {};
  return Object.fromEntries(Object.entries(metricKeys).map(([key,prefix])=>{
    const corners=Object.entries(metrics).filter(([name,value])=>name.startsWith(prefix+'__corner:') && Number.isFinite(value));
    if(!corners.length){
      const mode={capViolations:'max_cap',slewViolations:'max_slew'}[key];
      const measured=mode&&metrics['timing__drv__'+mode];
      const reported=mode&&verdict?.electrical_checks?.[mode]?.count;
      const value=Number.isFinite(measured)?measured:reported;
      if(mode && Number.isFinite(value) && Number.isFinite(metrics['timing__setup__ws__corner:typical']) &&
          Object.keys(metrics).filter(k=>k.startsWith('timing__setup__ws__corner:')).length===1)
        return [key,{value,corner:'typical',corners:[prefix+'__corner:typical']}];
      return [key,null];
    }
    const worst=corners.sort((a,b)=>directions[key]*(a[1]-b[1]))[0];
    return [key,{value:worst[1],corner:worst[0].slice(prefix.length+9),corners:corners.map(([name])=>name).sort()}];
  }));
}

export function compareRepairObservations(before,after,hypothesis) {
  const deltas=Object.fromEntries(Object.keys(directions).map(key=>{
    const a=before?.[key],b=after?.[key];
    return [key,a && b && a.stage===b.stage && JSON.stringify(a.corners)===JSON.stringify(b.corners)?
      (b.value-a.value)*directions[key]:null];
  }));
  const available=Object.values(deltas).filter(Number.isFinite);
  const better=available.some(value=>value>0), worse=available.some(value=>value<0);
  const outcome=better&&worse?'tradeoff':worse?'regression':better&&available.length===4?'improved':
    available.length===4?'unchanged':'inconclusive';
  let hypothesisStatus=null;
  if(hypothesis){
    const gain=deltas[hypothesis.expected?.metric];
    const guardrails=hypothesis.guardrails.map(rule=>({value:deltas[rule.metric],max:rule.max_regression}));
    hypothesisStatus=Number.isFinite(gain)&&gain<hypothesis.expected.min_gain ||
      guardrails.some(row=>Number.isFinite(row.value)&&row.value < -row.max)?'refuted':
      Number.isFinite(gain)&&guardrails.every(row=>Number.isFinite(row.value))?'supported':'inconclusive';
  }
  return {outcome,deltas,hypothesisStatus};
}

function targetObservation(job,tag,row,baseline) {
  const changes=row.changes?.ELECTRICAL_UPSIZE;
  const target=row.hypothesis?.target;
  if(!target&&!changes?.length)return null;
  const location='attempt-'+String(row.attempt).padStart(2,'0');
  const config=readJson(path.join(job,location,'input/config.json'));
  const top=config?.DESIGN_NAME;
  if(!top || !/^[\w$.-]+$/.test(top))return null;
  const platform=recordedOrfsPdk(config?.PDK);
  if(!platform)return null;
  const log=location+'/implementation/logs/'+platform+'/'+top+'/base/5_1_grt.log';
  const markers=new Map();
  if(changes?.length)try{
    const lines=fs.readFileSync(confined(job,log),'utf8').split(/\r?\n/);
    lines.forEach((line,index)=>{
      const text=line.trim();
      if(text.startsWith('CHIPGO_REPAIR_APPLIED ')&&!markers.has(text))markers.set(text,index+1);
    });
  }catch{ /* A remote log may not have been fetched. Keep each observation unverified. */ }
  const applied=changes?.map(change=>{
    const marker='CHIPGO_REPAIR_APPLIED '+[change.instance,change.from,change.to].join(' ');
    const line=markers.get(marker);
    return {instance:change.instance,requested:change.to,status:line?'observed':'unverified',
      ...(line?{line,source:artifactReference(log,tag)}:{})};
  });
  const check={capViolations:'max_cap',slewViolations:'max_slew',setupNs:'setup',holdNs:'hold'}[row.hypothesis?.expected?.metric];
  if(!check||!target||!baseline)return {applied:applied??[]};
  const query={check,object:target,limit:1};
  const before=violationIndex(job,tag,baseline.attempt,query);
  const after=violationIndex(job,tag,row.attempt,query);
  const observed=after?.summary[check]?.status==='complete'&&before?.total>0;
  const remaining=after?.rows[0];
  const outcome=!observed?'unverified':!remaining?'cleared':
    remaining.slack>before.rows[0].slack?'improved':remaining.slack<before.rows[0].slack?'regressed':'unchanged';
  return {target,check,applied:applied??[],before:before?.rows[0]??null,after:remaining??null,outcome};
}

// Only compare measurements from the same analysis stage and corner set.
// A stage result is diagnostic evidence and cannot grant acceptance.
function registeredCandidate(job, name, tag, manifest, read) {
  const metrics = {setupNs:null,holdNs:null,slewViolations:null,capViolations:null};
  const profile = manifest.flowProfile;
  const checkpoint = [];
  let metricRef = null;
  const fields = new Map([
    ['setup_ns',['setupNs','ns']], ['hold_ns',['holdNs','ns']],
    ['slew_violations',['slewViolations','count']], ['cap_violations',['capViolations','count']],
  ]);
  const hash = file => digest(confined(job,name+'/'+file));
  for (const stage of definition.stages) {
    const boundary = name+'/checkpoints/'+stage+'.json';
    const seal = read(boundary);
    const file = stage+'-execution.json';
    const receipt = read(name+'/'+file);
    if (!seal || !receipt) break;
    try {
      if (seal.stage!==stage || receipt.stage!==stage || receipt.passed!==true ||
          seal.inputLock!==hash('input-lock.json') || seal.completedReceipts?.[stage]!==hash(file) ||
          canonical(seal.toolIdentity)!==canonical(manifest.tool_identity)) break;
      checkpoint.push({stage,...artifactReference(boundary,tag)});
      const groups = new Map();
      const hashes = new Map();
      for (const row of receipt.metrics ?? []) {
        const [key,unit] = fields.get(row?.key) ?? [];
        if (!key || unit!==row.unit || !Number.isFinite(row.value) ||
            unit==='count' && (!Number.isSafeInteger(row.value) || row.value<0) ||
            !profile.technology.corners.includes(row.corner)) continue;
        if (!row.report?.startsWith('steps/'+stage+'/') || !seal.files?.[row.report]) continue;
        if (!hashes.has(row.report)) hashes.set(row.report,hash(row.report));
        if (hashes.get(row.report)!==row.sha256 || seal.files[row.report]!==row.sha256) continue;
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(row);
      }
      if (groups.size) {
        for (const key of Object.keys(metrics)) metrics[key]=null;
        for (const [key,rows] of groups) {
          const worst = rows.reduce((a,b)=>directions[key]*(a.value-b.value)<=0?a:b);
          metrics[key]={value:worst.value,corner:worst.corner,stage,
            corners:[...new Set(rows.map(row=>row.corner))].sort()};
        }
        metricRef = artifactReference(name+'/'+file,tag);
      }
    } catch { break; }
  }
  return {metrics,evidence: metricRef,checkpoint};
}

export function repairCandidates(job,tag,{includeFrontier=true}={}) {
  const read=relative=>{
    try{return readJson(confined(job,relative));}catch{return null;}
  };
  if(!fs.existsSync(job))return {candidates:[],frontier:[]};
  const manifest = read('manifest.json');
  const registered = !!manifest?.flowProfile?.adapters;
  const repairs=read('repair-attempts.json') ?? [];
  const candidates=fs.readdirSync(job,{withFileTypes:true}).filter(row=>row.isDirectory()&&/^attempt-\d+$/.test(row.name))
    .map(({name})=>{
      const attempt=Number(name.slice(8)),flow=name+'/input/runs/flow';
      let relative=flow+'/final/metrics.json';
      const verdict=read(name+'/verdict.json');
      let raw=null;
      if(!registered)try{
        if(!fs.existsSync(path.join(job,relative))){
          const steps=fs.readdirSync(confined(job,flow),{withFileTypes:true})
            .filter(step=>step.isDirectory()&&/-openroad-stapostpnr$/.test(step.name));
          if(steps.length!==1)throw Error('Extracted STA unavailable');
          relative=flow+'/'+steps[0].name+'/state_out.json';
        }
        const file=confined(job,relative);
        if(relative.endsWith('/metrics.json') && verdict?.metrics_sha256 && digest(file)!==verdict.metrics_sha256)
          throw Error('Verdict metrics digest mismatch');
        raw=readMetricsJson(file);
      }catch{}
      const attemptChange=name+'/attempt-change.json';
      const durable=read(attemptChange);
      const repair=durable ?? repairs.find(row=>row.attempt===attempt);
      let accepted=false;
      if(verdict?.passed===true){
        try {accepted=implementationResults(path.join(job,name)).accepted;} catch {}
      }
      return {attempt,verdict:verdict?.result_status ?? null,accepted,
        implementation:verdict?.artifacts?.nl?.sha256 && verdict?.artifacts?.def?.sha256?
          {netlist:verdict.artifacts.nl.sha256,def:verdict.artifacts.def.sha256,sdc:verdict.artifacts.sdc?.sha256,spef:verdict.artifacts.spef?.sha256}:null,
        ...(registered ? registeredCandidate(job,name,tag,manifest,read) : {
        metrics:observations(raw,verdict),evidence:raw?artifactReference(relative,tag):null,
        checkpoint:['synthesis','floorplan','placement'].filter(stage=>read(name+'/checkpoint-'+stage+'.json'))
          .map(stage=>({stage,...artifactReference(name+'/checkpoint-'+stage+'.json',tag)})),
        }),
        hypothesis:repair?.hypothesis ?? null,comparison:repair?.comparison ?? null,
        changes:repair?.diff??null,reason:repair?.reason??null,
        repairEvidence:repair?artifactReference(durable?attemptChange:'repair-attempts.json',tag):null};
    }).sort((a,b)=>a.attempt-b.attempt);
  for(const row of candidates){
    const base=candidates.find(other=>other.attempt===(row.comparison?.attempt ?? row.attempt-1));
    const same=row.implementation&&candidates.find(other=>other.attempt<row.attempt&&other.implementation?.netlist===row.implementation.netlist&&other.implementation.def===row.implementation.def);
    if(same)row.identicalImplementation={attempt:same.attempt,netlistAndDef:true,
      sameSignoffInputs:Boolean(row.implementation.spef&&row.implementation.sdc&&row.implementation.spef===same.implementation.spef&&row.implementation.sdc===same.implementation.sdc)};
    if(base)row.observed=compareRepairObservations(base.metrics,row.metrics,row.hypothesis);
    const target=!registered && targetObservation(job,tag,row,base);
    if(target)row.targetObservation=target;
    if(row.comparison){
      const checkpoint=read('attempt-'+String(row.attempt).padStart(2,'0')+'/checkpoint-reuse.json');
      row.sameCheckpoint=Boolean(row.comparison.sha256) &&
        (checkpoint?.manifest_sha256??checkpoint?.checkpoint_sha256)===row.comparison.sha256 &&
        checkpointSourceAttempt(checkpoint)===row.comparison.attempt &&
        (!checkpoint.source_run || checkpoint.source_run===tag) && (!checkpoint.stage || checkpoint.stage===row.comparison.stage);
    }
    if(row.hypothesis && row.observed && !row.sameCheckpoint){
      row.observed.thresholdStatus=row.observed.hypothesisStatus;
      row.observed.hypothesisStatus='inconclusive';
    }
  }
  const measured=includeFrontier?candidates.filter(row=>Object.values(row.metrics).every(Boolean)):[];
  return {candidates,frontier:measured.filter(row=>!measured.some(other=>other!==row &&
    compareRepairObservations(row.metrics,other.metrics).outcome==='improved')).map(row=>row.attempt)};
}
