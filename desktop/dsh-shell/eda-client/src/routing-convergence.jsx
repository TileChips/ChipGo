import React from 'react';
import {Chart, ChartMark} from './chart.jsx';
import {chartScale} from './chart-spec.mjs';
import {fmtByUnit} from './format.mjs';
import {lz} from './i18n.js';

const formatCount = value => fmtByUnit(value, 'count', {withUnit: false});
const totalOverflowLabel = () => lz('最终总溢出量', 'Final total overflow');

function ConvergenceScatter({phase, metric, samples}) {
  const stage = phase === 'detailed' ? lz('详细布线', 'Detailed routing') : lz('全局布线', 'Global routing');
  const measure = {
    drc: lz('布线违例数', 'Routing violations'),
    reportedOverflow: lz('报告标记溢出量', 'Reported marker overflow'),
    totalOverflow: totalOverflowLabel(),
  }[metric];
  const byIteration = samples.every(({iteration}, index) => Number.isInteger(iteration) &&
    (index === 0 || iteration > samples[index - 1].iteration));
  const positions = samples.map(({iteration}, index) => byIteration ? iteration : index + 1);
  const xScale = chartScale(positions, {integer: true});
  const yScale = chartScale([0, ...samples.map(sample => sample.value)], {integer: true});
  const iterationLabel = lz('迭代轮次', 'Iteration');
  const sampleLabel = lz('采样序号', 'Sample');
  return <Chart title={`${stage} / ${measure}`} height={206}
    xAxis={{...xScale, unit: 'count', label: byIteration ? iterationLabel : sampleLabel,
      ticks: xScale.ticks.filter(value => value >= (byIteration ? 0 : 1)).map(value => ({value}))}}
    yAxis={{...yScale, unit: 'count'}} references={[{axis: 'y', value: 0}]}>
    {({x, y, markProps}) => samples.map(({iteration, value}, index) => {
      const cx = x(positions[index]);
      const cy = y(value);
      const tip = {title: `${stage} / ${byIteration ? iterationLabel : sampleLabel} ${formatCount(positions[index])}`,
        lines: [`${measure} ${formatCount(value)}`, ...(!byIteration && iteration != null ? [`${iterationLabel} ${formatCount(iteration)}`] : [])]};
      return <g className="eda-chart-candidate" key={positions[index]} {...markProps(tip)}>
        <circle className="eda-chart-hit" cx={cx} cy={cy} r={9}/>
        <ChartMark shape="pass" className="eda-chart-mark" x={cx} y={cy} r={4}/>
      </g>;
    })}
  </Chart>;
}

export function RoutingConvergence({phase, series}) {
  const final = series.find(entry => entry.metric === 'totalOverflow');
  const summary = series.length > 1 && final?.samples.length === 1 ? final.samples[0].value : null;
  const charts = summary === null ? series : series.filter(entry => entry !== final);
  return <div className="eda-routing-convergence" data-eda-routing-convergence={phase}>
    {charts.map(entry => <ConvergenceScatter key={entry.metric} {...entry} phase={phase}/>)}
    {summary !== null && <div className="eda-routing-convergence-summary">
      {totalOverflowLabel()} <strong>{formatCount(summary)}</strong>
    </div>}
  </div>;
}
