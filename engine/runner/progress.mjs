import fs from 'node:fs';
import path from 'node:path';
const discovery=new Set(['project_list','project_read','project_search','project_run','eda_environment']);
const progress=new Set(['task_propose','task_revise','task_note','project_write','project_edit','eda_begin','eda_functional','eda_stage','eda_review','eda_verify']);
export class ProgressTracker{
  constructor(dir){this.file=path.join(dir,'progress.json');this.count=0;}
  record(name,result){
    if(progress.has(name)){this.count=0;return result;}
    if(!discovery.has(name))return result;
    this.count++;if(this.count%12)return result;
    const checkpoint={at:new Date().toISOString(),discoveryCalls:this.count,lastTool:name,
      instruction:'Exploration has not advanced an executable stage. Briefly tell the user what the evidence shows, identify the candidate and state one next step. Save findings in task_note. If ready, call task_propose for confirmation and implement. Ask now about any missing scope or clock. Inspect available frontends and simulators with eda_environment before further trials. Preserve the requirements. This reminder imposes no tool limit.'};
    fs.writeFileSync(this.file,JSON.stringify(checkpoint,null,2));
    return {...result,progressCheckpoint:checkpoint};
  }
}
