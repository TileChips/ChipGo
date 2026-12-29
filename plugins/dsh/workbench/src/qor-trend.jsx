import React from 'react';
import {Chart, ChartLegend, chartTickInset, chartUnitLabel} from './chart.jsx';
import {chartScale} from './chart-spec.mjs';
import {fmtByUnit} from './format.mjs';
import {flowStages} from './flow-stages.mjs';
import {lz} from './i18n.js';

const categorical={low:-.28,high:flowStages.length-1+.28,ticks:flowStages.map(({short},value)=>({value,label:short}))};
const attempt = row => row?.n!=null ? lz('尝试 #'+row.n,'Attempt #'+row.n) : row?.title || lz('运行','Run');

function trendData({metrics,title,unit,reference,legend},baseline,candidate) {
  const series=[{row:candidate,tone:'candidate'},{row:baseline,tone:'baseline'}].filter(({row})=>row).flatMap(({row,tone})=>metrics.map(([key,label],variant)=>({
    row,tone,variant,key,label,values:flowStages.map(({key:stage})=>row.optimization?.stages?.[stage]?.metrics?.[key]?.value),
  }))).filter(row=>row.values.some(Number.isFinite)).map(row=>{
    const last=row.values.findLastIndex(Number.isFinite);
    return {...row,last,readout:fmtByUnit(row.values[last],unit,{withUnit:false})};
  });
  const yAxis={...chartScale([...series.flatMap(row=>row.values),reference?.value],{integer:unit==='count'||unit==='um2'}),unit};
  return {title,unit,reference,legend,series,yAxis};
}

function Trend({title,unit,reference,legend,series,yAxis,insets}) {
  if(!series.length)return <p className="eda-chart-empty">{title} · {lz('暂无阶段数据','No stage data')}</p>;
  return <Chart className="eda-qor-trend" title={chartUnitLabel(title,unit)} xAxis={categorical} yAxis={yAxis}
    insets={insets} legend={legend} references={reference?[reference]:[]}>
    {({x,y,top,bottom,markProps})=>{
      const endpoints=series.map(row=>({...row,at:y(row.values[row.last])})).sort((a,b)=>a.at-b.at);
      const spacing=16;
      endpoints.forEach((entry,index)=>{
        entry.labelY=Math.max(top+5,entry.at,index ? endpoints[index-1].labelY+spacing : 0);
      });
      for(let i=endpoints.length-1;i>=0;i--)endpoints[i].labelY=Math.min(endpoints[i].labelY,(endpoints[i+1]?.labelY ?? bottom+spacing)-spacing);
      return endpoints.map(({row,tone,variant,key,label,values,last,readout,labelY})=><g key={tone+key}
        className={'eda-chart-'+tone+(variant?' eda-chart-variant':'')}>
        {values.map((value,index)=>Number.isFinite(value) && <React.Fragment key={index}>
          {Number.isFinite(values[index-1]) && <line className="eda-chart-series-line" x1={x(index-1)} y1={y(values[index-1])} x2={x(index)} y2={y(value)}/>}
          <circle className="eda-chart-mark" cx={x(index)} cy={y(value)} r={variant?3:4}
            {...markProps({title:attempt(row)+' · '+flowStages[index].label,lines:[label+' '+fmtByUnit(value,unit)]})}/>
        </React.Fragment>)}
        <text className="eda-chart-point-label" x={x(last)+8} y={labelY+4}>{readout}</text>
      </g>);
    }}
  </Chart>;
}

export function QorTrendLegend({baseline,candidate}) {
  const secondary=['hold_wns','hold_tns','klayout_drc_violations'].some(metric=>[baseline,candidate].some(row=>
    flowStages.some(({key})=>Number.isFinite(row?.optimization?.stages?.[key]?.metrics?.[metric]?.value))));
  return <ChartLegend items={[
    {label:lz('候选','Candidate')+' '+attempt(candidate),style:'candidate'},
    ...(baseline?[{label:lz('基线','Baseline')+' '+attempt(baseline),style:'baseline'}]:[]),
    ...(secondary?[{label:lz('空心点为 Hold 或版图 DRC','Hollow: Hold or layout DRC'),style:'candidate eda-chart-variant',shape:'pass'}]:[]),
  ]}/>;
}

export function QorTrends({baseline,candidate,areaLimit}) {
  const zero={axis:'y',value:0,bad:'below'};
  const area=lz('实例面积','Instance area');
  const series=[
    {title:'WNS',unit:'ns',metrics:[['setup_wns','Setup WNS'],['hold_wns','Hold WNS']],reference:zero},
    {title:'TNS',unit:'ns',metrics:[['setup_tns','Setup TNS'],['hold_tns','Hold TNS']],reference:zero},
    {title:area,unit:'um2',metrics:[['area',area]],
      reference:Number.isFinite(areaLimit) ? {axis:'y',value:areaLimit,bad:'above'} : null,
      legend:Number.isFinite(areaLimit) ? [{style:'baseline',label:lz('上限','Limit')+' '+fmtByUnit(areaLimit,'um2',{withUnit:false})}] : null},
    {title:'DRC',unit:'count',metrics:[['routing_drc_errors',lz('布线 DRC','Routing DRC')],['klayout_drc_violations',lz('版图 DRC','Layout DRC')]],reference:{axis:'y',value:0,bad:'above'}},
  ].map(item=>trendData(item,baseline,candidate));
  // All four plots share the same stage columns, including when one metric has long labels.
  const insets={
    left:Math.max(...series.map(item=>chartTickInset(item.yAxis))),
    right:Math.max(48,...series.flatMap(item=>item.series.map(row=>row.readout.length*7+10))),
  };
  return <div className="eda-qor-trends" aria-label={lz('阶段趋势','Stage trends')}>
    {series.map(item=><Trend key={item.title} {...item} insets={insets}/>)}
  </div>;
}
