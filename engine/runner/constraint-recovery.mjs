import fs from 'node:fs';
import path from 'node:path';

const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
// Called by the Host with owned engine directories, never with model claims.
// An unusable, generated SDC is an implementation defect, not a new user goal.
export function constraintRecovery(task, state, jobs) {
  if(!task?.requirements || !state?.failed || state.stage_index!==0 || !jobs.length) return null;
  const locked=new Set(), evidence=[];
  for(const job of jobs){
    if(!fs.existsSync(job))return null;
    for(const attempt of fs.readdirSync(job,{withFileTypes:true}).filter(e=>e.isDirectory()&&/^attempt-\d+$/.test(e.name))){
      const folder=path.join(job,attempt.name), identityFile=path.join(folder,'input/task-requirements.json');
      if(!fs.existsSync(identityFile))return null;
      const identity=read(identityFile);
      if(identity.id!==task.id || identity.version!==task.version)continue;
      const flow=path.join(folder,'input/runs/flow');
      if(!fs.existsSync(flow))continue;
      for(const step of fs.readdirSync(flow,{withFileTypes:true}).filter(e=>e.isDirectory())){
        const file=path.join(flow,step.name,'constraint-admission.json');
        if(!fs.existsSync(file))continue;
        if(read(file).passed===true){
          if(step.name.endsWith('-demo-signoffconstraintadmission'))locked.add('SIGNOFF_SDC_FILE');
          else locked.add('PNR_SDC_FILE');
          evidence.push(file);
        }
      }
      if(fs.existsSync(path.join(folder,'synthesis-checkpoint.json'))){locked.add('PNR_SDC_FILE');locked.add('SIGNOFF_SDC_FILE');}
    }
  }
  const keys=['PNR_SDC_FILE','SIGNOFF_SDC_FILE'].filter(k=>!locked.has(k));
  return keys.length?{allowed:true,keys,evidence,jobs,reason:'Generated SDC has not yet passed evaluated constraint admission'}:null;
}
