// Replay probe decisions in event order against receipts owned by the exported session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {confined} from '../../engine/runner/api/projects.mjs';
import {planProbe,claimProbe} from '../../plugins/dsh/agent/src/route-probes.mjs';
import {decisionSnapshot} from '../../plugins/dsh/agent/src/decision-context.mjs';
import {engineRunDir} from '../../plugins/dsh/agent/src/runs.mjs';

const [header,...events]=fs.readFileSync(process.argv[2],'utf8').trim().split(/\r?\n/).map(JSON.parse);
const workspace=fileURLToPath(new URL('../../',import.meta.url));
const source=confined(path.join(workspace,'desktop/eda/.runtime/dsh'),header.id);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-probe-replay-'));
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const session={workspace:tmp,dir:tmp,sessionFile:path.join(tmp,'session.json'),task:()=>null,taskDir:tmp};
const calls=new Map(),dispatches=new Map(),notices=[];
let reused=0,joined=0;
try{
  for(const event of events){
    const data=event.data;
    if(event.type==='tool/call'&&data.name==='eda_route_probe')calls.set(data.callId,JSON.parse(data.arguments));
    if(event.type==='tool/result'&&calls.has(data.message.toolCallId)){
      const args=calls.get(data.message.toolCallId),reply=JSON.parse(data.message.content[0].text);
      const op=read(confined(source,'operations/'+reply.operationId+'/operation.json')),link=op.links.at(-1);
      const archivedRun=read(confined(source,link.directory+'/run.json'));
      const attempt=args.checkpoint.baseline_attempt,folder='attempt-'+String(attempt).padStart(2,'0');
      const run={runId:archivedRun.runId,run:archivedRun,state:{engineState:{attempt}}};
      const original=engineRunDir(workspace,link.tag),job=engineRunDir(tmp,link.tag);
      const reveal=relative=>{
        const destination=path.join(job,relative);
        fs.mkdirSync(path.dirname(destination),{recursive:true});
        fs.copyFileSync(confined(original,relative),destination);
      };
      reveal(folder+'/input/config.json');
      reveal(folder+'/checkpoints/'+args.checkpoint.checkpoint_stage+'.json');
      fs.writeFileSync(session.sessionFile,JSON.stringify({boundTags:[link.tag]}));
      const plan=planProbe(job,run,args);
      if(!plan)throw Error('Missing sealed probe identity at event '+event.seq);
      if(plan.cached)reused++;
      else if(claimProbe(session,plan.key,op.id).owner!==op.id)joined++;
      else dispatches.set(op.id,{run,op,link,reveal,args,job});
    }
    if(event.type!=='user/message'||data.source?.kind!=='eda-execution')continue;
    const notice=JSON.parse(data.content[0].text),item=dispatches.get(notice.operationId);
    if(!item)continue;
    const {run,op,link,reveal}=item;
    const response=read(confined(source,link.directory+'/responses/'+link.requestId+'.json'));
    const receipt=response.result.receipt;
    for(const name of ['fixture.json','receipt.json'])reveal(path.posix.dirname(receipt)+'/'+name);
    const previous=notice.snapshot;
    const folder=receipt.split('/')[0];
    if(previous?.result?.failure||previous?.formalRouteFailure)reveal(folder+'/route-execution.json');
    run.state.engineState={attempt:item.args.checkpoint.baseline_attempt,phase:previous?.phase};
    const snapshot=decisionSnapshot(session,run,op,response);
    notices.push({seq:event.seq,stage:snapshot.stage,status:snapshot.result.status,
      transportOk:snapshot.result.transportOk,ok:snapshot.result.ok,
      formalRouteFailure:snapshot.formalRouteFailure,probe:snapshot.probe,completed:snapshot.completedProbes.length});
  }
  console.log(JSON.stringify({calls:calls.size,dispatches:dispatches.size,reused,joined,wakes:notices.length,notices},null,2));
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
