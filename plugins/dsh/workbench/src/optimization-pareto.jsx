import React, {useState} from 'react';
import {Card} from './panels/card.jsx';
import {IconTrend} from './icons.jsx';
import {finite, fmtByUnit, metricDisplayValue, statusBadgeLabel} from './format.mjs';
import {lz} from './i18n.js';
import {WorkbenchSelect} from './workbench-select.jsx';
import {Chart, ChartLegend, ChartMark, chartUnitLabel} from './chart.jsx';
import {chartScale, chartStatus} from './chart-spec.mjs';
import {paretoAxes, paretoComparable, paretoRows} from './optimization-model.mjs';

const units = {area:'um2',powerW:'W',setup:'ns',setupTns:'ns',utilization:'percent',periodNs:'ns'};
const display=(row,key)=>key==='utilization' ? row[key]*100 : metricDisplayValue(row[key],units[key]);

function stepPath(points,sx,sy) {
  const ordered=points.toSorted((a,b)=>a.x-b.x||a.y-b.y);
  return ordered.map((point,index)=>index===0 ? 'M '+sx(point.x)+' '+sy(point.y)
    : 'H '+sx(point.x)+' V '+sy(point.y)).join(' ');
}

function positionPoints(points, selected, {x, y, left, right, top, bottom}) {
  const marks=points.map(point=>{
    const {group,row}=point;
    const offset=group.length===1 ? 0 : (group.indexOf(point)/(group.length-1)-.5)*20;
    return {point,px:x(point.x)+offset,py:y(point.y)-offset,active:selected.includes(row.id)};
  });
  const occupied=marks.map(({px,py})=>({x:px-8,y:py-8,w:16,h:16}));
  // Prefer selected attempts. If all four positions are occupied, leave the label to the tooltip.
  for(const mark of marks.toSorted((a,b)=>Number(b.active)-Number(a.active))){
    if(mark.point.row.n==null)continue;
    const w=(String(mark.point.row.n).length+1)*7+4;
    for(const [dx,dy] of [[10,-18],[10,4],[-10-w,-18],[-10-w,4]]){
      const x=mark.px+dx,y=mark.py+dy;
      if(x<left || x+w>right || y<top || y+14>bottom)continue;
      if(occupied.some(rect=>x<rect.x+rect.w && x+w>rect.x && y<rect.y+rect.h && y+14>rect.y))continue;
      occupied.push({x,y,w,h:14});
      mark.label={x,y:y+11};
      break;
    }
  }
  return marks;
}

export function Pareto({rows,selected,toggle,rowLabel,stateText,targets}) {
  const [x,setX]=useState('area'),[y,setY]=useState('setup');
  const labels={area:lz('实例面积','Instance area'),powerW:lz('功耗','Power'),setup:'Setup WNS',setupTns:'Setup TNS',
    utilization:lz('核心利用率','Core utilization'),periodNs:lz('等效周期','Achievable period')};
  const axisLabel=key=>chartUnitLabel(labels[key],units[key]);
  const options=omit=>paretoAxes.filter(id=>id!==omit).map(id=>({id,label:axisLabel(id)}));
  const points=rows.filter(row=>finite(row[x]) && finite(row[y])).map(row=>({row,x:display(row,x),y:display(row,y)}));
  const frontier=new Set(paretoRows(points.map(point=>point.row),x,y).map(row=>row.id));
  const fronts=[];
  for(const point of points.filter(point=>frontier.has(point.row.id))) {
    const group=fronts.find(group=>paretoComparable(group[0].row,point.row,x,y));
    if(group)group.push(point);
    else fronts.push([point]);
  }
  const hasFront=fronts.some(group=>group.length>1);
  const bound=(key,axis)=>{
    if(['setup','setupTns'].includes(key))return {axis,value:0,bad:'below'};
    if(!finite(targets?.[key]))return null;
    return {axis,value:metricDisplayValue(targets[key],units[key]),bad:'above',
      label:lz('上限','Limit')+' '+fmtByUnit(targets[key],units[key],{withUnit:false})};
  };
  const xBound=bound(x,'x'),yBound=bound(y,'y');
  const axis=(key,coord,reference)=>({...chartScale([...points.map(point=>point[coord]),reference?.value],
    {integer:key==='area'}),unit:units[key]});
  const xDomain=axis(x,'x',xBound), yAxis=axis(y,'y',yBound);
  const xAxis={...xDomain,label:axisLabel(x),ticks:xDomain.ticks.map(value=>({value}))};
  const duplicates=new Map();
  for (const point of points) {
    const key=JSON.stringify([point.x,point.y]);
    if(!duplicates.has(key))duplicates.set(key,[]);
    duplicates.get(key).push(point);
    point.group=duplicates.get(key);
  }
  const legend=[
    {shape:'pass',label:statusBadgeLabel('pass')},
    {shape:'fail',label:statusBadgeLabel('fail')},
    {shape:'pending',label:lz('待验收','Pending acceptance')},
    ...(hasFront?[{style:'frontier',label:lz('Pareto 前沿','Pareto frontier')}]:[]),
  ];
  return <Card className="eda-opt-section" title={lz('Pareto 散点图','Pareto scatter plot')} icon={IconTrend} data-eda-opt-pareto
    legend={points.length>0?<ChartLegend items={legend}/>:null}>
    <div className="eda-opt-axis-controls">
      <div><span>{lz('横轴','X axis')}</span><WorkbenchSelect id="paretoX" label={lz('横轴指标','X-axis metric')} value={x} options={options(y)} onChange={setX}/></div>
      <div><span>{lz('纵轴','Y axis')}</span><WorkbenchSelect id="paretoY" label={lz('纵轴指标','Y-axis metric')} value={y} options={options(x)} onChange={setY}/></div>
    </div>
    {!points.length ? <p className="eda-chart-empty">{lz('当前没有同时记录这两个指标的尝试。','No attempt has measurements for both selected axes.')}</p> : <>
      <Chart title={axisLabel(y)} xAxis={xAxis} yAxis={yAxis} height={290} references={[xBound,yBound].filter(Boolean)} className="eda-opt-plot">
        {plot=><>
          <g clipPath={plot.clip} className="eda-chart-frontier">{fronts.filter(group=>group.length>1).map(group=><path
            key={group[0].row.id} className="eda-chart-series-line" d={stepPath(group,plot.x,plot.y)}/>)}</g>
          {positionPoints(points,selected,plot).map(({point,px,py,label,active})=>{
            const {row}=point;
            const state=chartStatus(row.verdictPassed,row.state);
            const bad=[xBound,yBound].some(ref=>ref && (ref.bad==='above'
              ? point[ref.axis]>ref.value : point[ref.axis]<ref.value));
            const tip={title:rowLabel(row),lines:[stateText(row),...paretoAxes.filter(key=>finite(row[key])).map(key=>
              labels[key]+' '+fmtByUnit(display(row,key),units[key],{display:true}))]};
            const radius=active?5.5:4.5;
            return <g key={row.id} className={'eda-opt-point eda-chart-'+(bad?'violation':'candidate')}
              data-shape={{pass:'circle',fail:'diamond',pending:'square'}[state]}
              data-frontier={frontier.has(row.id)?'':undefined}
              aria-pressed={active} {...plot.markProps(tip,()=>toggle(row.id))}>
              <circle className="eda-chart-hit" cx={px} cy={py} r="12"/>
              {active && <circle className="eda-chart-selection-ring" cx={px} cy={py} r="8"/>}
              <ChartMark shape={state} x={px} y={py} r={radius} className="eda-chart-mark"/>
              {label && <text className="eda-opt-point-label eda-chart-point-label" {...label}>#{row.n}</text>}
            </g>;
          })}
        </>}
      </Chart>
      {points.length!==rows.length && <small>{lz('有 '+(rows.length-points.length)+' 条尝试缺少所选指标',(rows.length-points.length)+' attempts lack the selected measurements')}</small>}
    </>}
  </Card>;
}
