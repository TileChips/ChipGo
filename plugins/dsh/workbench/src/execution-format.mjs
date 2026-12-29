import {toolPolicies} from '../../../../engine/runner/tool-policies.mjs';
import {fmt, fmtNs, finite, STAGES} from './format.mjs';
import {lz} from './i18n.js';
import {timelineMetrics} from '../../shared/execution-metrics.mjs';
import {flowStage} from './flow-stages.mjs';


// Keep the old stop event readable in archived conversations.
export const EDA_TOOL_NAMES = [...Object.keys(toolPolicies).filter(name => toolPolicies[name].progress), 'eda_stop'];

const EXTRA_STAGES = {
  input:['设计输入','Design inputs'],
  failure:['失败阶段','Failure'], route_probe:['布线探针','Route probe'], independent_verify:['独立验收','Independent acceptance'],
};
const ACTIONS = {
  stage:['继续','Continue'], continue:['继续','Continue'], restart:['重启','Restart'],
  repair:['修复','Repair'], route_probe:['运行布线探针','Run route probe'], power:['分析功耗','Analyze power'],
  verify:['执行独立验收','Run independent acceptance'], inspect:['检查结果','Inspect results'],
  finish:['完成运行','Finish run'], terminate:['终止运行','Terminate run'],
};
const TOOL_TITLES = {
  eda_begin:['启动设计运行','Start design run'], eda_advance:['推进流水线','Advance design flow'],
  eda_stage:['执行阶段','Execute stage'], eda_review:['审阅结果','Review results'],
  eda_route_probe:['运行布线探针','Run route probe'], eda_restart:['重启尝试','Restart attempt'],
  eda_verify:['执行独立验收','Run independent acceptance'], eda_power:['分析功耗','Analyze power'],
  eda_autopilot:['运行流水线','Run design flow'], eda_recover:['恢复运行','Recover run'],
  eda_cancel:['取消运行','Cancel run'],
  eda_stop:['停止运行','Stop run'],
};

export function phaseLabel(key) {
  const stage=flowStage(key);
  if(stage)return stage.label;
  if (Object.hasOwn(EXTRA_STAGES, key)) return lz(...EXTRA_STAGES[key]);
  return STAGES.find(stage => stage.key === key)?.label ?? lz('运行操作','Run activity');
}

export function decisionLabel(decision) {
  if (!decision || !Object.hasOwn(ACTIONS, decision.action)) return '';
  const verb = lz(...ACTIONS[decision.action]);
  return decision.stage ? lz(`${verb}至${phaseLabel(decision.stage)}`, `${verb} to ${phaseLabel(decision.stage)}`) : verb;
}

export function executionStatusLabel(status) {
  return ({
    running:lz('运行中','Running'), preparing:lz('准备中','Preparing'), succeeded:lz('成功','Succeeded'),
    failed:lz('失败','Failed'), blocked:lz('已阻塞','Blocked'), unknown:lz('状态未知','Unknown'), reused:lz('已复用','Reused'),
    stopped:lz('已中断','Interrupted'),
  })[status] || lz('状态未知','Unknown');
}

export const executionBadgeState = status => ({running:'active',preparing:'todo',succeeded:'pass',
  failed:'fail',blocked:'todo',reused:'pass',stopped:'fail'})[status] ?? 'unknown';

export const attemptLabel = n => Number.isSafeInteger(n) && n > 0 ? lz(`第 ${n} 次尝试`, `Attempt ${n}`) : lz('运行操作','Run activity');

export function verifierVerdictLabel(verdict) {
  switch (verdict) {
    case 'PASS': return lz('独立验收通过','Independent acceptance passed');
    case 'PASS_WITH_LIMITATIONS': return lz('独立验收通过（有限制）','Independent acceptance passed with limitations');
    case 'FAIL': return lz('独立验收未通过','Independent acceptance failed');
    case 'INCOMPLETE': return lz('独立验收尚未完成','Independent acceptance incomplete');
    default: return '';
  }
}

export function executionEventTitle(event) {
  if (event.kind === 'decision') return decisionLabel(event.decision) ||
    (event.stage ? lz(`审阅${phaseLabel(event.stage)}`, `Review ${phaseLabel(event.stage)}`) : lz('审阅结果','Review results'));
  if (event.kind === 'stage') return phaseLabel(event.stage);
  if (event.kind === 'reuse') return lz('复用阶段检查点','Reuse stage checkpoint');
  // These analyses run within their lane. Its stage is not a destination.
  if (event.action === 'route_probe' || event.action === 'power') return lz(...ACTIONS[event.action]);
  if (event.action === 'begin') return lz('启动设计运行','Start design run');
  if (event.action === 'close') return lz('结束运行','Close run');
  return decisionLabel(event) || lz('推进流水线','Advance design flow');
}

export function executionMetrics({wns, drc, markers} = {}) {
  const metrics = [];
  if (finite(wns)) metrics.push(`WNS ${fmtNs(wns)}`);
  if (Number.isSafeInteger(drc) && drc >= 0) metrics.push(`DRC ${fmt(drc, 0)}`);
  if (metrics.length < 2 && Number.isSafeInteger(markers) && markers >= 0) metrics.push(lz(`探针标记 ${fmt(markers, 0)}`, `Probe markers ${fmt(markers, 0)}`));
  return metrics;
}

export function clockDuration(seconds) {
  if (!finite(seconds) || seconds < 0) return '';
  const whole = Math.floor(seconds);
  const pad = value => String(value).padStart(2, '0');
  const hours = Math.floor(whole / 3600);
  return `${hours ? hours + ':' : ''}${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}`;
}

function parseJson(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export function toolExecutionModel(toolName, phase, block, event) {
  const settled = phase === 'result';
  const argsRaw = settled ? block.call?.argsRaw : phase === 'start' ? block.argsRaw : null;
  const args = parseJson(argsRaw);
  const output = settled ? (block.content ?? []).map(item => item.type === 'text' ? item.text : JSON.stringify(item)) : [];
  const result = output.map(parseJson).find(Boolean);
  const measured = result?.result ?? result;
  const executed = result?.executed;
  const stage = event?.stage || (toolName === 'eda_review' ? result?.phase ?? args?.phase : null) ||
    executed?.arguments?.name || args?.name || measured?.stage ||
    ({eda_route_probe:'route', eda_verify:'verify', eda_power:'signoff'})[toolName] || null;
  const attempt = event?.attempt ?? measured?.attempt ?? result?.state?.attempt ?? result?.attempt ?? result?.probe?.checkpoint?.baseline_attempt ?? null;
  const decision = toolName === 'eda_review' ? event?.decision ?? (settled && !block.isError ? result?.decision : null) : null;
  const action = toolName === 'eda_review' && stage ? lz(`审阅${phaseLabel(stage)}`, `Review ${phaseLabel(stage)}`) :
    stage && ['eda_advance','eda_stage'].includes(toolName)
      ? lz(`推进至${phaseLabel(stage)}`, `Advance to ${phaseLabel(stage)}`) : lz(...(TOOL_TITLES[toolName] ?? [toolName,toolName]));
  const payloadStatus = result?.executionStatus;
  const stopped = block.error?.code === 'interrupted' || ['interrupted','cancelled'].includes(payloadStatus);
  const hasRecordedStatus = event?.status && (event.status !== 'unknown' || payloadStatus === 'running' || result?.running);
  const status = hasRecordedStatus ? event.status : phase === 'preparing' ? 'preparing' : !settled ? 'running' :
    stopped ? 'stopped' : block.isError || ['failed','error'].includes(payloadStatus) || measured?.passed === false ||
    measured?.execution_passed === false || measured?.error || (Number.isInteger(measured?.returncode) && measured.returncode !== 0) ? 'failed' :
    payloadStatus === 'blocked' || result?.blocked || result?.waiting ? 'blocked' :
    payloadStatus === 'running' || result?.running ? 'running' : payloadStatus === 'unknown' ? 'unknown' : 'succeeded';
  const reason = decision?.reason ?? event?.reason ?? (status === 'failed' ? measured?.error ?? block.error?.reason : null);
  const start = event?.startedAt ?? (settled ? block.callTime : block.time);
  const end = event?.endedAt ?? (settled && status !== 'running' ? block.time : null);
  return {action, stage, attempt, status, start, end, decision,
    verdict:verifierVerdictLabel(event?.verdict ?? (toolName === 'eda_verify' ? measured?.result_status : null)),
    reason:typeof reason === 'string' ? reason.trim().slice(0, 400) : '',
    metrics:executionMetrics(timelineMetrics(event?.metrics, measured, result)),
    argsRaw, output:output.join('\n'),
  };
}

/** Use the same record coordinates as the stock timeline when idle time is compacted. */
export function stageBands(events, spans, model, mode, now) {
  if (!model || !events?.length) return [];
  const stages = events.filter(event => event.kind === 'stage' && finite(event.startedAt) &&
    (finite(event.endedAt) || event.status === 'running'));
  const records = mode === 'actual' ? [] : spans.filter(span => finite(span.realStart)).sort((a,b) => a.realStart - b.realStart);
  return stages.flatMap(event => {
    const end = event.endedAt ?? now;
    let start = event.startedAt, finish = end;
    if (mode !== 'actual') {
      const matching = records.filter(span => span.realStart <= end && span.realEnd >= start || event.callId && span.callId === event.callId);
      if (!matching.length) return [];
      start = Math.min(...matching.map(span => span.start));
      finish = Math.max(...matching.map(span => span.end));
    }
    if (finish < model.start || start > model.end) return [];
    return [{...event, from:Math.max(start, model.start), to:Math.min(finish, model.end)}];
  });
}
