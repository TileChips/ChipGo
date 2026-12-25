import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Desktop answerer for the upstream DSH user-questions capability. The private
// reply directory is never mounted in the Agent command container.
export function installQuestionAnswerer(ctx,spec,notify){
  ctx.on('user-questions/request',request=>new Promise((resolve,reject)=>{
    const id=crypto.randomUUID(),folder=path.join(spec.traceDir,'questions'),reply=path.join(folder,id+'.answer.json');
    fs.mkdirSync(folder,{recursive:true});
    const item={id,questions:request.questions,state:'pending',at:new Date().toISOString()};
    fs.writeFileSync(path.join(folder,id+'.json'),JSON.stringify(item));
    let timer;const cleanup=()=>{clearInterval(timer);request.signal?.removeEventListener('abort',abort);};
    const abort=()=>{cleanup();notify('studio.question-end',{id,state:'cancelled'});reject(Error('User stopped the task while waiting for an answer'));};
    if(request.signal?.aborted){abort();return;}
    request.signal?.addEventListener('abort',abort,{once:true});
    timer=setInterval(()=>{if(!fs.existsSync(reply))return;try{const answer=JSON.parse(fs.readFileSync(reply,'utf8'));spec.userRequest=[spec.userRequest,...(answer.answers||[]).flatMap(a=>[...(a.selected||[]),a.custom].filter(Boolean))].filter(Boolean).join('\n');cleanup();notify('studio.question-end',{id,state:'answered'});resolve(answer);}catch(e){cleanup();reject(e);}},150);
    notify('studio.question',item);
  }));
}
