import React from 'react';
import {finite, fmt, fmtArea, fmtDuration, fmtMetric, fmtNs, fmtPower, physicalViolationCount, requirementSummary} from './format.mjs';
import {lz, tr} from './i18n.js';
import {IconOverview} from './icons.jsx';
import {Card} from './panels/card.jsx';

function MetricList({title, rows}) {
  return <section className="eda-data-surface eda-overview-metric-group">
    <h3>{title}</h3>
    <dl>
      {rows.map(([id, label, value]) => <div key={id} data-eda-overview-metric={id}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}
    </dl>
  </section>;
}

export function OverviewMetrics({run, task}) {
  const metrics = run.metrics ?? {};
  const physical = run.overviewMetrics ?? {};
  const power = run.power;
  const corners = power?.corners ?? [];
  const powerCorner = corners.find(corner => corner.corner === (power?.totalCorner ?? power?.corner))
    ?? (corners.length === 1 ? corners[0] : null);
  const dynamicW = finite(powerCorner?.internalW) && finite(powerCorner?.switchingW)
    ? powerCorner.internalW + powerCorner.switchingW : null;
  const period = requirementSummary(task)?.period ?? run.externalVerdict?.clockNs ?? metrics.clockPeriod;
  const sizingTimingPower = [
    ['core-area', lz('核心面积', 'Core area'), fmtArea(physical.coreAreaUm2)],
    ['standard-cells', lz('标准单元数量', 'Standard cell count'), fmt(physical.standardCellCount, 0)],
    ['utilization', lz('核心利用率', 'Core utilization'), fmtMetric(finite(physical.coreUtilization) ? physical.coreUtilization * 100 : null,'percent')],
    ['setup', tr('mission.kpi.setupLabel', 'Setup slack'), fmtNs(metrics.setup)],
    ['hold', tr('mission.kpi.holdLabel', 'Hold slack'), fmtNs(metrics.hold)],
    ['period', tr('mission.kpi.periodLabel', 'Target period'), fmtNs(period)],
    ['fmax', lz('布线后最大频率', 'Post-route maximum frequency'), fmtMetric(physical.fmaxHz,'Hz')],
    ['power', tr('mission.kpi.powerLabel', 'Power'), fmtPower(power?.totalW)],
    ['dynamic-power', lz('动态功耗', 'Dynamic power'), fmtPower(dynamicW)],
  ];
  const usage = run.tokenUsage;
  const elapsed = run.summary?.seconds ?? (Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000;
  const implementationAndRun = [
    ['violations', tr('mission.kpi.physicalLabel', 'Physical violations'), fmt(physicalViolationCount(run), 0)],
    ['hpwl', lz('详细布局后 HPWL', 'HPWL after detailed placement'), fmtMetric(physical.hpwlUm,'um')],
    ['routed-wirelength', lz('详细布线总线长', 'Detailed routing wirelength'), fmtMetric(physical.routedWirelengthUm,'um')],
    ['routing-usage', lz('全局布线资源使用率', 'Global routing resource usage'), fmtMetric(physical.routingUsagePct,'percent')],
    ['routing-overflow', lz('全局布线总溢出', 'Global routing overflow'), fmt(physical.routingOverflow, 0)],
    ['tokens', lz('Token 消耗', 'Token usage'), finite(usage?.total) ? `${usage.partial ? '≥ ' : ''}${fmt(usage.total, 0)}` : '—'],
    ['model-calls', lz('模型调用次数', 'Model calls'), fmt(run.modelCalls, 0)],
    ['elapsed', lz('运行耗时', 'Run elapsed time'), fmtDuration(elapsed)],
    ['attempts', lz('实现尝试次数', 'Implementation attempts'), fmt(run.attempts, 0)],
  ];
  return <Card title={lz('后端与智能体指标', 'Backend and agent metrics')} icon={IconOverview} data-eda-overview-metrics>
    <div className="eda-overview-metric-groups">
      <MetricList title={lz('面积、时序与功耗', 'Area, timing and power')} rows={sizingTimingPower}/>
      <MetricList title={lz('布局布线与运行', 'Placement, routing and run')} rows={implementationAndRun}/>
    </div>
  </Card>;
}
