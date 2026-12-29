// Pure presentation/derivation helpers for the ChipGO workbench.
//
// This module holds no React and no network/remote calls, so every rule here is
// unit-testable. All values come from real evidence rows; when a fact is missing the
// helper must return an explicit unknown (null / '—') instead of inventing a value.
//
// UI copy is wrapped in lz(zh, en) from ./i18n.js: the zh text is the default and the
// en text is used when the official UI language is English. Module-level tables expose
// their copy through getters because a live language switch re-renders components
// without re-importing this module; the getter re-evaluates the copy on the next read.
import {lz} from './i18n.js';
import {analysisComparison} from './analysis-basis.mjs';
import {isOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import {flowStage, flowStages} from './flow-stages.mjs';

export function executionMessage(value) {
  if(!value)return '';
  const text=String(value);
  if(/verification_stalled/.test(text))return lz('验证进展停滞，查看最后有效进展','Verification stalled. Review the last measured progress.');
  if(/routing_stagnation/.test(text))return lz('布线违例长期停滞，等待调整物理方案','Routing violations plateaued; physical repair required');
  if(/用户停止|用户取消|user cancelled/i.test(text))return lz('用户已停止运行','Run stopped by user');
  if(/阶段执行超时|EDA action timed out|EDA 动作超时/.test(text))return lz('执行超时；已停止所属进程，请检查结果后恢复','Execution timed out; owned processes stopped. Review results before recovery.');
  const exited=text.match(/EDA 执行器退出[：:]\s*(\d+)/);
  if(exited)return lz('EDA 执行器退出：'+exited[1],'EDA executor exited: '+exited[1]);
  return lz(text,text.replace(' 阶段执行失败；请检查实际报告。',' stage failed. Check the execution report.').replace('阶段执行超时','Stage timed out'));
}
export const finite = value => typeof value === 'number' && Number.isFinite(value);

const VERIFICATION_STEPS = {
  stream: {phase:'verify',label:['GDS 文件检查','GDS stream check']},
  drc: {phase:'verify',label:['独立版图 DRC','Independent layout DRC']},
  lvs_reference: {phase:'verify',label:['LVS 参考网表','LVS reference netlist']},
  lvs_compare: {phase:'verify',label:['LVS 提取与比对','LVS extraction and comparison']},
  lvs_report: {phase:'verify',label:['LVS 报告核验','LVS report validation']},
  rtl_simulation: {phase: 'functional', label: ['RTL 仿真', 'RTL simulation']},
  synthesis: {phase: 'synthesis', label: ['逻辑综合', 'Synthesis']},
  sdc_admission: {phase: 'synthesis', label: ['SDC 准入', 'SDC admission']},
  formal_equivalence: {phase: 'verify', label: ['形式等价', 'Formal equivalence']},
  gate_smoke: {phase: 'verify', label: ['短门级仿真', 'Gate smoke simulation']},
  gate_regression_probe: {phase: 'verify', label: ['门级回归探测', 'Gate regression probe']},
  gate_regression: {phase: 'verify', label: ['门级回归', 'Gate regression']},
  netlist_verification: {phase: 'verify', label: ['网表验证', 'Netlist verification']},
};

function attemptPreparationLabel(run) {
  return run.preparingAttempt === 'checkpoint' ? lz('正在恢复检查点', 'Restoring checkpoint')
    : lz('正在准备重试', 'Preparing retry');
}

/** The active step and its timing evidence, separate from counters and errors. */
export function pipelineProgress(run) {
  if(run?.resultStatus==='TEST_ONLY')return null;
  const state = normalizeRunState(run);
  if (run?.reviewing) return {id:'model-review',label:lz('ChipGO 正在审阅','ChipGO is reviewing'),startedAt:run.reviewStartedAt ?? null};
  if(run?.modelSupervised && ['idle','ready'].includes(state) && !run.verdictPassed)
    return {id:'model-review',label:lz('等待模型审阅与决策','Awaiting model review and decision'),startedAt:null};
  if (!['running', 'starting'].includes(state) || run.live === false) return null;
  if (run.preparingAttempt) {
    return {id:run.preparingAttempt,label:attemptPreparationLabel(run),startedAt:run.preparationStartedAt};
  }
  if (run.verdictPassed === true) return null;

  const physical = run.verificationPolicy === 'physical-signoff';
  const key = physical ? physicalStageKey(run) : STAGES[stageIndexOf(run)]?.key;
  const phase = physical ? PHYSICAL_STAGES.find(stage => stage.key === (key === 'signoff' ? 'verify' : key))
    : run.currentStage === 'verify' ? STAGES.find(stage => stage.key === 'verify') : STAGES[stageIndexOf(run)];
  const stageStartedAt = finite(run.stageStartedAt) ? run.stageStartedAt : null;
  const report = run.verificationProgress;
  const step = VERIFICATION_STEPS[report?.stage];
  if (phase && step?.phase === phase.key && (!report.status || report.status === 'running')) {
    // The verification lease expires at stage start + last progress + its window.
    const leaseStart = [report.expires_at_ms, report.last_progress_seconds, report.observation_window_seconds].every(finite)
      ? report.expires_at_ms - 1000 * (report.last_progress_seconds + report.observation_window_seconds)
      : null;
    const elapsed = finite(report.elapsed_seconds) && report.elapsed_seconds >= 0 ? report.elapsed_seconds : undefined;
    const startedAt = finite(report.started_at_ms) ? report.started_at_ms : leaseStart ?? (elapsed !== undefined && finite(report.sampled_at_ms)
      ? report.sampled_at_ms - elapsed * 1000 : null);
    if (startedAt !== null || elapsed !== undefined) {
      return {id: report.lease_id || report.stage, label: lz(...step.label), elapsed, startedAt};
    }
  }
  const routing = run.routingProgress;
  const orfsRouteSteps={
    pin_access:['针脚访问','Pin access'],
    global_route:['初始全局布线','Initial global routing'],congestion:['拥塞修复','Congestion repair'],
    ndr_fallback:['时钟布线规则回退','Clock routing rule fallback'],
    incremental_timing:['增量时序修复','Incremental timing repair'],
    detailed_route:['详细布线','Detailed routing'],fill:['填充单元','Filler placement'],
  };
  if(phase?.key==='route' && Object.hasOwn(orfsRouteSteps,routing?.current_step)){
    return {id:routing.current_step,label:lz(...orfsRouteSteps[routing.current_step]),
      startedAt:finite(routing.step_started_at_ms) ? routing.step_started_at_ms : stageStartedAt};
  }
  if (phase?.key === 'route' && routing?.current_step === 'OpenROAD.DetailedRouting') {
    const elapsed = routing.last_completed_iteration?.elapsed_seconds;
    if (finite(routing.started_at_ms)) {
      return {id: 'detailed-routing', label: lz('详细布线', 'Detailed routing'), startedAt: routing.started_at_ms};
    }
    if (finite(elapsed) && elapsed >= 0) return {
      id: 'detailed-routing', label: lz('详细布线', 'Detailed routing'), elapsed,
    };
    return {
      id: 'detailed-routing', label: lz('详细布线', 'Detailed routing'), ...(stageStartedAt === null ? {} : {startedAt:stageStartedAt}),
    };
  }
  const label = key === 'signoff' && run.currentStage === 'signoff'
    ? lz('整理交付产物', 'Collecting deliverables')
    : key === 'signoff' && ['verify','independent_verify'].includes(run.currentStage)
      ? lz('独立验收', 'Independent acceptance') : phase?.label || lz('准备', 'Preparing');
  return {
    id: key || phase?.key || 'preparing',
    label,
    startedAt: stageStartedAt,
  };
}

/** Design pipeline stages, in flow order. Keys match the engine's stage names. */
export const STAGES = [
  {
    key: 'functional',
    get label() { return lz('功能验证', 'Functional verification'); },
    short: 'FUNC',
    get description() { return lz('运行回归测试并检查断言', 'Run regression and check assertions'); },
    get evidence() { return lz('功能报告、测试台', 'Functional report and testbench'); },
  },
  {
    key: 'synthesis',
    get label() { return lz('逻辑综合', 'Synthesis'); },
    short: flowStage('synthesis').short,
    get description() { return lz('将 RTL 映射为门级网表', 'Map RTL to a gate-level netlist'); },
    get evidence() { return lz('综合日志、面积报告', 'Synthesis log and area report'); },
  },
  {
    key: 'route',
    get label() { return lz('布局布线', 'Place & route'); },
    short: flowStage('route').short,
    get description() { return lz('完成规划、布局与布线', 'Plan, place and route the design'); },
    get evidence() { return lz('布线与 DRC 报告', 'Routing and DRC reports'); },
  },
  {
    key: 'signoff',
    get label() { return lz('最终版图与报告', 'Final layout and reports'); },
    short: flowStage('signoff').short,
    get description() { return lz('整理最终版图与交付报告', 'Package the final layout and reports'); },
    get evidence() { return lz('签核报告和 GDS', 'Signoff report and GDS'); },
  },
  {
    key: 'verify',
    get label() { return lz('独立验收', 'Independent acceptance'); },
    short: 'VERIFY',
    get description() { return lz('核对版图规则与交付产物', 'Check layout rules and deliverables'); },
    get evidence() { return lz('验收 verdict.json', 'Acceptance verdict.json'); },
  },
];

function physicalStage(key, label, description, evidence) {
  return {
    key, short:flowStage(key)?.short ?? 'VERIFY',
    get label() { return lz(...label); },
    get description() { return lz(...description); },
    get evidence() { return lz(...evidence); },
  };
}

import flowDefinition from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};
const PHYSICAL_STAGES = [
  physicalStage('synthesis', ['逻辑综合', 'Logic synthesis'],
    ['将 RTL 映射为门级网表', 'Map RTL to a gate-level netlist'],
    ['映射网表与综合报告', 'Mapped netlist and synthesis report']),
  physicalStage('floorplan', ['平面规划与电源网络', 'Floorplanning and power distribution'],
    ['确定芯片边界与电源网络', 'Define die bounds and power grid'],
    ['平面规划 ODB', 'Floorplan ODB']),
  physicalStage('placement', ['布局与合法化', 'Placement and legalization'],
    ['放置标准单元并完成合法化', 'Place and legalize standard cells'],
    ['布局 ODB 与详细布局报告', 'Placement ODB and detailed placement report']),
  physicalStage('cts', ['时钟树综合', 'Clock tree synthesis'],
    ['构建时钟树并优化偏斜', 'Build and balance the clock tree'],
    ['CTS ODB 与时钟树报告', 'CTS ODB and clock tree report']),
  physicalStage('route', ['全局与详细布线', 'Global and detailed routing'],
    ['生成布线引导与详细走线', 'Create guides and route the nets'],
    ['布线 ODB 与布线 DRC 报告', 'Routing ODB and routing DRC report']),
  physicalStage('extracted_sta', ['寄生提取与GDS生成', 'Parasitic extraction and GDS generation'],
    ['提取寄生参数并分析时序', 'Extract parasitics and check timing'],
    ['SPEF、时序报告与 GDS', 'SPEF, timing report and GDS']),
  physicalStage('verify', ['交付整理与独立验收', 'Deliverables and independent acceptance'],
    ['核验版图并整理交付产物', 'Verify layout and package outputs'],
    ['交付清单与独立验收 verdict.json', 'Artifact manifest and independent verdict.json']),
];

function physicalStageKey(run) {
  if(run.flowSchema===flowDefinition.schema)return ['verify','independent_verify'].includes(run.currentStage)?'signoff':run.currentStage;
  if (run.currentStage === 'signoff') return 'verify';
  if (run.currentStage !== 'route') return run.currentStage;
  const step = run.routingProgress?.current_step;
  const pastCts = ['global_route','pin_access','congestion','ndr_fallback','incremental_timing','detailed_route','fill','OpenROAD.DetailedRouting'].includes(step);
  return pastCts || run.completedStages?.some(key => key === 'cts' || key === 'route') ? 'route' : 'cts';
}

const STAGE_ALIASES = [
  ['functional', 'functional'],
  ['synthesis', 'synthesis'],
  ['route', 'route'],
  ['route', 'place'],
  ['route', 'cts'],
  ['route', 'clock'],
  ['signoff', 'signoff'],
  ['signoff', 'physical'],
  ['verify', 'verify'],
  ['verify', 'accept'],
];

const RUN_STATE_LABELS = {
  get running() { return lz('运行中', 'Running'); },
  get starting() { return lz('准备中', 'Preparing'); },
  get completed() { return lz('流程结束，待验收', 'Flow finished, awaiting acceptance'); },
  get closed() { return lz('已结束', 'Closed'); },
  get passed() { return lz('待核验', 'Pending verification'); },
  get failed() { return lz('未通过', 'Failed'); },
  get cancelled() { return lz('已停止', 'Cancelled'); },
  get interrupted() { return lz('已中断', 'Interrupted'); },
  get paused() { return lz('已暂停', 'Paused'); },
  get blocked() {return lz('运行受阻','Blocked');},
  get waiting() {return lz('等待条件','Waiting for a condition');},
  get 'waiting-for-user'() {return lz('等待确认','Waiting for confirmation');},
  get 'waiting_for_user'() {return lz('等待确认','Waiting for confirmation');},
  get cancelling() { return lz('停止中', 'Stopping'); },
  get idle() { return lz('空闲', 'Idle'); },
  get 'timed-out'() { return lz('执行超时，待恢复', 'Execution timed out, awaiting recovery'); },
  get conditional() { return lz('流程结束，有未闭合项', 'Flow finished with open items'); },
  get 'external-unverified'() { return lz('外部流程待核验', 'External flow awaiting verification'); },
  get 'external-reported-pass'() { return lz('外部验收报告通过', 'External acceptance report passed'); },
  get 'historical-incomplete'() { return lz('历史记录不完整', 'Incomplete historical record'); },
};

/** Normalize a projected run state (a stale `running` marker means lost heartbeat). */
export function normalizeRunState(run) {
  if (!run || typeof run !== 'object') return 'unknown';
  if (run.state === 'running' && run.stale === true) return 'interrupted';
  return typeof run.state === 'string' && run.state !== '' ? run.state : 'unknown';
}

export function statusBadgeLabel(state) {
  return ({pass:lz('通过','Pass'), fail:lz('未通过','Fail'), active:lz('运行中','Running'),
    todo:lz('待执行','Pending'), skipped:lz('已跳过','Skipped'), unknown:lz('未评估','Not evaluated')})[state] ?? lz('未评估','Not evaluated');
}

export function remoteStatusUnconfirmed(run) {
  return ['disconnected','unknown','cancel_pending'].includes(run?.remoteExecution?.state);
}

export function runBadgeState(run) {
  const state = normalizeRunState(run);
  if (['TEST_ONLY','INCOMPLETE','INVALID_BENCHMARK'].includes(run?.resultStatus) || remoteStatusUnconfirmed(run)) return 'unknown';
  if (run?.verdictPassed === true) return 'pass';
  if (['running','starting','cancelling'].includes(state)) return 'active';
  if (['queued','idle','paused','blocked','waiting','waiting-for-user','waiting_for_user'].includes(state)) return 'todo';
  if (run?.verdictPassed === false || ['failed','timed-out','interrupted','cancelled'].includes(state)) return 'fail';
  return 'unknown';
}

/** Human label for a run state. A completed flow is not acceptance. */
export function runLabel(run) {
  if (!run) return lz('尚无运行', 'No run yet');
  if (run.remoteExecution?.state==='disconnected') return lz('SSH 已断线，远端状态待确认','SSH disconnected, remote state unconfirmed');
  if (run.remoteExecution?.state==='cancel_pending') return lz('等待远端确认停止','Awaiting remote stop confirmation');
  if (run.remoteExecution?.state==='unknown') return lz('远端作业缺少终态回执','Remote job outcome unknown');
  if (run.resultStatus === 'TEST_ONLY') return lz('仅接口测试','Adapter test only');
  if (run.resultStatus === 'INVALID_BENCHMARK') return lz('基准无效', 'Invalid benchmark');
  if (run.verdictPassed === true && run.resultStatus === 'PASS_WITH_LIMITATIONS') return lz('通过（有限制）', 'Passed with limitations');
  if (run.resultStatus === 'INCOMPLETE') return lz('不完整', 'Incomplete');
  if (run.verdictPassed === true) return run.verificationPolicy==='physical-signoff' ? lz('物理验收通过','Physical acceptance passed') : lz('验收通过', 'Acceptance passed');
  if(run.verdictPassed===false&&['completed','closed','passed'].includes(normalizeRunState(run)))return lz('未通过','Failed');
  return RUN_STATE_LABELS[normalizeRunState(run)] || lz('待核验', 'Pending verification');
}

/** Tone used by pills/banners for a run state. */
export function runTone(run) {
  if (!run) return 'idle';
  if (run.resultStatus === 'TEST_ONLY') return 'idle';
  if (run.resultStatus === 'INVALID_BENCHMARK') return 'bad';
  if (run.resultStatus === 'INCOMPLETE') return 'warn';
  if (run.verdictPassed === true) return run.resultStatus === 'PASS_WITH_LIMITATIONS' ? 'warn' : 'ok';
  const state = normalizeRunState(run);
  if (state === 'failed' || state === 'interrupted' || state === 'cancelled' || state === 'timed-out') return 'bad';
  if (state === 'running' || state === 'starting' || state === 'paused' || state === 'cancelling') return 'busy';
  if (state === 'completed' || state === 'closed' || state === 'passed') return 'warn';
  return 'idle';
}

/** State-specific primary action, shared by the flow UI and its named API. */
export function flowPresentation(run) {
  const state=normalizeRunState(run), title=runLabel(run);
  const result=(action,label,detail)=>({state,title,action,label,detail,tone:runTone(run)});
  if (!run) return result('none',lz('等待运行','Waiting for a run'),lz('先建立并确认设计任务。','Create and confirm a design task first.'));
  if (remoteStatusUnconfirmed(run)) {
    const pending=run.remoteExecution.state==='cancel_pending';
    return {...result(pending?'none':'stop',pending?lz('等待确认','Waiting for confirmation'):lz('请求停止','Request stop'),
      [run.remoteExecution.target,run.remoteExecution.adapter].filter(Boolean).join(lz('，', ', '))),tone:'warn'};
  }
  if (run.resultStatus==='TEST_ONLY') return result('delivery',lz('查看测试回执','View test receipts'),lz('已完成适配器接口测试。','Adapter interface test completed.'));
  if (run.preparingAttempt) return {
    ...result('stop',lz('准备停止此运行','Prepare stop for this run'),
      run.preparingAttempt === 'checkpoint'
        ? lz('正在核验并复制检查点。完成后由 ChipGO 决定下一步。','Verifying and copying the checkpoint. ChipGO will decide what to do next.')
        : lz('正在为重试准备输入和产物。','Preparing inputs and artifacts for the retry.')),
    title:attemptPreparationLabel(run),
    tone:'busy',
  };
  if (run.reviewing) return {...result('none',lz('审阅中','Reviewing'),
    lz('ChipGO 正在审阅最近的运行记录。','ChipGO is reviewing the latest run results.')),
    title:lz('ChipGO 正在审阅','ChipGO is reviewing'),tone:'busy'};
  if (['INVALID_BENCHMARK','INCOMPLETE'].includes(run.resultStatus)) return result('issues',lz('查看待处理项','Review open issues'),lz('核对缺失的检查结果和验收范围，再决定是否重新运行。','Review missing check results and acceptance scope before rerunning.'));
  if (run.verdictPassed===true) return result('delivery',lz('查看产物与验收','View artifacts and acceptance'),run.resultStatus==='PASS_WITH_LIMITATIONS' ? lz('先核对适用条件，再交付或建立优化任务。','Review the conditions before delivery or optimization.') : lz('本次运行已完成独立验收，可交付产物或比较优化方案。','Independent acceptance is complete. Deliver artifacts or compare optimization options.'));
  if (state==='cancelling') return result('none',lz('等待停止完成','Waiting for stop'),lz('正在等待工具停止。运行记录会保留。','Waiting for the tools to stop. Run records will be kept.'));
  if (['running','starting'].includes(state)) {
    const stage=stageStates(run).find(item=>item.state==='active')?.label || run.currentStage || lz('准备','Preparing');
    return result('stop',lz('准备停止此运行','Prepare stop for this run'),lz(`当前阶段：${stage}。完成后将继续检查并独立验收。`,`Current stage: ${stage}. Checks and independent acceptance follow.`));
  }
  if (run.batchWait) return {...result('review',lz('准备继续','Prepare continuation'),lz('本批自动动作已用完，可从当前阶段继续同一运行。','The action batch is complete. Continue the same run from its current stage.')),tone:'warn'};
  if (['paused','blocked','waiting','waiting-for-user','waiting_for_user'].includes(state)) return {...result('conversation',lz('查看等待项','Review pending request'),executionMessage(run.lastError) || run.lifecycleNote || lz('本次运行未记录具体等待原因。打开设计对话，核对待答问题与外部依赖。','The run log does not record a specific blocking reason. Open the design chat to review pending requests and external dependencies.')),tone:'warn'};
  if (state==='idle')return result('review',lz('审查并准备继续','Review and prepare continuation'),lz('运行尚未继续。核对当前结果与原验收条件后准备草稿。','The run is awaiting continuation. Review results and original acceptance conditions before preparing a draft.'));
  if (['failed','timed-out','interrupted','cancelled'].includes(state)) return result('review',lz('审查并准备恢复','Review and prepare recovery'),executionMessage(run.lastError) || run.lifecycleNote || lz('请先查看失败日志，再拟定恢复方案。发送前核对原验收条件。','Review failure logs and prepare a recovery draft. Check the original acceptance conditions before sending.'));
  return result('delivery',lz('查看验收报告','Review acceptance report'),lz('流程尚未获得独立验收通过结论，请核对验收报告。','Independent acceptance has not passed. Review the acceptance report.'));
}

/** Compact number formatting; unknown stays an em dash. */
export function fmt(value, digits = 2) {
  if (!finite(value)) return '—';
  return value.toLocaleString('en-US', {maximumFractionDigits: digits});
}

const asViolationCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export const physicalViolationCount = run => asViolationCount(run?.metrics?.violations);

export function violationCountLabel(count, {physical = false} = {}) {
  const value = fmt(count, 0);
  const unit = count === 1 ? 'violation' : 'violations';
  return physical ? lz(`${value} 条物理违例`, `${value} physical ${unit}`) : lz(`${value} 条违例`, `${value} ${unit}`);
}

export function issueGroupLabel(count, {short = false} = {}) {
  const value = fmt(count, 0);
  const unit = count === 1 ? 'group' : 'groups';
  return short ? lz(`${value} 组`, `${value} ${unit}`) : lz(`${value} 个问题分组`, `${value} issue ${unit}`);
}

const metricUnits = {
  ns: ['ns', 3], W: ['mW', 2, 1000], Hz: ['MHz', 3, 1e-6],
  um: ['μm', 1], um2: ['μm²', 0], percent: ['%', 1], s: ['s', 1], count: ['', 0],
};
export const metricUnit = unit => metricUnits[unit]?.[0] ?? '';
export const fmtFixed = (value, digits) => finite(value)
  ? value.toLocaleString('en-US', {minimumFractionDigits:digits, maximumFractionDigits:digits}) : '—';
export const metricDisplayValue = (value,unit) => finite(value) ? value*(metricUnits[unit]?.[2] ?? 1) : null;
export function fmtByUnit(value, unit, {signed = false, withUnit = true, display = false, digits} = {}) {
  if (!finite(value)) return '—';
  const [label, precision] = metricUnits[unit] || metricUnits.count;
  digits ??= precision;
  const scaled = display ? value : metricDisplayValue(value,unit);
  const rounded = Math.abs(scaled) < .5 * 10 ** -digits ? 0 : scaled;
  return `${signed && rounded > 0 ? '+' : ''}${fmtFixed(rounded,digits)}${withUnit && label ? `${label==='%'?'':' '}${label}` : ''}`;
}
export const fmtMetric = fmtByUnit;
export const violatesMetric = (metric, value) => finite(value) && (
  /^(?:setup|hold)(?:_wns|_tns|Tns)?$/.test(metric) ? value < 0
    : /^(?:violations|routingDrc|routing_drc_errors|klayout_drc_violations)$/.test(metric) && value > 0
);
export const fmtArea = value => fmtMetric(value,'um2');
export const fmtNs = value => fmtMetric(value,'ns');
export const fmtPower = watts => fmtMetric(watts,'W');
export const fmtBytes = bytes => {
  if (!finite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${fmt(bytes / 1024, 1)} KB`;
  return `${fmt(bytes / 1048576, 1)} MB`;
};
export function fmtDuration(seconds) {
  if (!finite(seconds) || seconds < 0) return '—';
  if (seconds < 90) return lz(`${fmt(seconds, 0)} 秒`, `${fmt(seconds, 0)} s`);
  if (seconds < 3600) return lz(`${fmt(seconds / 60, 1)} 分钟`, `${fmt(seconds / 60, 1)} min`);
  return lz(`${fmt(seconds / 3600, 2)} 小时`, `${fmt(seconds / 3600, 2)} h`);
}
export function fmtPct(value, digits = 1) {
  if (!finite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${fmt(value, digits)}%`;
}
/** Relative time for evidence/activity lists. `now` is injectable for tests. */
export function fmtRelativeTime(iso, now = Date.now()) {
  const at = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return typeof iso === 'string' && iso !== '' ? iso : '—';
  const delta = Math.max(0, now - at) / 1000;
  if (delta < 45) return lz('刚刚', 'just now');
  if (delta < 3600) return lz(`${Math.max(1, Math.round(delta / 60))} 分钟前`, `${Math.max(1, Math.round(delta / 60))} min ago`);
  if (delta < 86400) return lz(`${Math.round(delta / 3600)} 小时前`, `${Math.round(delta / 3600)} h ago`);
  if (delta < 86400 * 30) return lz(`${Math.round(delta / 86400)} 天前`, `${Math.round(delta / 86400)} d ago`);
  return fmtDate(at);
}

/** Absolute local date-time for evidence tables. */
const dateFormats = new Map();
export function fmtDate(input, locale = lz('zh-CN', 'en-US')) {
  const date = new Date(typeof input === 'string' || finite(input) ? input : NaN);
  if (!finite(date.getTime())) return '—';
  if (!dateFormats.has(locale)) dateFormats.set(locale,new Intl.DateTimeFormat(locale, {
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
    hourCycle:'h23', calendar:'gregory', numberingSystem:'latn',
  }));
  const parts = Object.fromEntries(dateFormats.get(locale).formatToParts(date).map(({type,value}) => [type,value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function runDisplayName(run, fallback = lz('设计运行','Design run')) {
  const title = typeof run?.title === 'string' ? run.title.trim() : '';
  return title && title !== run.id && title !== run.tag ? title : run?.benchmark || fallback;
}

/** Map the engine's current-stage string onto a pipeline index (or -1). */
export function stageIndexOf(run) {
  const raw = String(run?.currentStage || run?.stage || '').toLowerCase();
  if (raw === '') return -1;
  for (const [stage, needle] of STAGE_ALIASES) {
    if (raw.includes(needle)) return STAGES.findIndex(item => item.key === stage);
  }
  return -1;
}

function independentAcceptance(run) {
  if (!run || run.source === 'external-project' || run.resultStatus === 'TEST_ONLY') return null;
  const state = normalizeRunState(run);
  const phase = stageIndexOf(run);
  const reached = run.activity === 'verify' || phase === STAGES.length - 1
    || (Array.isArray(run.completedStages) && run.completedStages.includes('verify'))
    || (run.verificationPolicy === 'physical-signoff' && run.flowSchema !== flowDefinition.schema && physicalStageKey(run) === 'verify');
  const status = (stage, gate, zh, en) => ({stage, gate, label: lz(zh, en)});
  if (run.resultStatus === 'INVALID_BENCHMARK') return status('blocked', 'unknown', '验收范围无效', 'Invalid acceptance scope');
  if (run.resultStatus === 'INCOMPLETE') return status('blocked', 'unknown', '验收未完成', 'Acceptance incomplete');
  if (run.verdictPassed === true) return run.resultStatus === 'PASS_WITH_LIMITATIONS'
    ? status('done', 'pass', '通过（有限制）', 'Passed with limitations')
    : status('done', 'pass', '通过', 'Passed');
  const ended = ['completed', 'closed', 'passed', 'failed', 'interrupted', 'timed-out', 'cancelled'].includes(state);
  if ((run.resultStatus === 'FAIL' && run.verdictRecorded !== false)
      || (run.verdictPassed === false && (run.verdictRecorded ?? (reached && ended)))) {
    return status('failed', 'fail', '未通过', 'Failed');
  }
  if (reached && !run.preparingAttempt && !run.reviewing) {
    if (['running', 'starting', 'cancelling'].includes(state)) return status('active', 'unknown', '进行中', 'Running');
    if (['failed', 'interrupted', 'timed-out', 'cancelled'].includes(state)) return status('failed', 'unknown', '验收未完成', 'Acceptance incomplete');
    if (['paused', 'blocked', 'waiting', 'waiting-for-user', 'waiting_for_user'].includes(state)) {
      return status('blocked', 'unknown', '等待条件', 'Waiting');
    }
    return status('blocked', 'unknown', '结论未记录', 'Verdict not recorded');
  }
  if (phase < 0 && !run.currentStage && ['paused','blocked','waiting','waiting-for-user','waiting_for_user'].includes(state)) {
    return status('unknown', 'unknown', '验收状态未记录', 'Acceptance state not recorded');
  }
  return status('todo', 'unknown', '待执行', 'Pending');
}

/**
 * Derive each stage's presentation state from the selected run.
 * @returns {Array<{key:string,label:string,short:string,description:string,evidence:string,statusLabel?:string,state:'done'|'active'|'blocked'|'failed'|'todo'|'unknown'}>}
 */
export function stageStates(run) {
  if (!run) return STAGES.map(stage => ({...stage, state: 'todo'}));
  if (run.source === 'external-project') {
    const criteria = run.externalVerdict?.criteria || [];
    const names = {functional:['functional-rtl'], synthesis:['synthesis'], route:['implementation'], signoff:['routing-and-antenna','drc-local','lvs-klayout','gds']};
    return STAGES.map(stage => {
      const rows = (names[stage.key] || []).map(name => criteria.find(x => x.criterion === name));
      const state = stage.key === 'verify'
        ? run.state === 'external-reported-pass' ? 'done' : run.state === 'failed' ? 'failed' : 'unknown'
        : rows.some(x => ['fail','failed'].includes(x?.status)) ? 'failed'
          : rows.length && rows.every(x => x?.status === 'pass' && !x.missingEvidence?.length) ? 'done' : 'unknown';
      return {...stage, state, description: lz('外部报告中的阶段结果；适用范围见验收条目', 'Stage results from the external report; scope is defined by the acceptance entries'), evidence: run.externalVerdict?.path || lz('外部验收报告待生成', 'External acceptance report not generated yet')};
    });
  }
  const state = normalizeRunState(run);
  const verdictPassed = run.verdictPassed === true;
  const physical=run.verificationPolicy==='physical-signoff';
  const stages=physical && run.flowSchema===flowDefinition.schema
    ?flowStages.map(({key,short})=>({...PHYSICAL_STAGES.find(s=>s.key===(key==='signoff'?'verify':key)),key,short}))
    :physical?PHYSICAL_STAGES:STAGES;
  const current=physical?stages.findIndex(stage=>stage.key===physicalStageKey(run)):stageIndexOf(run);
  const completedStages = Array.isArray(run.completedStages) ? run.completedStages : [];
  const acceptance = independentAcceptance(run);
  return stages.map((stage, index) => {
    let value = 'unknown';
    if (verdictPassed || completedStages.includes(stage.key)) value = 'done';
    else if (run.preparingAttempt || run.reviewing) value = 'todo';
    else if (state === 'failed' || state === 'interrupted' || state === 'timed-out') {
      value = current < 0 ? (index === 0 ? 'failed' : 'todo') : index < current ? 'done' : index === current ? 'failed' : 'todo';
    } else if (['paused','blocked','waiting','waiting-for-user','waiting_for_user'].includes(state)) {
      value = current < 0 ? 'unknown' : index < current ? 'done' : index === current ? 'blocked' : 'todo';
    } else if (state === 'running' || state === 'starting' || state === 'cancelling') {
      value = current < 0 ? (index === 0 ? 'active' : 'todo') : index < current ? 'done' : index === current ? 'active' : 'todo';
    } else if (state === 'completed' || state === 'closed' || state === 'passed') {
      value = current < 0 ? (index === 0 ? 'active' : 'todo') : index < current ? 'done' : index === current ? 'active' : 'todo';
    } else if (state === 'cancelled') {
      value = index === Math.max(0, current) ? 'failed' : 'todo';
    } else {
      value = 'todo';
    }
    const reuseCount = run.checkpointReuse?.completed ?? 0;
    const reused = physical && (stage.key === 'cts' && ['cts','global_route','detail_route','fillcell'].includes(run.checkpointReuse?.stage)
      || index < (run.flowSchema!==2 && reuseCount >= 4 ? reuseCount + 1 : reuseCount) && !['verify','signoff'].includes(stage.key));
    const tools=run.stageTools?.[stage.key==='verify'?'signoff':stage.key];
    const label=run.flowSchema===2 && stage.key==='extracted_sta'?lz('寄生提取与时序分析','Parasitic extraction and timing analysis')
      :run.flowSchema===2 && stage.key==='signoff'?lz('签核与交付','Signoff and delivery'):stage.label;
    const applies = acceptance && (stage.key === 'verify' || physical && stage.key === 'signoff' && acceptance.stage !== 'todo');
    return {...stage,label,evidence:tools?lz('阶段回执与报告','Stage receipts and reports'):stage.evidence,
      state:applies?acceptance.stage:value, statusLabel:applies?acceptance.label:undefined, reused};
  });
}

/** Progress measures recorded work, including failed and waived checks. */
export function overviewProgress(run) {
  const stages = stageStates(run);
  const gates = overviewAcceptanceChecks(run);
  const done = stages.filter(stage => stage.state === 'done').length;
  const active = stages.find(stage => stage.state === 'active');
  const checkpoint = run?.stageProgress?.[active?.key];
  const partial = Number.isInteger(checkpoint?.completed) && Number.isInteger(checkpoint?.total) &&
    checkpoint.total > 0 && checkpoint.completed >= 0 && checkpoint.completed < checkpoint.total
    ? checkpoint.completed / checkpoint.total : 0;
  const recorded = gates.filter(gate => gate.state !== 'unknown').length;
  return {
    pipeline: {
      percent: Math.floor(100 * (done + partial) / stages.length),
      caption: lz(`已完成 ${done}/${stages.length} 个阶段`, `${done}/${stages.length} stages complete`),
      tone: stages.some(stage => stage.state === 'failed') ? 'bad' : done === stages.length ? 'ok' : 'active',
      active: Boolean(active),
    },
    acceptance: {
      percent: gates.length ? Math.floor(100 * recorded / gates.length) : 0,
      caption: lz(`已记录 ${recorded}/${gates.length} 项检查结果`, `${recorded}/${gates.length} check results recorded`),
      tone: gates.some(gate => gate.state === 'fail') ? 'bad' : recorded === gates.length ? 'ok' : 'active',
      active: independentAcceptance(run)?.stage === 'active',
    },
  };
}

/** Attempt rows for charts/tables: host `attemptRows` first, then a single derived row. */
export function attemptList(run) {
  if (!run) return [];
  const rows = Array.isArray(run.attemptRows) ? run.attemptRows : [];
  const normalized = rows
    .filter(row => row && Number.isInteger(row.n))
    .map(row => {
      const metrics = row.metrics && typeof row.metrics === 'object' ? row.metrics : {};
      const details = row.physicalDetails && typeof row.physicalDetails === 'object' ? row.physicalDetails : {};
      const violations = finite(row.violations)
        ? row.violations
        : Object.values(details).every(value => value === null || value === undefined)
          ? null
          : Object.values(details).reduce((sum, value) => sum + (finite(value) ? value : 0), 0);
      return {
        n: row.n,
        lvsMode: row.lvsMode ?? null,
        optimization: row.optimization ?? null,
        targets: row.targets ?? null,
        analysis: row.analysis || null,
        state: typeof row.state === 'string' ? row.state : null,
        verdictPassed: row.verdictPassed === true ? true : row.verdictPassed === false ? false : null,
        resultStatus: typeof row.resultStatus === 'string' ? row.resultStatus : null,
        seconds: finite(row.seconds) ? row.seconds : null,
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
        area: finite(metrics.area) ? metrics.area : null,
        setup: finite(metrics.setup) ? metrics.setup : null,
        hold: finite(metrics.hold) ? metrics.hold : null,
        powerW: finite(row.power?.totalW) ? row.power.totalW : null,
        violations,
        details,
      };
    })
    .sort((left, right) => left.n - right.n);
  if (normalized.length > 0) return normalized;
  // Older projections (or a run in progress) may only carry the top-level metrics.
  if (Number.isInteger(run.attempts) && run.attempts > 0) {
    const metrics = run.metrics && typeof run.metrics === 'object' ? run.metrics : {};
    const details = run.physicalDetails && typeof run.physicalDetails === 'object' ? run.physicalDetails : {};
    return [{
      n: run.attempts,
      lvsMode: run.lvsMode ?? null,
      state: normalizeRunState(run) === 'failed' ? 'failed' : run.verdictPassed === true ? 'passed' : null,
      verdictPassed: run.verdictPassed === true ? true : run.verdictPassed === false ? false : null,
      seconds: finite(run.summary?.seconds) ? run.summary.seconds : null,
      updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : null,
      area: finite(metrics.area) ? metrics.area : null,
      setup: finite(metrics.setup) ? metrics.setup : null,
      hold: finite(metrics.hold) ? metrics.hold : null,
      powerW: finite(run.power?.totalW) ? run.power.totalW : null,
      violations: finite(metrics.violations) ? metrics.violations : null,
      details,
    }];
  }
  return [];
}

/** Baseline ⇒ candidate comparison derived from real attempt rows only. */
export function computeQor(run, selection = {}) {
  const attempts = attemptList(run);
  if (attempts.length === 0) return {attempts: [], baseline: null, candidate: null, delta: {areaPct: null, setupNs: null, holdNs: null, violations: null, powerPct: null}};
  const baseline = attempts.find(row => row.n === Number(selection.baseline)) || attempts[0];
  const candidate = attempts.find(row => row.n === Number(selection.candidate)) || attempts[attempts.length - 1];
  const compare = attempts.length >= 2 && baseline.n !== candidate.n;
  const pct = (next, base) => (compare && finite(next) && finite(base) && base !== 0 ? ((next - base) / Math.abs(base)) * 100 : null);
  const diff = (next, base) => (compare && finite(next) && finite(base) ? next - base : null);
  return {
    attempts,
    baseline,
    candidate,
    delta: {
      areaPct: pct(candidate.area, baseline.area),
      setupNs: diff(candidate.setup, baseline.setup),
      holdNs: diff(candidate.hold, baseline.hold),
      violations: diff(candidate.violations, baseline.violations),
      powerPct: pct(candidate.powerW, baseline.powerW),
    },
  };
}

export function comparisonBasis(baseline,candidate) {
  if (!baseline || !candidate || baseline.n===candidate.n) return 'insufficient';
  return analysisComparison(baseline.analysis,candidate.analysis).basis;
}

// Only name a verification scope recorded by the verifier. Historical rows
// without a mode cannot be assumed to have checked the inside of every macro.
export function lvsModeLabel(mode) {
  if (mode === 'macro_blackbox') return lz('宏黑盒 LVS','Macro black-box LVS');
  if (mode === 'full') return lz('完整 LVS','Full LVS');
  return null;
}

export function lvsSkipLabel(mode) {
  if (mode === 'skipped_non_native') return lz('已跳过（无原生 LVS）','Skipped (no native LVS)');
  if (mode === 'skipped_drc_failed') return lz('已跳过（DRC 未通过）','Skipped (DRC failed)');
  return null;
}

// Per-check violation categories. `label` is a getter for the localized copy so the
// tables below stay correct after a live language switch (see the module header).
const VIOLATION_LABELS = [
  {id: 'routeDrc', get label() { return lz('布线 DRC', 'Routing DRC'); }},
  {id: 'magicDrc', label: 'Magic DRC'},
  {id: 'klayoutDrc', get label() { return lz('版图 DRC','Layout DRC'); }},
  {id: 'lvs', label: 'LVS'},
  {id: 'antenna', get label() { return lz('天线', 'Antenna'); }},
  {id: 'xor', get label() { return lz('版图 XOR', 'Layout XOR'); }},
];

/** Violation groups from real per-check counts. Zero counts are healthy, null is unknown. */
export function violationGroups(run) {
  if (!run) return [];
  const details = run.physicalDetails && typeof run.physicalDetails === 'object' ? run.physicalDetails : {};
  const groups = VIOLATION_LABELS.map(({id, label}) => ({
    id,
    label:id==='lvs' ? lvsModeLabel(run.lvsMode) ?? label : label,
    count: asViolationCount(details[id]),
    reportPath: findReportPath(run, id),
  }));
  if (run.summary?.functionalPass === false) {
    groups.unshift({id: 'functional', label: lz('功能回归', 'Functional regression'), count: null, reportPath: null, failed: true});
  }
  // Known counts above zero are real violations; unknown (null) categories are reported
  // once by issueList's "physical-missing" entry instead of six noisy placeholders.
  return groups.filter(group => group.failed === true || (finite(group.count) && group.count > 0));
}

/** Pick the projected report file that belongs to a violation category. */
function findReportPath(run, id) {
  const files = Array.isArray(run?.reportFiles) ? run.reportFiles : [];
  const needles = {
    routeDrc: /route.?drc|drc\.rpt/i,
    magicDrc: /magic|lvs|drc/i,
    klayoutDrc: /drc(?:-reviewed)?\.lyrdb|klayout.*drc/i,
    lvs: /lvs/i,
    antenna: /antenna/i,
    xor: /xor/i,
  }[id];
  if (!needles) return null;
  const hit = files.find(file => needles.test(`${file?.name || ''} ${file?.relPath || ''}`));
  return hit && typeof hit.relPath === 'string' ? hit.relPath : null;
}

/**
 * Build a bounded evidence list from the host projection when directory listing
 * is unavailable.  Workspace-files deliberately rejects directory listings
 * outside the active Session workspace, while the projection still contains
 * the exact report paths discovered by the EDA host.
 */
export function projectedReportEntries(run) {
  if (!run || typeof run !== 'object') return [];
  const entries = [];
  const seen = new Set();
  const runPrefix = typeof run.tag === 'string' && run.tag !== ''
    ? `desktop/eda/.runtime/runs/${run.tag}/`
    : '';
  const add = (name, kind = '', size = null) => {
    let value = String(name || '').replace(/^[/\\]+/, '');
    if (runPrefix && value.startsWith(runPrefix)) value = value.slice(runPrefix.length);
    if (!value || seen.has(value) || value.includes('..')) return;
    seen.add(value);
    entries.push({name: value, kind: String(kind || 'file'), size: Number.isFinite(size) ? size : null});
  };
  for (const file of Array.isArray(run.reportFiles) ? run.reportFiles : []) {
    add(file?.relPath || file?.name, file?.kind || 'file', file?.bytes);
  }
  add(run.gdsPath, 'file', null);
  add(run.layoutPath, 'file', null);
  return entries.slice(0, 12);
}

export const isJsonReport = fileName => /\.jsonl?$/i.test(fileName);

/** Unified issue list with category and evidence guidance for the violation center. */
export function issueList(run) {
  if (!run) return [];
  const issues = [];
  const add = (id, category, title, severity, detail, extra = {}) => issues.push({id, category, title, severity, detail, ...extra});
  const metrics = run.metrics && typeof run.metrics === 'object' ? run.metrics : {};
  const groups = violationGroups(run).filter(group => group.count !== null);
  const violations = physicalViolationCount(run);
  if (run.lastError) add('execution', lz('流程', 'Flow'), lz('执行受阻', 'Execution blocked'), 'error', executionMessage(run.lastError));
  for (const criterion of run.externalVerdict?.criteria || []) {
    if (['open','fail','failed','waived'].includes(criterion.status) || criterion.missingEvidence?.length) add(`external-${criterion.criterion}`, lz('外部验收', 'External acceptance'), criterion.criterion, ['fail','failed'].includes(criterion.status) ? 'error' : 'pending', lz(`${criterion.status === 'waived' ? '报告声明豁免：' : ''}${criterion.detail}${criterion.missingEvidence?.length ? '；引用文件缺失：'+criterion.missingEvidence.join(', ') : ''}`, `${criterion.status === 'waived' ? 'Report declares a waiver: ' : ''}${criterion.detail}${criterion.missingEvidence?.length ? '; referenced files missing: '+criterion.missingEvidence.join(', ') : ''}`), {reportPath: run.externalVerdict.path});
  }
  if (run.summary?.functionalPass === false) add('functional', lz('功能', 'Functional'), lz('功能回归未通过', 'Functional regression failed'), 'error', lz('检查失败向量、测试契约与 RTL。', 'Check the failing vectors, test contract, and RTL.'));
  if (finite(metrics.setup) && metrics.setup < 0) add('setup', lz('时序', 'Timing'), lz('Setup 时序违例', 'Setup timing violation'), 'error', lz(`最差裕量 ${fmtNs(metrics.setup)}。优先定位关键路径与逻辑深度。`, `Worst slack ${fmtNs(metrics.setup)}. Locate the critical path and logic depth first.`), {metric: metrics.setup});
  if (finite(metrics.hold) && metrics.hold < 0) add('hold', lz('时序', 'Timing'), lz('Hold 时序违例', 'Hold timing violation'), 'error', lz(`最差裕量 ${fmtNs(metrics.hold)}。检查短路径、时钟偏差与修复缓冲。`, `Worst slack ${fmtNs(metrics.hold)}. Check short paths, clock skew, and fix buffers.`), {metric: metrics.hold});
  for (const {id, label, count, reportPath} of groups) {
    add(id, lz('物理', 'Physical'), `${label} (${violationCountLabel(count)})`, 'error', lz('打开对应检查报告，定位违规对象与坐标；修复后用同一验收条件重跑。', 'Open the corresponding check report and locate the violating objects and coordinates; rerun with the same acceptance criteria after fixing.'), {reportPath, violationCount:count});
  }
  if (groups.length === 0 && violations > 0) {
    add('physical', lz('物理', 'Physical'), violationCountLabel(violations, {physical:true}), 'error', lz('查看 DRC、LVS、天线与 XOR 原始报告以确定类型。', 'Inspect the raw DRC, LVS, antenna, and XOR reports to determine the category.'), {violationCount:violations});
  }
  if (run.summary?.physicalPass === false && !issues.some(issue => issue.category === lz('物理', 'Physical'))) {
    add('physical-check', lz('物理', 'Physical'), lz('物理检查未通过', 'Physical checks failed'), 'error', lz('请查看独立验收报告，核对失败的检查项和缺失的文件。', 'Check the independent verification report for failed checks or missing files.'));
  }
  if (!finite(metrics.setup) || !finite(metrics.hold)) add('timing-missing', lz('时序', 'Timing'), lz('时序指标待补齐', 'Timing metrics incomplete'), 'pending', lz('补齐 Setup / Hold 指标。', 'Complete the Setup / Hold metrics.'));
  if (violations === null && !run.externalVerdict?.criteria?.some(x => /^(drc|lvs|routing)/.test(x.criterion))) add('physical-missing', lz('物理', 'Physical'), lz('物理检查待补齐', 'Physical check reports incomplete'), 'pending', lz('补齐物理检查报告。', 'Complete the physical check reports.'));
  if (!finite(run.power?.totalW)) add('power-missing', lz('功耗', 'Power'), lz('功耗未评估', 'Power not evaluated'), 'pending', lz('收集有效功耗报告与分析条件后再评价功耗目标。', 'Collect a valid power report and its analysis conditions before judging the power target.'));
  if (issues.length === 0 && run.verdictPassed !== true) add('acceptance', lz('验收', 'Acceptance'), lz('等待独立验收', 'Awaiting independent acceptance'), 'pending', lz('查看验收进度。', 'Review acceptance progress.'));
  return issues;
}

// Acceptance gates. `label` is a getter for the localized copy so a live language
// switch is reflected on the next render (see the module header).
const GATE_DEFS = [
  {id: 'functional', get label() { return lz('功能回归', 'Functional regression'); }, source: run => run?.summary?.functionalPass},
  {id: 'timing', get label() { return lz('典型角时序', 'Typical-corner timing'); }, source: run => run?.summary?.timingPass},
  {id: 'physical', get label() { return lz('物理检查', 'Physical checks'); }, source: run => run?.summary?.physicalPass},
  {id: 'complete', get label() { return lz('RTL → GDSII 完整性', 'RTL → GDSII completeness'); }, source: run => run?.summary?.rtl2gdsComplete},
  {id: 'acceptance', get label() { return lz('独立验收结论', 'Independent acceptance verdict'); }, source: run => run?.verdictPassed},
];

/** Acceptance gate matrix. Every gate is pass / fail / unknown, never fabricated. */
export function gateChecks(run) {
  if (!run) return GATE_DEFS.map(gate => ({...gate, state: 'unknown', label: gate.label}));
  if (run.source === 'external-project' && run.externalVerdict?.criteria?.length) {
    return run.externalVerdict.criteria.map((row, index) => ({id:`external-${index}`, label:row.criterion,
      state: ['fail','failed'].includes(row.status) ? 'fail' : row.missingEvidence?.length ? 'unknown' : ['pass','waived'].includes(row.status) ? row.status : 'unknown',
      detail: row.detail, evidence: row.evidence, missingEvidence: row.missingEvidence, external:true}));
  }
  return GATE_DEFS.filter(gate=>run.verificationPolicy!=='physical-signoff'||gate.id!=='functional').map(gate => {
    if(run.resultStatus==='TEST_ONLY')return {id:gate.id,label:gate.label,state:'unknown',
      ...(gate.id==='acceptance'?{statusLabel:runLabel(run),detail:lz('已核验适配器回执与交付物','Adapter receipts and deliverables checked')}:{})};
    const acceptance = gate.id === 'acceptance' && independentAcceptance(run);
    if (acceptance) return {id:gate.id, label:gate.label, state:acceptance.gate, statusLabel:acceptance.label};
    const raw = gate.source(run);
    const state = raw === true ? 'pass' : raw === false ? 'fail' : run.verdictPassed === true && gate.id === 'acceptance' ? 'pass' : 'unknown';
    const label=gate.id==='timing' && run.flowCorners?.length ? `${lz('时序','Timing')} (${run.flowCorners.join(', ')})` : gate.label;
    const scope = gate.id==='physical' && (lvsSkipLabel(run.lvsMode) ?? lvsModeLabel(run.lvsMode));
    return {id: gate.id, label, state, source: raw, ...(scope ? {detail:scope} : {})};
  });
}

export function detailedPhysicalChecks(run) {
  return run?.verificationPolicy==='physical-signoff' && run.source!=='external-project' &&
    (run.acceptanceProtocol==='registered' ? run.resultStatus!=='TEST_ONLY' : isOrfsPdk(run.implementationPlatform));
}

export function overviewAcceptanceChecks(run) {
  const gates = gateChecks(run);
  if (!detailedPhysicalChecks(run)) return gates;
  const recorded = run.acceptanceMetrics;
  const legacy = recorded === undefined && typeof run.verdictPassed === 'boolean' && !!run.resultStatus;
  const metrics = recorded ?? (legacy ? {setup:run.metrics?.setup, hold:run.metrics?.hold,
    routeDrc:run.physicalDetails?.routeDrc, layoutDrc:run.physicalDetails?.klayoutDrc, lvsPass:run.lvsPass} : {});
  const slack = value => finite(value) ? value >= 0 : null;
  const violations = value => Number.isSafeInteger(value) && value >= 0 ? value === 0 : null;
  const check = (id,label,detail,result,results) => ({
    id,label,detail,results,state:result===true?'pass':result===false?'fail':'unknown',
  });
  const combine = rows => rows.some(row => row.result === false) ? false
    : rows.every(row => row.result === true) ? true : null;
  const missing = lz('未核验','Unverified');
  const lvsMode = metrics.lvsMode ?? run.lvsMode;
  const lvsLabel = lvsModeLabel(lvsMode) ?? lz('版图 LVS','Layout LVS');
  const lvsBasis = lvsMode==='macro_blackbox'
    ? lz('宏只核对引脚连接，不比对内部电路','Macro pins checked, internals excluded')
    : lz('最终版图与参考网表比对','Final layout vs. reference netlist');
  const registered=run.acceptanceProtocol==='registered';
  const timing = [['Setup','setup'],['Hold','hold']].map(([label,key]) => {
    const value=registered ? metrics.checks?.[key]?.slack : metrics[key];
    return {
      label, result:registered ? metrics.checks?.[key]?.passed ?? null : slack(value),
      // Preserve the sign of very small violations that round to zero at 3 decimal places.
      value:!finite(value) ? missing : value !== 0 && Math.abs(value) < 0.0005 ? `${value} ns` : fmtNs(value),
    };
  });
  if (registered) {
    const timingGate=check('sta',lz('静态时序 STA','Static timing'),lz('所有约束角的建立与保持裕量','Setup and hold across required corners'),combine(timing),timing);
    const measured=(id,label,detail)=>{
      const row=metrics.checks?.[id];
      return check(id,label,detail,row?.passed ?? null,row ? [{label,result:row.passed,value:violationCountLabel(row.count)}] : undefined);
    };
    return [
      gates.find(gate=>gate.id==='complete'),timingGate,
      measured('electrical',lz('电气约束 DRV','DRV'),lz('独立验证器的电气规则检查','Independent electrical rule checks')),
      measured('antenna',lz('天线效应','Antenna'),lz('天线规则违例数','Antenna rule violations')),
      measured('drc',lz('版图 DRC','Layout DRC'),lz('最终版图设计规则','Final layout design rules')),
      measured('lvs',lvsLabel,lvsBasis),
      gates.find(gate=>gate.id==='acceptance'),
    ];
  }
  const route = violations(metrics.routeDrc);
  const lvsSkip = lvsSkipLabel(lvsMode);
  const antenna = metrics.antenna === 'passed' ? true : metrics.antenna === 'violations' ? false : null;
  const routing = [
    {label:lz('布线 DRC','Routing DRC'),result:route,value:route === null ? missing : violationCountLabel(metrics.routeDrc)},
    {label:lz('天线效应','Antenna'),result:antenna,value:antenna === null ? missing : antenna ? lz('通过','Pass') : lz('违例','Fail')},
  ];
  const drv = metrics.drv;
  const rules = [
    ['maxSlew', lz('最大转换时间','Max slew')],
    ['maxCap', lz('最大电容','Max capacitance')],
    ['maxFanout', lz('最大扇出','Max fanout')],
  ].map(([key,label]) => {
    const row = drv?.[key];
    if (violations(row?.count) === false)
      return {label,result:false,value:violationCountLabel(row.count)};
    if (row?.status === 'violations')
      return {label,result:false,value:lz('违例','Fail')};
    if (row?.count === 0 && row.status === 'passed')
      return {label,result:true,value:violationCountLabel(0)};
    if (key === 'maxFanout' && row?.status === 'not_applicable' && row.count === 0)
      return {label,result:true,value:lz('不适用','N/A')};
    return {label,result:null,value:missing};
  });
  const electrical = combine(rules);
  const review = metrics.wellReview;
  const layoutResults = review ? [
    {label:lz('WELL.4 原始标记','Original WELL.4 markers'), value:finite(review.native)?String(review.native):missing},
    ...[[lz('关闭切分复查','Unsplit WELL.4'),review.unsplit],
        [lz('整片阱层间距','Flat well separation'),review.separation],
        [lz('整片阱层宽度','Flat well width'),review.width],
        [lz('最终版图 DRC','Final layout DRC'),metrics.layoutDrc]].map(([label,count])=>({
      label,result:violations(count),value:violations(count)===null?missing:violationCountLabel(count),
    })),
  ] : undefined;
  // Follow verify.py's receipt order, grouping the two routing checks in a single row.
  return [
    gates.find(gate => gate.id === 'complete'),
    check('sta',lz('静态时序 STA','Static timing'),lz('建立与保持裕量均 ≥ 0','Setup and hold slack ≥ 0'),combine(timing),timing),
    check('routing-drc',lz('布线检查','Routing checks'),lz('详细布线 DRC 与天线效应','Routing DRC and antenna effects'),combine(routing),routing),
    check('drv',lz('电气约束 DRV','DRV'),lz('最大转换时间、最大电容与最大扇出','Maximum slew, capacitance and fanout'),
      electrical === true && drv?.passed === false ? false : electrical,rules),
    check('klayout-drc',lz('版图 DRC','Layout DRC'),lz('最终版图 DRC 报告','Final layout DRC report'),violations(metrics.layoutDrc),layoutResults),
    lvsSkip ? {id:'lvs',label:lvsLabel,state:'skipped',
      statusLabel:lvsMode==='skipped_non_native' ? statusBadgeLabel('skipped') : lvsSkip,
      detail:lvsMode==='skipped_non_native' ? lz('未比对版图与参考网表','No layout-to-netlist comparison')
        : lz('修复版图 DRC 后重新验收','Recheck after fixing layout DRC')}
      : check('lvs',lvsLabel,lvsBasis,metrics.lvsPass),
    gates.find(gate => gate.id === 'acceptance'),
  ];
}

export function acceptanceDetailsMissing(gates) {
  return gates.some(gate => gate.id === 'acceptance' && gate.state === 'pass')
    && gates.some(gate => gate.id !== 'acceptance' && gate.state === 'unknown');
}

/** Requirement summary from the frozen task contract. */
export function requirementSummary(task) {
  const requirement = task && task.status === 'ok' ? task.task : null;
  if (!requirement) return null;
  const requirements = requirement.requirements || {};
  const definition = requirements.definition || requirement.definition || {};
  return {
    version: requirement.version ?? 1,
    confirmed: requirement.requirementsStatus === 'confirmed',
    top: requirements.top || definition.top || null,
    clock: requirements.clock || definition.clock || null,
    period: finite(requirements.period) ? requirements.period : finite(definition.period) ? definition.period : null,
    maxArea: finite(definition.limits?.max_area) ? definition.limits.max_area : null,
    functionalSpec: typeof definition.functionalSpec === 'string' ? definition.functionalSpec : '',
    interfaceSpec: typeof definition.interfaceSpec === 'string' ? definition.interfaceSpec : '',
    acceptanceSource: requirements.acceptance?.source || null,
    acceptance: requirements.acceptance || null,
  };
}

export function acceptanceSourceLabel(source) {
  if (source === 'maintainer') return lz('维护者固定测试', 'Maintainer-fixed test');
  if (source === 'self-test-only') return lz('项目自测', 'Project self-test');
  return null;
}

/** Status banner content: what the design is, what blocks it, what to do next. */
export function statusBanner(run, task, issues) {
  const requirement = requirementSummary(task);
  if (requirement && !requirement.confirmed) return {tone: 'warn', title: lz('设计任务尚未确认', 'Design task not confirmed'),
    detail: run
      ? lz('请确认当前任务范围。', 'Confirm the current task scope.')
      : lz('确认功能、接口、时钟与验收范围。', 'Confirm functionality, interfaces, clock and acceptance scope.'),
    action: 'confirm'};
  if (!run) {
    return {
      tone: 'idle',
      title: lz('开始设计', 'Start designing'),
      detail: requirement
        ? lz('设计要求已确认。选择入口开始运行。', 'Design requirements are confirmed. Choose an entry point to start a run.')
        : lz('选择规格或 RTL，创建设计任务。', 'Choose a spec or RTL to create a design task.'),
      action: 'start',
    };
  }
  if (remoteStatusUnconfirmed(run) || run.preparingAttempt || run.reviewing) {
    const status = flowPresentation(run);
    return {tone:status.tone,title:status.title,detail:status.detail,action:'flow'};
  }
  const errors = issues.filter(issue => issue.severity === 'error');
  if (run.resultStatus === 'TEST_ONLY') return {tone:'neutral',title:runLabel(run),detail:'',action:'delivery'};
  if (run.resultStatus === 'INVALID_BENCHMARK') return {tone: 'bad', title: runLabel(run), detail: lz('任务契约与冻结验收报告不一致。请修正 BenchmarkSpec 后重新运行。', 'The task contract and the frozen acceptance report disagree. Fix the BenchmarkSpec and rerun.'), action: 'issues'};
  if (run.resultStatus === 'INCOMPLETE') return {tone: 'warn', title: lz('结果不完整', 'Incomplete result'), detail: lz('检查缺失阶段与报告。', 'Review missing stages and reports.'), action: 'issues'};
  if (run.verdictPassed === true) {
    const limited = run.resultStatus === 'PASS_WITH_LIMITATIONS';
    const missing = acceptanceDetailsMissing(overviewAcceptanceChecks(run));
    const title = limited || run.verificationPolicy === 'physical-signoff' ? runLabel(run) : lz('验收通过','Accepted');
    return {tone: limited || missing ? 'warn' : 'ok', title:missing ? `${title} (${lz('明细不全','Check details incomplete')})` : title,
      detail:limited ? lz('查看报告中的适用条件。','Review the conditions in the report.') : '', action:'delivery'};
  }
  if (run.state === 'timed-out') return {tone: 'bad', title: lz('阶段执行超时，待恢复', 'Stage timed out, awaiting recovery'), detail: executionMessage(run.lastError) || lz('审查失败日志后提高执行时限，保持设计与验收要求不变。', 'Review the failure logs and raise the execution time limit without changing the design or acceptance requirements.'), action: 'issues'};
  if (run.state === 'conditional') return {tone: 'warn', title: lz('流程结束，有未闭合项', 'Flow finished with open items'), detail: lz('查看待闭合条件。', 'Review open conditions.'), action: 'issues'};
  if (run.state === 'external-reported-pass') return {tone: 'warn', title: lz(`外部验收报告通过${run.externalVerdict?.waived?.length ? '（含 '+run.externalVerdict.waived.length+' 项豁免）' : ''}`, `External acceptance report passed${run.externalVerdict?.waived?.length ? ' ('+run.externalVerdict.waived.length+' waiver'+(run.externalVerdict.waived.length === 1 ? '' : 's')+')' : ''}`), detail: lz('查看外部报告与豁免。', 'Review the external report and waivers.'), action: 'delivery'};
  if (run.state === 'external-unverified') return {tone: 'warn', title: lz('外部流程已关联，待核验', 'External flow linked, awaiting verification'), detail: lz('按任务要求核验外部结果。', 'Verify external results against task requirements.'), action: 'delivery'};
  if (['paused','blocked','waiting','waiting-for-user','waiting_for_user','cancelling'].includes(normalizeRunState(run))) {const status=flowPresentation(run);return {tone:'warn',title:status.title,detail:status.detail,action:'flow'};}
  if (run.metricsProvisional && ['running','starting'].includes(normalizeRunState(run)) && !run.lastError) return {tone:'busy',title:lz('流程正在运行','Flow is running'),detail:flowPresentation(run).detail,action:'flow'};
  if (errors.length > 0) {
    const violations = physicalViolationCount(run);
    const groups = issueGroupLabel(errors.length);
    let title = lz(`需处理 ${groups}`, `Resolve ${groups}`);
    if (violations > 0) {
      const count = violationCountLabel(violations, {physical:true});
      const other = errors.filter(issue => issue.violationCount === undefined).length;
      const otherGroups = issueGroupLabel(other, {short:true});
      title = lz(`需修复 ${count}`, `Fix ${count}`);
      if (other > 0) title += lz(`，另有 ${otherGroups}待处理`, `, plus ${fmt(other, 0)} other issue ${other === 1 ? 'group' : 'groups'}`);
    }
    return {tone:'bad', title, detail:errors[0].detail || errors[0].title, action:'issues'};
  }
  const state = normalizeRunState(run);
  if (state === 'running' || state === 'starting') return {tone: 'busy', title: lz('流程正在运行', 'Flow is running'), detail:flowPresentation(run).detail, action:'flow'};
  if (state === 'cancelled') return {tone:'warn',title:runLabel(run),detail:flowPresentation(run).detail,action:'flow'};
  if (state === 'failed' || state === 'interrupted') return {tone: 'bad', title: lz('本次运行未通过', 'This run did not pass'), detail: executionMessage(run.lastError) || lz('查看失败报告，修复后重跑。', 'Review the failure report, fix and rerun.'), action: 'issues'};
  if (state === 'idle') return {tone: 'warn', title: lz('流程待继续', 'Flow awaiting continuation'), detail: '', action: 'flow'};
  return {tone: 'warn', title: lz('流程结束，等待独立验收', 'Flow finished, awaiting independent acceptance'), detail: lz('查看验收报告。', 'Review the acceptance report.'), action: 'delivery'};
}

/** Deterministic next-step suggestions, each tied to real evidence conditions. */
export function suggestions(run, task) {
  const items = [];
  const requirement = requirementSummary(task);
  const metrics = run?.metrics || {};
  const details = run?.physicalDetails || {};
  if (!run) {
    items.push({id: 'start', title: lz('从 Spec 或 RTL 建立任务', 'Create a task from a spec or RTL'), detail: lz('先生成可追溯的任务要求与输入快照，再开始全流程。', 'Generate traceable task requirements and an input snapshot before running the full flow.'), action: 'spec'});
    if (!requirement) items.push({id: 'spec', title: lz('保存设计规格', 'Save the design spec'), detail: lz('在「规格」页写顶层、时钟与验收条件，Agent 读取后据此建立任务。', 'On the Spec page, write the top level, clock, and acceptance conditions; the Agent reads them to create the task.'), action: 'spec'});
    return items;
  }
  if (finite(metrics.setup) && metrics.setup < 0) items.push({id: 'setup', title: lz('优先修复 Setup', 'Fix Setup first'), detail: lz('按关键路径 → 逻辑深度 → 布局/时钟的顺序处理，再评估面积代价。', 'Work in order: critical path → logic depth → placement/clock, then evaluate the area cost.'), action: 'issues'});
  if (finite(metrics.hold) && metrics.hold < 0) items.push({id: 'hold', title: lz('修复 Hold', 'Fix Hold'), detail: lz('短路径与时钟偏差优先；修复缓冲可能影响面积与功耗。', 'Handle short paths and clock skew first; fix buffers may affect area and power.'), action: 'issues'});
  for (const {id, label} of VIOLATION_LABELS) {
    if (finite(details[id]) && details[id] > 0) {
      items.push({id: 'fix-' + id, title: lz(`收敛 ${label}`, `Resolve ${label}`), detail: lz(`当前 ${details[id]} 项；修复后必须用同一验收条件重跑。`, `Currently ${details[id]} violations; rerun with the same acceptance criteria after fixing.`), action: 'issues'});
    }
  }
  if (!finite(run.power?.totalW)) items.push({id: 'power', title: lz('补齐功耗报告', 'Complete the power report'), detail: lz('生成布线后功耗报告。', 'Generate a post-route power report.'), action: 'ppa'});
  if (run.state === 'external-reported-pass') items.push({id:'external-review',title: lz('查看外部验收与豁免', 'Review external acceptance and waivers'),detail: lz('核对外部流程的检查范围、原始报告和报告声明的豁免条件。', 'Check the external flow\'s scope, original reports, and the waivers declared in the report.'),action:'delivery'});
  else if (run.verdictPassed !== true) items.push({id: 'verify', title: lz('完成独立验收', 'Complete independent acceptance'), detail: lz('以独立验证器对当前产物的报告为准。', 'Go by the independent verifier report on the current artifacts.'), action: 'delivery'});
  return items.slice(0, 4);
}

/** Readiness summary of the recorded preflight probe. */
export function preflightSummary(preflight) {
  const data = preflight && preflight.status === 'ok' ? preflight.data : null;
  if (!data || !Array.isArray(data.checks)) return {status: 'unknown', passed: null, at: null, failed: [], warnings: [], checks: []};
  const failed = data.checks.filter(check => check.status === 'fail');
  const warnings = data.checks.filter(check => check.status === 'warn');
  const skipped = data.checks.filter(check => check.status === 'skip');
  return {
    status: failed.length === 0 ? (warnings.length || skipped.length ? 'attention' : 'ready') : 'blocked',
    passed: data.passed === true,
    at: data.at || null,
    distro: data.distro || null,
    failed,
    warnings,
    skipped,
    checks: data.checks,
  };
}

export function designInputKindLabel(kind) {
  return {rtl:'RTL', testbench:'TB', constraint:'SDC', config:'CFG'}[kind] ?? 'F';
}

export function memoryKindLabel(kind) {
  return {
    repair: lz('修复', 'Fix'),
    'failed-repair': lz('修复失败', 'Failed fix'),
    failure: lz('失败', 'Failure'),
    implementation: lz('设计实现', 'Implementation'),
    hypothesis: lz('假设', 'Hypothesis'),
    finding: lz('发现', 'Finding'),
    review: lz('评审', 'Review'),
    result: lz('结果', 'Result'),
  }[kind] || kind || lz('记录', 'Record');
}

/** Convert any host value into safe display text (memory records mix strings and objects). */
export function asText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(item => asText(item)).filter(Boolean).join(lz('、', ', ')).slice(0, 400);
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      return text.length > 400 ? text.slice(0, 400) + '…' : text;
    } catch {
      return lz('[对象]', '[Object]');
    }
  }
  return String(value);
}
