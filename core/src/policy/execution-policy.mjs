import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {validateCostBudget} from './cost-budget.mjs';
const read=(p,fallback={})=>fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):fallback;
export const DEFAULT_STAGE_TIMEOUT_SECONDS = 2 * 60 * 60;
export const DEFAULT_REPAIR_POLICY=Object.freeze({mode:'rtl-and-physical',max_attempts:10,autopilot_actions:100,protocol_retries:2,protocol_retries_per_turn:6});
export const EXECUTION_BOUNDS=Object.freeze({max_attempts:[1,1000],autopilot_actions:[1,1000],protocol_retries:[0,5],protocol_retries_per_turn:[0,20]});
export const EXECUTION_OPTIONS_DESCRIPTION='execution: mode, physical_locks, confirm_physical_reruns, require_power_workload (true for requested gate activity), '+Object.keys(EXECUTION_BOUNDS).join(', ')+', cost_budget:{limits,reserve?,usdPerMillionTokens?}. Dimensions: wallSeconds, edaCoreHours, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, costUsd. reserve is available for acceptance and delivery. Set max_attempts and autopilot_actions when the user specifies those limits. Use physical_locks only for explicit fixed parameters. Starting from defaults permits subsequent tuning. Omit unspecified fields for defaults of '+DEFAULT_REPAIR_POLICY.max_attempts+' total attempts including the first and '+DEFAULT_REPAIR_POLICY.autopilot_actions+' automatic actions. Per-stage timeout belongs to eda_begin.';
export function validateExecution(value={}){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('execution must be an object');
  for(const [k,v] of Object.entries(value)){
    if(k==='cost_budget'){validateCostBudget(v);continue;}
    if(k==='physical_locks'){
      const keys=['DIE_AREA','CORE_AREA','CORE_UTILIZATION','CORE_ASPECT_RATIO','CORE_MARGIN','PLACE_DENSITY'];
      if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(x=>!keys.includes(x)))throw Error('Invalid physical_locks');
      continue;
    }
    if(k==='mode'){if(!['physical-only','rtl-and-physical'].includes(v))throw Error('Invalid implementation mode: use physical-only or rtl-and-physical. Put local or ssh in task_propose.execution_target.mode.');continue;}
    if(k==='confirm_physical_reruns'||k==='require_power_workload'){if(typeof v!=='boolean')throw Error(k+' must be a boolean');continue;}
    if(!Object.hasOwn(EXECUTION_BOUNDS,k)){
      const hint=['minimum_memory_mib','timeout','functional_timeout'].includes(k)
        ? 'Pass this value directly to eda_begin.' : EXECUTION_OPTIONS_DESCRIPTION;
      throw Error('Invalid execution policy: '+k+'. '+hint);
    }
    const [min,max]=EXECUTION_BOUNDS[k];
    if(!Number.isInteger(v)||v<min||v>max)throw Error('Invalid execution policy: '+k+' must be an integer from '+min+' to '+max+'.');
  }
  return value;
}
export function proposalExecution(task,definition,request=''){
  const value={...DEFAULT_REPAIR_POLICY,...validateExecution(definition.execution||{})};
  if(/不(?:要)?(?:修改|改变|改动|改)\s*(?:源码\s*)?RTL|RTL\s*(?:不变|保持不变)|只做.{0,8}(?:后端|物理)|no\s+RTL\s+(?:edits?|changes?)|physical[- ]only|do not (?:modify|change).*RTL/i.test(request))value.mode='physical-only';
  return value;
}

export function applyLauncherOptions(definition, request) {
  const match = /^ChipGOTaskOptions: (\{[^\r\n]{0,2400}\})\s*$/m.exec(request);
  if (!match) return null;
  const input = JSON.parse(match[1]);
  if (input.acceptance !== undefined) definition.acceptance = input.acceptance;
  if (input.period !== undefined) definition.period = input.period;
  if (input.limits?.max_area !== undefined) definition.limits = {...definition.limits,max_area:input.limits.max_area};
  if (input.execution !== undefined) {
    const settings=validateExecution(input.execution);
    const previous=definition.execution || {};
    definition.execution={...previous,...settings};
    if (settings.physical_locks) definition.execution.physical_locks={...previous.physical_locks,...settings.physical_locks};
    if (settings.cost_budget) definition.execution.cost_budget={...previous.cost_budget,...settings.cost_budget,
      limits:{...previous.cost_budget?.limits,...settings.cost_budget.limits}};
  }
  return input.pdk ?? null;
}
export function executionPolicy(task,taskDir){
  const override=taskDir?read(path.join(taskDir,'repair-policy.json')):{};
  const budget=override.taskVersion===task?.version?{...validateExecution(override.policy||{})}:{};
  // A budget receipt never grants RTL permission, including a receipt created
  // while the task was still a draft. Scope belongs to confirmed requirements.
  delete budget.mode;
  delete budget.physical_locks;
  delete budget.cost_budget;
  delete budget.confirm_physical_reruns;
  delete budget.require_power_workload;
  return {...DEFAULT_REPAIR_POLICY,...validateExecution(task?.definition?.execution||{}),...budget};
}
export function attemptBudget(task,taskDir,jobs){
  const policy=executionPolicy(task,taskDir),runs=[];
  for(const job of jobs){
    if(!fs.existsSync(job))continue;
    const attempts=fs.readdirSync(job,{withFileTypes:true}).filter(e=>e.isDirectory()&&/^attempt-\d+$/.test(e.name));
    let used=0;
    for(const a of attempts){const identity=read(path.join(job,a.name,'input/task-requirements.json'),null);if(task?.id&&identity?.id===task.id&&identity.version===task.version)used++;}
    if(used)runs.push({run:path.basename(job),attempts:used});
  }
  const used=runs.reduce((n,r)=>n+r.attempts,0);
  return {policy,used,remaining:Math.max(0,policy.max_attempts-used),runs,scope:'task-version-total; includes initial attempt and all recovery runs'};
}
function frozenWorkload(task) {
  const hashes = task.workSourceHashes ?? task.sourceHashes ?? {};
  return task.definition?.benchmark?.kind === 'local-snapshot' && hashes['tests/power/tb.sv'] ? hashes : null;
}
export function protectedRtl(task,taskDir){
  if(executionPolicy(task,taskDir).mode!=='physical-only')return [];
  const frozen = frozenWorkload(task);
  return Object.keys(task.workSourceHashes ?? task.sourceHashes ?? {}).filter(p=>(frozen && p.startsWith('tests/power/')) || /\.(v|sv|vh|svh|vhd|vhdl)$/i.test(p)&&!/(^|\/)(test|tests|verification|testbench|tb|sim)(\/|_)/i.test(p)&&!/(^|\/)(?:tb_|.*_tb\.)/i.test(p));
}
export function assertRtlPolicy(task,taskDir,admitted){
  const benchmark = task.definition?.benchmark;
  if(executionPolicy(task,taskDir).mode!=='physical-only' && (!benchmark || benchmark.kind==='local-snapshot'))return;
  const frozen = frozenWorkload(task);
  if (frozen) {
    const staged = admitted.source_hashes ?? {};
    const required = ['tests/power/tb.sv','tests/power/capture.svh','tests/power/workload.json'];
    const policy = admitted.dir ? read(path.join(admitted.dir,'power-policy.json'),{}) : {};
    const paths = new Set([...required,...Object.values(policy.data_files ?? {}),...(policy.models ?? []),
      ...Object.keys(staged).filter(p=>p.startsWith('tests/power/'))]);
    for (const file of paths) {
      if (staged[file] !== frozen[file] || (staged[file] && !Object.hasOwn(frozen,file)))
        throw Error('POWER_WORKLOAD_FROZEN: original benchmark inputs required: '+file);
    }
  }
  const original=new Set(Object.entries(task.sourceHashes||{}).filter(([p])=>/\.(v|sv|vh|svh|vhd|vhdl)$/i.test(p)).map(([,h])=>h));
  const patterns=(admitted.config.VERILOG_FILES||[]).map(p=>p.slice(5));
  for(const [rel,sha] of Object.entries(admitted.source_hashes||{})){
    if(patterns.some(p=>path.matchesGlob(rel,p))||/\.(vh|svh)$/.test(rel)){
      if(!original.has(sha) && !(rel==='tests/power/capture.svh' && sha===task.workSourceHashes?.[rel]))
        throw Error('RTL_EDIT_FORBIDDEN: physical-only task requires the original RTL: '+rel);
    }
  }
}
export function recordPolicy(taskDir,task,policy,confirmation){
  validateExecution(policy);const file=path.join(taskDir,'repair-policy.json');
  const value={schema:1,taskVersion:task.version,policy,confirmation,updatedAt:new Date().toISOString()};
  const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(value,null,2));fs.renameSync(temp,file);return value;
}
