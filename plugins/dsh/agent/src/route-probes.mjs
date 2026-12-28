import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {confined,digest} from '../../../../engine/runner/api/projects.mjs';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {artifactReference} from '../../../../engine/runner/api/results.mjs';
import {readJson} from './state.mjs';
import {select} from './select.mjs';

const attemptFolder = n=>'attempt-'+String(n).padStart(2,'0');

// Progress is a live snapshot. Only the engine's verified receipts supply metrics.
export function explorationProgress(row){
  if(row?.scope!=='orfs-exploration' || !Array.isArray(row.candidates))return null;
  return {...select(row,['scope','status','active_stage','parallelism','seconds','checkpoint']),
    candidates:row.candidates.map(candidate=>select(candidate,['id','status','changes'])),
    resultsTool:'eda_repair_policy'};
}

export function probeSummary(row,tag) {
  if(!row?.receipt || !row.checkpoint_sha256)return null;
  if(row.scope==='orfs-exploration'){
    return {stage:'exploration',status:row.status,returncode:row.returncode,checkpoint:row.checkpoint,checkpointHash:row.checkpoint_sha256,
      through:row.plan.through,parallelism:row.parallelism,candidates:row.candidates,comparisons:row.comparisons??[],
      reused:row.reused===true,seconds:row.seconds,formalRouteVerified:false,evidence:artifactReference(row.receipt,tag)};
  }
  const sample=row.reports?.filter(r=>r.round!=null&&r.iteration!=null)
    .sort((a,b)=>b.round-a.round||b.iteration-a.iteration)[0];
  return {stage:'route_probe',status:row.status??'unknown',returncode:row.returncode??null,
    checkpoint:row.checkpoint,checkpointHash:row.checkpoint_sha256,adjustment:row.adjustment??null,
    reused:row.reused===true,seconds:row.wall_seconds??row.seconds,iteration:row.progress?.iteration??null,
    sample:sample?{round:sample.round,iteration:sample.iteration,coverage:sample.coverage,markers:sample.markers,
      overflow:sample.overflow_sum,peak:sample.peak}:null,
    finalCongestion:row.final_congestion??null,formalRouteVerified:false,
    reviewPhaseAtProbe:({placement:'placement',cts:'failure'})[row.checkpoint?.checkpoint_stage]??null,
    evidence:artifactReference(row.receipt,tag),
    comparisons:(row.comparisons??[]).map(c=>{
      const m=c.measurements;
      const reduction=c.status==='comparable'&&m?.before>0&&Number.isFinite(m.after)?100*(m.before-m.after)/m.before:null;
      return {status:c.status,measurements:m??null,overflowReductionPct:reduction,baseline:artifactReference(c.baseline,tag)};
    })};
}

export function probeReceipts(job,attempt){
  if(!Number.isSafeInteger(attempt)||attempt<1)return [];
  const folder=attemptFolder(attempt)+'/route-probes';
  if(!fs.existsSync(path.join(job,folder)))return [];
  const rows=[];
  for(const name of fs.readdirSync(confined(job,folder))){
    if(!/^[a-f0-9]{64}$/.test(name))continue;
    const relative=folder+'/'+name+'/receipt.json';
    if(!fs.existsSync(path.join(job,relative)))continue;
    const receipt=readJson(confined(job,relative));
    if(receipt?.receipt===relative && receipt.checkpoint_sha256)rows.push(receipt);
  }
  return rows;
}

// The engine stores one fixture per (sealed checkpoint digest, effective config).
// Compare the persisted fixture rather than duplicating Python JSON number formatting.
export function planProbe(job,run,args){
  // Batch receipts depend on the full reviewed plan. Never join a single capacity probe.
  if(args.exploration!==undefined)return null;
  const selection=args.checkpoint,n=run.state?.engineState?.attempt;
  if(!selection||Object.keys(selection).length!==2||selection.baseline_attempt!==n||!Number.isInteger(n)||n<1||
      !['placement','cts'].includes(selection.checkpoint_stage))return null;
  const folder=attemptFolder(n),file=folder+'/checkpoints/'+selection.checkpoint_stage+'.json';
  if(!fs.existsSync(path.join(job,file)))return null;
  const manifest=confined(job,file),hash=digest(manifest),image=readJson(manifest)?.image;
  const configPath=folder+'/input/config.json';
  if(!fs.existsSync(path.join(job,configPath)))return null;
  const config=readJson(confined(job,configPath));
  if(!config||!image)return null;
  if(args.routing_layer_adjustment!=null)config.ROUTING_LAYER_ADJUSTMENT=args.routing_layer_adjustment;
  const deadline=Math.min(600,run.run.begin.timeout??600);
  const key=createHash('sha256').update(canonical([run.runId,n,hash,config,image,deadline,5])).digest('hex');
  for(const row of probeReceipts(job,n)){
    if(row.checkpoint_sha256!==hash||row.image!==image||row.probe_deadline_seconds!==deadline||row.probe_iterations!==5)continue;
    const fixturePath=path.posix.dirname(row.receipt)+'/fixture.json';
    if(!fs.existsSync(path.join(job,fixturePath)))continue;
    const fixture=readJson(confined(job,fixturePath));
    if(fixture?.checkpoint_sha256===hash && canonical(fixture.config)===canonical(config))
      return {key,cached:probeSummary({...row,reused:true},run.run.tag)};
  }
  return {key};
}

// Publish the complete owner atomically. Separate call/idempotency receipts remain auditable.
export function claimProbe(session,key,id){
  const directory=path.join(session.dir,'probe-requests');
  fs.mkdirSync(directory,{recursive:true});
  let file=path.join(directory,key+'.json');
  const tmp=path.join(directory,randomUUID()+'.tmp');
  fs.writeFileSync(tmp,JSON.stringify({operationId:id,pid:process.pid}));
  try{
    for(;;){
      try{
        fs.linkSync(tmp,file);
        return {owner:id};
      }catch(error){if(error.code!=='EEXIST')throw error;}
      const previous=JSON.parse(fs.readFileSync(file,'utf8'));
      if(previous.operationId===id)return {owner:id};
      const record=readJson(path.join(session.dir,'operations',previous.operationId,'operation.json'));
      const link=record?.links?.at(-1);
      const response=link&&readJson(path.join(session.dir,link.directory,'responses',link.requestId+'.json'));
      if(response?.ok && response.result?.receipt)return {owner:previous.operationId,receipt:response.result};
      let abandoned=false;
      if(Number.isSafeInteger(previous.pid)){
        try{process.kill(previous.pid,0);}catch(error){
          if(error.code==='ESRCH'){
            const queue=link&&path.join(session.dir,link.directory,'requests');
            abandoned=!queue||!fs.existsSync(queue)||!fs.readdirSync(queue).some(name=>name.endsWith('-'+link.requestId+'.json'));
          }
        }
      }
      if(!abandoned && !response && !['failed','blocked','interrupted','cancelled'].includes(record?.executionStatus)){
        return {owner:previous.operationId};
      }
      // A new request can claim the successor after a failed or abandoned dispatch.
      // Immutable links prevent contenders from deleting a newer owner's lease.
      file=path.join(directory,key+'-'+previous.operationId+'.json');
    }
  }finally{fs.unlinkSync(tmp);}
}
