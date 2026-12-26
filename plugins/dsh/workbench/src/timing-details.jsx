import React from 'react';
import {DetailButton, closeWorkbenchDetail} from './details.jsx';
import {fmtByUnit, fmtMetric, fmtNs} from './format.mjs';
import {lz} from './i18n.js';
import {ColumnLabel, TableRegion} from './surfaces.jsx';
import {Chart, chartUnitLabel} from './chart.jsx';
import {chartScale, chartTick, slackBins} from './chart-spec.mjs';

const measured = value => fmtMetric(value,'ns',{withUnit:false});

export function TimingPathDetail({row,id,title = lz('展开时序路径','Expand timing path'),onOpenReport}) {
  const trace=row.trace;
  return <DetailButton id={id} dialogClassName="eda-timing-dialog" title={title}>
    <p className="eda-path-names">{row.startpoint || '—'} → {row.endpoint || '—'}</p>
    <div className="eda-row">{[row.group,row.corner,fmtNs(row.slack)].map((value,index)=>value && <span className="eda-meta-pill" key={index}>{value}</span>)}</div>
    {!!trace?.stages?.length && <><dl className="eda-defs eda-timing-summary">
      <div><dt>{lz('组合逻辑级数','Combinational depth')}</dt><dd>{trace.depth??'—'}</dd></div>
      <div><dt>{lz('发射时钟延迟 (ns)','Launch clock latency (ns)')}</dt><dd>{measured(trace.launchClock.latency)}{trace.launchClock.name && <> ({trace.launchClock.name})</>}</dd></div>
      <div><dt>{lz('捕获时钟延迟 (ns)','Capture clock latency (ns)')}</dt><dd>{measured(trace.captureClock.latency)}{trace.captureClock.name && <> ({trace.captureClock.name})</>}</dd></div>
      <div><dt>{lz('捕获 − 发射时钟偏斜 (ns)','Capture − launch skew (ns)')}</dt><dd>{measured(trace.skew)}</dd></div>
    </dl>
    <TableRegion label={lz('逐级时序','Timing stages')}>
      <table className="eda-table" data-eda-timing-trace>
        <thead><tr><th>{lz('引脚 / 单元','Pin / cell')}</th><th>{lz('网络','Net')}</th><th className="is-num"><ColumnLabel unit="ns">{lz('单元延迟','Cell delay')}</ColumnLabel></th><th className="is-num"><ColumnLabel unit="ns">{lz('网络延迟','Net delay')}</ColumnLabel></th><th className="is-num">{lz('扇出','Fanout')}</th><th className="is-num">{lz('电容（报告单位）','Capacitance (report unit)')}</th><th className="is-num"><ColumnLabel unit="ns">{lz('转换时间','Transition')}</ColumnLabel></th><th className="is-num"><ColumnLabel unit="ns">{lz('到达','Arrival')}</ColumnLabel></th></tr></thead>
        <tbody>{trace.stages.map((stage,index)=><tr key={index}><th scope="row">{stage.point}{stage.cell && <small> {stage.cell}</small>}</th>
          <td>{stage.net??'—'}</td><td className="is-num">{measured(stage.kind==='cell'?stage.delay:null)}</td>
          <td className="is-num">{measured(stage.kind==='net'?stage.delay:null)}</td><td className="is-num">{stage.fanout??'—'}</td><td className="is-num">{measured(stage.cap)}</td><td className="is-num">{measured(stage.slew)}</td><td className="is-num">{measured(stage.time)}</td></tr>)}</tbody>
      </table>
    </TableRegion>
    {trace.stageCount>trace.stages.length && <p>{lz('其余节点见原始报告。','See the original report for the remaining points.')}</p>}</>}
    {onOpenReport && row.reportPath && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>{closeWorkbenchDetail();onOpenReport(row.reportPath);}}>{lz('查看报告','View report')}</button>}
  </DetailButton>;
}

export function SlackHistogram({paths,samples}) {
  const values=(samples?.length?samples:paths.map(row=>row.slack)).filter(Number.isFinite);
  if (!values.length) return <p className="eda-chart-empty">{lz('暂无 Slack 样本','No slack samples yet')}</p>;
  const {bins,scale}=slackBins(values);
  const pad=(scale.high-scale.low)*.05;
  const xAxis={...scale,low:scale.low-pad,high:scale.high+pad,unit:'ns',label:chartUnitLabel('Slack','ns'),
    ticks:scale.ticks.map(value=>({value}))};
  const yAxis={...chartScale([0,...bins.map(bin=>bin.count)],{integer:true,padding:0}),unit:'count'};
  const title=samples?.length?lz('STA 端点 Slack 分布','STA endpoint slack distribution')
    : lz('已报告路径的 Slack 分布','Reported path slack distribution');
  const noun=samples?.length?lz('样本','Samples'):lz('路径','Paths');
  return <div data-eda-slack-histogram>
    <Chart className="eda-slack-histogram" title={title} xAxis={xAxis} yAxis={yAxis} height={220}
      references={[{axis:'x',value:0,bad:'below'}]}>
      {({x,y,markProps})=>bins.map(({low,high,count})=>{
        const left=x(low),right=x(high),top=y(count),bottom=y(0);
        const tip={title:chartTick(low,'ns',scale.step)+' – '+chartTick(high,'ns',scale.step)+' ns',
          lines:[noun+' '+fmtByUnit(count,'count')]};
        return <g key={low} className={high<=0?'eda-chart-violation':'eda-chart-candidate'}
          data-eda-slack-bin={count} {...markProps(tip)}>
          <rect className="eda-chart-mark" x={left+2} y={top} width={Math.max(1,right-left-4)} height={Math.max(1,bottom-top)}/>
          <rect className="eda-chart-hit" x={left} y={Math.min(top,bottom-12)} width={right-left} height={Math.max(12,bottom-top)}/>
          <text className="eda-chart-tick" x={(left+right)/2} y={top-4} textAnchor="middle">{count}</text>
        </g>;
      })}
    </Chart>
  </div>;
}
