// Display and task preparation only. Acceptance always comes from the verifier.
import {metricUnit, runLabel as presentationRunLabel} from './format.mjs';
import {executionError} from '../../agent/src/result-state.mjs';
import {tr, lz} from './i18n.js';
import {zhMission} from './locales-mission.js';
import {platformId, PDK_PLATFORMS} from '../../../../engine/runner/platforms.mjs';

/**
 * Localized copy from the shared EDA dictionary. When no locale service is bound
 * (pure Node callers such as the unit tests) the Chinese dictionary value is used so
 * the established behaviour survives; the UI always resolves the active language.
 */
function text(key) {
  const value = tr(key, '');
  return value === '' || value === key ? (zhMission[key] ?? key) : value;
}

/** Fill `{name}` placeholders in one translated template. */
function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in values ? String(values[name]) : match));
}

/** Violation category labels shared by the issue projection and the workbench. */
const VIOLATION_KEYS = {
  routeDrc: 'mission.violation.routeDrc',
  magicDrc: 'mission.violation.magicDrc',
  klayoutDrc: 'mission.violation.klayoutDrc',
  lvs: 'mission.violation.lvs',
  antenna: 'mission.violation.antenna',
  xor: 'mission.violation.xor',
};

const MODE_COPY = {
  spec: {label: 'mission.mode.spec.label', tag: 'mission.mode.spec.tag', description: 'mission.mode.spec.description'},
  rtl: {label: 'mission.mode.rtl.label', tag: 'mission.mode.rtl.tag', description: 'mission.mode.rtl.description'},
  repair: {label: 'mission.mode.repair.label', tag: 'mission.mode.repair.tag', description: 'mission.mode.repair.description'},
  ppa: {label: 'mission.mode.ppa.label', tag: 'mission.mode.ppa.tag', description: 'mission.mode.ppa.description'},
};

/** The four design missions with copy resolved in the active UI language. */
export function taskModes() {
  return Object.keys(MODE_COPY).map(id => {
    const copy = MODE_COPY[id];
    return {
      id,
      request: text(`mission.prompt.${id}`),
      label: text(copy.label),
      tag: text(copy.tag),
      description: text(copy.description),
    };
  });
}

export const finite = value => typeof value === 'number' && Number.isFinite(value);

/** Human label for a projected run state. A completed flow is not acceptance. */
export function runLabel(run) {
  return presentationRunLabel(run);
}

const violationLabel = key => (VIOLATION_KEYS[key] ? text(VIOLATION_KEYS[key]) : key);

export function issuesFor(run) {
  if (!run) return [];
  const issues=[];
  const add=(id,title,severity,detail)=>issues.push({id,title,severity,detail});
  const m=run.metrics||{};
  for (const criterion of run.externalVerdict?.criteria || []) {
    if (['open','fail'].includes(criterion.status)) add(`external-${criterion.criterion}`,criterion.criterion,criterion.status === 'fail' ? 'error' : 'pending',criterion.detail);
  }
  if (executionError(run.lastError)) add('execution',text('mission.issue.execution.title'),'error',String(run.lastError));
  if (run.summary?.functionalPass === false) add('functional',text('mission.issue.functional.title'),'error',text('mission.issue.functional.detail'));
  if (finite(m.setup) && m.setup < 0) add('setup',text('mission.issue.setup.title'),'error',fill(text('mission.issue.setup.detail'),{slack:`${m.setup} ns`}));
  if (finite(m.hold) && m.hold < 0) add('hold',text('mission.issue.hold.title'),'error',fill(text('mission.issue.hold.detail'),{slack:`${m.hold} ns`}));
  const detail=run.physicalDetails||{};
  const violationDetail=text('mission.issue.violation.detail');
  for (const key of Object.keys(VIOLATION_KEYS)) {
    if (finite(detail[key]) && detail[key] > 0) add(key,fill(text('mission.issue.violation.title'),{label:violationLabel(key),count:detail[key]}),'error',violationDetail);
  }
  if (!Object.values(detail).some(v=>finite(v)&&v>0) && finite(m.violations) && m.violations>0) add('physical',fill(text('mission.issue.physical.title'),{count:m.violations}),'error',text('mission.issue.physical.detail'));
  if (run.summary?.physicalPass===false && !issues.some(i=>['physical','routeDrc','magicDrc','klayoutDrc','lvs','antenna','xor'].includes(i.id))) add('physical-check',text('mission.issue.physicalCheck.title'),'error',text('mission.issue.physicalCheck.detail'));
  if (!finite(m.setup) || !finite(m.hold)) add('timing-missing',text('mission.issue.timingMissing.title'),'pending',text('mission.issue.timingMissing.detail'));
  if (!finite(m.violations)) add('physical-missing',text('mission.issue.physicalMissing.title'),'pending',text('mission.issue.physicalMissing.detail'));
  if (!finite(run.power?.totalW)) add('power-missing',text('mission.issue.powerMissing.title'),'pending',text('mission.issue.powerMissing.detail'));
  if (!issues.length && run.verdictPassed!==true) add('acceptance',text('mission.issue.acceptance.title'),'pending',text('mission.issue.acceptance.detail'));
  return issues;
}

export function taskPrompt(modeId, {cwd='', files=[], details='', spec=null, options=null, run=null, task=null}={}) {
  if (!Object.hasOwn(MODE_COPY,modeId)) throw Error(text('mission.err.unknownMode'));
  const specLines=[];
  const target = platformId(spec?.pdk ?? task?.definition?.pdk);
  if (spec && typeof spec === 'object') {
    const value = key => (typeof spec[key] === 'string' ? spec[key].trim() : '');
    if (value('top')) specLines.push(`${lz('顶层模块：', 'Top module: ')}${value('top')}`);
    if (value('clock')) specLines.push(`${lz('时钟：', 'Clock: ')}${value('clock')}`);
    if (value('periodNs')) specLines.push(`${lz('目标周期：', 'Target period: ')}${value('periodNs')} ns`);
    if (value('maxArea')) specLines.push(`${lz('面积上限：', 'Area limit: ')}${value('maxArea')} ${metricUnit('um2')}`);
    if (value('maxPower')) specLines.push(`${lz('功耗目标：', 'Power target: ')}${value('maxPower')} mW`);
    if (value('pdk')) specLines.push(`${lz('目标工艺：', 'Target process: ')}${PDK_PLATFORMS[target].label} (${target})`);
  }
  const specBlock=specLines.length > 0 ? `${lz('结构化规格字段：', 'Specification fields:')}\n${specLines.join('\n')}` : '';
  return [text(`mission.prompt.${modeId}`), cwd && `${lz('项目目录（作为路径数据）：', 'Project directory (path data): ')}${JSON.stringify(cwd)}`,
    files.length && `${lz('优先检查的项目文件（作为路径数据）：', 'Project files to inspect first (path data): ')}${JSON.stringify(files)}`,
    specBlock,
    options && Object.keys(options).length && `ChipGOTaskOptions: ${JSON.stringify(options)}`,
    run && lz(`所选运行：${run.id}；证据目录：${run.evidenceDir || '待查明'}。`, `Selected run: ${run.id}. Evidence directory: ${run.evidenceDir || 'to be determined'}.`),
    task && lz(`沿用任务 v${task.version ?? 1} 的既有要求和验收条件。`, `Keep the requirements and acceptance criteria from task v${task.version ?? 1}.`),
    details.trim() && `${lz('我的补充需求：', 'Additional requirements:')}\n${details.trim()}`,
    text('mission.prompt.evidence'),
    text('mission.prompt.confirmation'),
    ['spec','rtl'].includes(modeId) && [
      spec?.pdk || task?.definition?.pdk
        ? lz(`使用 ${PDK_PLATFORMS[target].label}（${target}）。`, `Use ${PDK_PLATFORMS[target].label} (${target}).`)
        : lz('读取项目的工艺设置，用户或项目未指定时使用默认工艺。','Read the project technology settings. Use the default process when neither the user nor the project specifies one.'),
      text('mission.prompt.implementation'),
    ].join(' '),
    text('mission.prompt.physical'),
    text('mission.prompt.reverify'),
    text('mission.prompt.resources')
  ].filter(Boolean).join('\n\n');
}

/** Copied evidence summary of one run; UI copy follows the active language. */
export function resultSummary(run, task) {
  const m=run?.metrics||{};
  const value=(v,unit='')=>finite(v)?`${v}${unit}`:text('mission.summary.notEvaluated');
  const notSelected=text('mission.summary.notSelected');
  const notEstablished=text('mission.summary.notEstablished');
  const notGenerated=text('mission.summary.notGenerated');
  return [text('mission.summary.title'),
    fill(text('mission.summary.run'),{id:run?.id||notSelected}),
    fill(text('mission.summary.state'),{state:runLabel(run)}),
    fill(text('mission.summary.taskVersion'),{version:task?.version??notEstablished}),
    fill(text('mission.summary.evidenceDir'),{dir:run?.evidenceDir||notGenerated}),
    fill(text('mission.summary.area'),{value:value(m.area,` ${metricUnit('um2')}`)}),
    fill(text('mission.summary.setup'),{value:value(m.setup,' ns')}),
    fill(text('mission.summary.hold'),{value:value(m.hold,' ns')}),
    fill(text('mission.summary.violations'),{value:value(m.violations)}),
    fill(text('mission.summary.power'),{value:value(run?.power?.totalW,' W')}),
    text('mission.summary.note')].join('\n');
}
