import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {PROGRESS_POLICY} from '@chipgo/core/policy/verification-policy';
import {canonical} from '../../../../engine/runner/api/tasks.mjs';
import {digest} from '../../../../engine/runner/api/projects.mjs';
import {readJson} from './state.mjs';

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>{
    const file=path.join(entry.parentPath,entry.name);
    return [path.relative(dir,file).replaceAll('\\','/'),digest(file)];
  }));
}

export function unchangedVerificationStop(jobs, admitted, identity, workspace, flow) {
  if(![PROGRESS_POLICY,'adaptive-pre-pnr'].includes(identity?.verificationPolicy))return null;
  const stop=identity.verificationPolicy===PROGRESS_POLICY?'verification_stalled':'budget_exhausted';
  let currentInputs, currentController, pins;
  const lock = flow?.toolchain?.lock;
  if (lock) {
    pins = {...lock};
    delete pins.build;
  }
  for(const job of jobs){
    const manifest=readJson(path.join(job,'manifest.json'));
    if(!manifest?.task||manifest.task.id!==identity.id||manifest.task.version!==identity.version||
       manifest.task.requirementHash!==identity.requirementHash||!manifest.inputs||!manifest.controller)continue;
    const attemptFolders=fs.readdirSync(job,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&/^attempt-\d+$/.test(entry.name));
    for(const {name} of attemptFolders){
      const attempt=path.join(job,name);
      const receipt=`${name}/synthesis-functional/verdict.json`;
      const file=path.join(job,receipt);
      const gate=readJson(file);
      const seal=readJson(path.join(attempt,'synthesis-functional/seal.json'));
      if(gate?.passed!==false||gate.status!==stop||seal?.result!==receipt||
         !seal.files?.[receipt]||digest(file)!==seal.files[receipt])continue;
      if(canonical(readJson(path.join(attempt,'input/config.json')))!==canonical(admitted.config))continue;
      currentInputs??=snapshot(admitted.dir);
      if(canonical(currentInputs)!==canonical(manifest.inputs))continue;
      const engine=engineDirectory(workspace);
      if(!currentController) {
        const files=fs.readdirSync(engine).filter(name=>name.endsWith('.py'));
        if(lock){
          for(const folder of ['optimization','verification']){
            const subdir=path.join(engine,folder);
            if(fs.existsSync(subdir))for(const file of fs.readdirSync(subdir))
              if(file.endsWith('.py'))files.push(folder+'/'+file);
          }
          files.push('implementation-parameters.json','flow-stages.json','flow-providers.json','simulation-protocol.json',
          'cts_repair_budget.tcl','port_antenna_repair.tcl','floorplan_constraints.tcl','pdn_connectivity.tcl','synth_netlist_compat.tcl');
        }
        currentController=Object.fromEntries(files.map(name=>[name,digest(path.join(engine,name))]));
      }
      if(canonical(currentController)!==canonical(manifest.controller))continue;
      pins??=readJson(path.join(engine,'orfs-lock.json'));
      if(!pins?.image_id||pins.image_id!==manifest.tool_identity?.image_id)continue;
      if(lock) {
        // Python extends the runtime pins with PDK fields. Compare the whole frozen
        // flow (including technology) and every runtime field independently.
        if(canonical(flow)!==canonical(manifest.flowProfile) ||
           manifest.pins?.platform!==flow.technology.pdk ||
           Object.entries(pins).some(([key,value])=>canonical(value)!==canonical(manifest.pins?.[key])))continue;
      } else if(canonical(pins)!==canonical(manifest.pins))continue;
      return {tag:path.basename(job),attempt:name,receipt};
    }
  }
  return null;
}
