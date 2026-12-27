import {createHash} from 'node:crypto';
import {analystAccess,isAnalyst} from './collaboration.mjs';
import {deliveryOnly, costBudget, costConfig, costDirectory, recordCost, budgetExhausted} from '@chipgo/core/policy/cost-budget';
import {linuxPath} from '../../../../engine/runner/api/execution.mjs';
import {appendEvaluationEvent} from './evaluation-events.mjs';

const modelFields = ['wallSeconds','inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','costUsd'];
const delivery = new Set(['eda_verify','eda_reverify','eda_report','eda_power','eda_export_lef']);
const recovery = new Set(['eda_restart','eda_apply_optimization','experiment_fork','eda_recover','eda_route_probe']);
const implementation = new Set(['eda_begin','eda_stage','eda_advance','eda_autopilot','eda_functional',
  'project_write','project_edit','project_run']);
const preparation = new Set(['task_source','task_propose','project_prepare','eda_config_check','eda_sdc_prepare',
  'eda_reference_prepare','eda_reference_register','eda_acceptance_preflight','eda_environment','eda_preflight','eda_resources']);
const readOnlyPreparation = new Set(['task_source','eda_preflight','eda_resources']);
const workerSpans = new Set(['eda_advance','eda_autopilot','eda_stage','eda_restart','eda_apply_optimization','experiment_fork','eda_verify','eda_power','eda_route_probe']);
const launchTools = new Set(['eda_begin','eda_restart','eda_apply_optimization','experiment_fork','eda_route_probe','project_run']);
export {deliveryOnly};
// Advancement stays visible in the delivery reserve, but the worker must only
// dispatch final acceptance/power/review actions in this mode.
export const consumesWork = name => !['eda_advance','eda_autopilot'].includes(name) &&
  (implementation.has(name) || recovery.has(name) || (preparation.has(name) && !readOnlyPreparation.has(name)));
export const costSpanInHost = (name,args) => name==='eda_restart' && args?.design!==undefined ?
  args.autonomous!==true : !workerSpans.has(name) && !(name==='eda_begin' && args?.autonomous);

export async function costCommandArgs(session, phase, argv) {
  if (!session.task()) return argv;
  const budget = costConfig(session.taskDir,session.task());
  budget.directory=await linuxPath(budget.directory,session.provider.distro);
  return ['env','CHIPGO_TASK_COST='+JSON.stringify(budget),'CHIPGO_COST_PHASE='+phase,...argv];
}

export function toolCostPhase(task, name, args) {
  if (!task || task.requirementsStatus === 'draft' || preparation.has(name)) return 'preparation';
  if (delivery.has(name) || name==='eda_stage' && args?.name==='signoff') return 'delivery';
  if (recovery.has(name) || args?.recovery_reason) return 'recovery';
  if (implementation.has(name)) return 'implementation';
  return 'diagnosis';
}

export function toolBudgetBlock(session, task, name, phase) {
  if (!task?.definition?.execution?.cost_budget ||
      (!consumesWork(name) && !delivery.has(name))) return [];
  // Durable advancement can execute final acceptance. The worker checks each
  // selected operation using its own phase and remaining shared allowance.
  if (['eda_advance','eda_autopilot','eda_recover','eda_report'].includes(name)) return [];
  const budget = costBudget(session.taskDir,task);
  return budgetExhausted(phase==='delivery'?budget.remaining:budget.workRemaining,
    launchTools.has(name)?['wallSeconds','edaCoreHours']:['wallSeconds']);
}

export function installTaskCost(ctx, store) {
  const active = new WeakMap();
  // Pending model calls do not have usage receipts yet. Reserve their maximum
  // output within the same task version, including parallel DSH activations.
  const reservations = new Map();
  const outputCaps = new WeakMap();
  ctx.on?.('agent/request', async ({agent,turn,step,signal}, next) => {
    const delegated=isAnalyst(agent);
    const session = delegated ? analystAccess(store,agent).owner : store.forExec({agent});
    const task = session.task();
    const exhaustedEvent=fields=>{
      if(task)appendEvaluationEvent(session.traceDir,{kind:'budget-stop',source:'rule-controller',taskId:task.id,
        taskVersion:task.version,failureClass:'budget_exhausted',action:'model-request',fields});
    };
    const config = await next();
    const startedAt = Date.now();
    let phase = session.costPhase ?? (task?.requirementsStatus==='confirmed'?'implementation':'preparation');
    const budget = costBudget(session.taskDir,task,startedAt);
    if (delegated) {
      analystAccess(store,agent);
      phase='diagnosis';
    } else {
      session.modelDeliveryOnly=deliveryOnly(budget);
      if (session.modelDeliveryOnly) phase='delivery';
    }
    const remaining = phase==='delivery'?budget.remaining:budget.workRemaining;
    const exhausted = budgetExhausted(remaining,modelFields);
    if (exhausted.length){
      exhaustedEvent(exhausted);
      throw Error('TASK_COST_BUDGET_EXHAUSTED: '+exhausted.join(', '));
    }
    const prior = outputCaps.get(agent);
    const base = config.maxTokens===prior?.applied ? prior?.base : config.maxTokens;
    const rates = task?.definition?.execution?.cost_budget?.usdPerMillionTokens;
    const feeTokens = rates?.outputTokens > 0 && remaining.costUsd !== undefined ?
      remaining.costUsd*1e6/rates.outputTokens : Infinity;
    active.get(agent.session)?.stop();
    signal?.throwIfAborted();
    const dir=costDirectory(session.taskDir,task);
    const held=reservations.get(dir) ?? 0;
    const free=Math.floor(Math.min(remaining.outputTokens ?? Infinity,feeTokens))-held;
    // With the default three analysts, reserve up to one quarter of the
    // available tokens per child. The lead may use all unreserved tokens.
    const cap=delegated && free>0 ? Math.max(1,Math.floor(free/4)) : free;
    if (cap < 1){
      exhaustedEvent(['outputTokens','costUsd'].filter(key=>remaining[key]!==undefined));
      throw Error('TASK_COST_BUDGET_EXHAUSTED');
    }
    const maxTokens = cap < (base ?? Infinity) ? cap : base;
    outputCaps.set(agent,{applied:maxTokens,base});
    const usageOwner=delegated ? store.forExec({agent}) : session;
    usageOwner.lastUsageRef=null;
    usageOwner.lastUsageStep={turn,step};
    const prefix=delegated ? 'model-'+createHash('sha256').update(agent.id).digest('hex').slice(0,24)+'-' : 'model-';
    const request = {owner:usageOwner,prefix,turn,step,startedAt,phase,dir,route:{provider:config.provider,model:config.model}};
    const reserve=Number.isFinite(cap) ? maxTokens : 0;
    if (reserve) reservations.set(dir,held+reserve);
    let timer,stopped=false;
    request.stop=()=>{
      if(stopped)return;
      stopped=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',request.stop);
      if(reserve){
        const rest=reservations.get(dir)-reserve;
        if(rest>0)reservations.set(dir,rest);
        else reservations.delete(dir);
      }
    };
    signal?.addEventListener('abort',request.stop,{once:true});
    if (remaining.wallSeconds !== undefined && remaining.wallSeconds*1000 <= 2147483647) {
      timer = setTimeout(() => {
        exhaustedEvent(['wallSeconds']);
        agent.cancel({kind:'hook',reason:'TASK_COST_BUDGET_EXHAUSTED: wallSeconds'},{keepInbox:true});
      },remaining.wallSeconds*1000);
      timer.unref?.();
    }
    active.set(agent.session,request);
    return maxTokens===config.maxTokens ? config : {...config,maxTokens};
  });
  ctx.on?.('session/event', (session,event) => {
    if (!['assistant/message','assistant/attempt'].includes(event.type)) return;
    const request = active.get(session);
    if (!request || event.data.turn!==request.turn || event.data.step!==request.step) return;
    request.stop?.();
    active.delete(session);
    request.owner.lastUsageRef=event.data.usage?request.prefix+event.seq:null;
    recordCost(request.dir,{turn:request.turn,step:request.step,kind:'model',phase:request.phase,startedAt:request.startedAt,endedAt:event.time,
      usage:event.data.usage ?? null,route:request.route},request.prefix+event.seq);
  });
}
