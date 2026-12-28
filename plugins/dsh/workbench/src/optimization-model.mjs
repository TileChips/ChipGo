import {attemptList, finite, requirementSummary, runDisplayName} from './format.mjs';
import {lz} from './i18n.js';
import {analysisComparison, POWER_ANALYSIS_KEYS, powerComparable} from './analysis-basis.mjs';
import {flowStage, flowStages} from './flow-stages.mjs';

export const stages = flowStages.map(stage=>stage.key);
export const optimizationStageLabel = stage => flowStage(stage)?.label ??
  (stage==='global_route' ? lz('全局布线','Global routing') : stage);
export const regressionDirection = {
  setup_wns: -1, setup_tns: -1, hold_wns: -1, hold_tns: -1, fmax: -1,
  area: 1, total_power: 1, setup_endpoints: 1, hold_endpoints: 1,
  routing_drc_errors: 1, antenna_violating_nets: 1, antenna_violating_pins: 1, klayout_drc_violations: 1,
};

export function latestMetric(attempt, key) {
  for (const stage of [...stages].reverse()) {
    const metric = attempt?.optimization?.stages?.[stage]?.metrics?.[key];
    if (metric) return {...metric, stage};
  }
  return null;
}

export function optimizationTargets(row,run,task,spec) {
  const requirement=requirementSummary(task);
  const historical=row?.analysis?.requirementHash && task?.task?.requirementHash && row.analysis.requirementHash!==task.task.requirementHash;
  const sameAttempt=row?.runId===run?.id && row?.n===run?.attempts;
  const area=row?.targets?.maxArea ?? (historical ? null : requirement?.maxArea ?? spec?.targets?.maxAreaUm2);
  const powerMw=row?.targets?.maxPowerMw ?? (historical ? null : spec?.targets?.maxPowerMw);
  const period=row?.analysis?.period ?? (historical ? null : requirement?.period ?? spec?.periodNs ?? (sameAttempt ? run?.metrics?.clockPeriod : null));
  return {area,powerW:finite(powerMw)?powerMw/1000:null,periodNs:period};
}

export function optimizationRows(runs, activeRunId) {
  const unique = new Map();
  runs.forEach((run,runIndex) => {
    const attempts = attemptList(run).reverse();
    if (!attempts.length && run.id) attempts.push({n:null,analysis:null,verdictPassed:run.verdictPassed ?? null,
      area:run.metrics?.area,setup:run.metrics?.setup,hold:run.metrics?.hold,powerW:run.power?.totalW,details:run.physicalDetails});
    for (const attempt of attempts) {
      const current = attempt.n === (run.attempts ?? attempts[0]?.n);
      const engineRun = run.source==='external-project' ? run.evidenceDir || run.id : run.tag || run.evidenceDir || run.id;
      const identity = JSON.stringify([engineRun,attempt.n]);
      const previous = unique.get(identity);
      if (previous && (run.id !== activeRunId || previous.runId === activeRunId)) continue;
      const fmax=latestMetric(attempt,'fmax')?.value ?? (current ? run.overviewMetrics?.fmaxHz : null);
      unique.set(identity,{
        ...attempt, runId:run.id, id:JSON.stringify([run.id,attempt.n]), ordinal:runs.length-runIndex, runIndex,
        lvsMode:attempt.lvsMode ?? (current ? run.lvsMode ?? null : null),
        title:runDisplayName(run,lz(`设计运行 ${runs.length-runIndex}`,`Design run ${runs.length-runIndex}`)),
        state:attempt.state ?? (Object.values(attempt.optimization?.stages ?? {}).some(stage=>stage.status==='failed') ? 'failed' : current ? run.state : null),
        verdictPassed:attempt.verdictPassed ?? (current ? run.verdictPassed ?? null : null),
        updatedAt:attempt.updatedAt ?? run.updatedAt ?? null,
        area:attempt.area ?? latestMetric(attempt,'area')?.value ?? null,
        setup:attempt.setup ?? latestMetric(attempt,'setup_wns')?.value ?? null,
        setupTns:latestMetric(attempt,'setup_tns')?.value ?? null,
        hold:attempt.hold ?? latestMetric(attempt,'hold_wns')?.value ?? null,
        powerW:attempt.powerW ?? latestMetric(attempt,'total_power')?.value ?? null,
        periodNs:finite(fmax) && fmax>0 ? 1e9/fmax : null,
        utilization:latestMetric(attempt,'utilization')?.value ?? (current ? run.overviewMetrics?.coreUtilization : null),
      });
    }
  });
  return [...unique.values()].sort((a,b)=>(b.n ?? 0)-(a.n ?? 0) || a.runIndex-b.runIndex);
}

export function compareStageMetric(before, after, matched, metric) {
  const sameUnit = before && after && before.unit === after.unit;
  const delta = sameUnit && finite(before.value) && finite(after.value) ? after.value - before.value : null;
  const comparable = Boolean(matched && sameUnit && before.corner === after.corner && before.basis === after.basis);
  return {delta, comparable, regressed: comparable && finite(delta) && Math.abs(delta) > 1e-9 && delta * (regressionDirection[metric] ?? 0) > 0};
}

export const paretoAxes = ['area','powerW','setup','setupTns','utilization','periodNs'];
export const paretoObjectives = {area:1,powerW:1,setup:-1,setupTns:-1,periodNs:1};
export function paretoComparable(row,other,x,y) {
  return analysisComparison(row.analysis,other.analysis).basis==='matched' &&
    (![x,y].includes('powerW') || powerComparable(row.analysis,other.analysis)) && row.setupBasis===other.setupBasis;
}

export function paretoRows(rows, x = 'area', y = 'setup') {
  if (!paretoObjectives[x] || !paretoObjectives[y] || x === y) return [];
  const points = rows.filter(row=>finite(row[x]) && finite(row[y]));
  return points.filter(row=>!points.some(other=>{
    if (row===other || !paretoComparable(row,other,x,y)) return false;
    const dx = (other[x]-row[x])*paretoObjectives[x], dy = (other[y]-row[y])*paretoObjectives[y];
    return dx<=0 && dy<=0 && (dx<0 || dy<0);
  }));
}

export function optimizationConditions(base,candidate) {
  const before=base?.analysis,after=candidate?.analysis;
  const analysis=analysisComparison(before,after);
  const power=finite(base?.powerW)||finite(candidate?.powerW) ? POWER_ANALYSIS_KEYS : [];
  return {
    differences:[...analysis.differences,...power.filter(key=>before?.[key] && after?.[key] && before[key]!==after[key]).map(key=>({key,baseline:before[key],candidate:after[key]}))],
    missing:[...analysis.missing,...power.filter(key=>!before?.[key]||!after?.[key])],
    matched:analysis.basis==='matched' && !power.some(key=>before?.[key] && after?.[key] && before[key]!==after[key]),
    matchedPower:powerComparable(before,after),
  };
}

export function quoteRecordedArgv(argv, cwd) {
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || /[\u0000\r\n]/.test(arg))) return '';
  const withDirectory = typeof cwd === 'string' && cwd && !/[\u0000\r\n]/.test(cwd);
  if (/^[a-z]:[\\/]|^\\\\/i.test(cwd || '')) {
    const quote = arg => `'${arg.replaceAll("'", "''")}'`;
    return `${withDirectory ? `Set-Location -LiteralPath ${quote(cwd)} -ErrorAction Stop\n` : ''}& ${argv.map(quote).join(' ')}`;
  }
  const quote = arg => `'${arg.replaceAll("'", "'\\''")}'`;
  return `${withDirectory ? `cd -- ${quote(cwd)} && ` : ''}${argv.map(quote).join(' ')}`;
}
