import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export const COST_FIELDS = ['wallSeconds','edaCoreHours','inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','costUsd'];
const tokenFields = COST_FIELDS.filter(key => key.endsWith('Tokens'));
const phases = ['preparation','implementation','diagnosis','recovery','delivery'];
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const zeros = () => Object.fromEntries(COST_FIELDS.map(key => [key,0]));

export const deliveryOnly = budget => budgetExhausted(budget.workRemaining,COST_FIELDS).length>0;

export function validateCostBudget(budget) {
  if (!object(budget) || Object.keys(budget).some(key => !['limits','reserve','usdPerMillionTokens'].includes(key)) ||
      !object(budget.limits) || !Object.keys(budget.limits).length)
    throw Error('execution.cost_budget requires a limits object');
  for (const [key, limit] of Object.entries(budget.limits))
    if (!COST_FIELDS.includes(key) || !finite(limit) || !limit || (tokenFields.includes(key) && !Number.isSafeInteger(limit)))
      throw Error('Invalid cost limit: '+key);
  if (budget.reserve !== undefined && !object(budget.reserve)) throw Error('Invalid cost reserve');
  for (const [key, reserve] of Object.entries(budget.reserve ?? {}))
    if (!Object.hasOwn(budget.limits,key) || !finite(reserve) || reserve >= budget.limits[key] ||
        (tokenFields.includes(key) && !Number.isSafeInteger(reserve)))
      throw Error('Invalid delivery reserve: '+key);
  const rates = budget.usdPerMillionTokens;
  if ((rates !== undefined || budget.limits.costUsd !== undefined) &&
      (!object(rates) || tokenFields.some(key => !finite(rates[key])) || Object.keys(rates).some(key => !tokenFields.includes(key))))
    throw Error('Provide all four USD rates per million tokens');
  return budget;
}

export function costDirectory(taskDir, task) {
  return path.join(taskDir, 'cost', 'v'+(task?.version ?? 1));
}

export function recordCost(dir, entry, id = randomUUID()) {
  fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir,id+'.json');
  if (fs.existsSync(file)) return;
  const temp = file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temp,JSON.stringify(entry),{flag:'wx'});
    fs.renameSync(temp,file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function intervalSeconds(intervals) {
  let end = 0, duration = 0;
  for (const [start, stop] of intervals.sort((a,b)=>a[0]-b[0])) {
    duration += Math.max(0, stop-Math.max(end,start));
    end = Math.max(end,stop);
  }
  return duration/1000;
}

export function costBudget(taskDir, task, now = Date.now()) {
  const dir = costDirectory(taskDir,task), policy = task?.definition?.execution?.cost_budget;
  const totals = zeros(), byPhase = Object.fromEntries(phases.map(phase=>[phase,zeros()]));
  const intervals = Object.fromEntries(phases.map(phase=>[phase,[]]));
  let start = Date.parse(task?.created), pendingCoreHours = 0, modelCalls = 0, unreportedModelCalls = 0;
  let totalTokens = 0, reportedTokenCalls = 0;
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
    if (!/^(?:model-(?:[a-f0-9]{24}-)?\d+|(?:action|eda)-[a-f0-9]{32}|[a-f0-9-]{36})\.json$/.test(name)) continue;
    const row = JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
    const bucket = byPhase[row.phase];
    if (!bucket) continue;
    if (finite(row.startedAt)) {
      start = Number.isFinite(start) ? Math.min(start,row.startedAt) : row.startedAt;
      intervals[row.phase].push([row.startedAt, row.endedAt ?? Math.min(now,row.startedAt+(row.reservedSeconds??0)*1000)]);
    }
    if (row.kind === 'eda' && row.endedAt == null) pendingCoreHours += row.edaCoreHours;
    else if (finite(row.edaCoreHours)) bucket.edaCoreHours += row.edaCoreHours;
    if (row.kind === 'model') {
      modelCalls++;
      if (!row.usage) unreportedModelCalls++;
      const counts = tokenFields.map(key=>row.usage?.[key]).filter(count=>finite(count) && count>=0);
      const reported = row.usage?.totalTokens;
      if (finite(reported) && reported>=0) {
        totalTokens += reported;
        reportedTokenCalls++;
      } else if (counts.length) {
        totalTokens += counts.reduce((sum,count)=>sum+count,0);
        reportedTokenCalls++;
      }
      for (const key of tokenFields) {
        const count = row.usage?.[key] ?? 0;
        if (!finite(count)) continue;
        bucket[key] += count;
        if (policy?.usdPerMillionTokens) bucket.costUsd += count*policy.usdPerMillionTokens[key]/1e6;
      }
    }
  }
  for (const phase of phases) {
    const bucket = byPhase[phase];
    bucket.wallSeconds = intervalSeconds(intervals[phase]);
    for (const key of COST_FIELDS) totals[key] += bucket[key];
    if (!policy?.usdPerMillionTokens) bucket.costUsd = null;
  }
  const startedAt = Number.isFinite(start) ? start : now;
  totals.wallSeconds = Math.max(0,(now-startedAt)/1000);
  if (!policy?.usdPerMillionTokens) totals.costUsd = null;
  const remaining = delivery => Object.fromEntries(Object.entries(policy?.limits ?? {}).map(([key,limit])=>
    [key,Math.max(0,limit-(delivery?0:policy.reserve?.[key] ?? 0)-(totals[key] ?? 0)-(key==='edaCoreHours'?pendingCoreHours:0))]));
  return {startedAt, limits:policy?.limits ?? {}, reserve:policy?.reserve ?? {}, totals, byPhase, pendingCoreHours,
    modelCalls, unreportedModelCalls, tokenUsage:reportedTokenCalls
      ? {total:totalTokens,partial:reportedTokenCalls<modelCalls} : null,
    remaining:remaining(true), workRemaining:remaining(false),
    wallBasis:'elapsed since first recorded task activity; phase spans can overlap',
    edaBasis:'allocated cores × command wall time; unsettled reservations conservatively reduce available capacity',
    costBasis:policy?.usdPerMillionTokens ? 'estimate from confirmed rates and reported usage' : 'unknown; no rates configured'};
}

export function costConfig(taskDir, task) {
  const budget = costBudget(taskDir,task);
  return {directory:costDirectory(taskDir,task), startedAt:budget.startedAt, limits:budget.limits, reserve:budget.reserve};
}

export const budgetExhausted = (remaining, fields) => fields.filter(key => remaining[key] === 0);
