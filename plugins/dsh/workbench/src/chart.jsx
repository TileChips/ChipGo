import React, {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {chartTick} from './chart-spec.mjs';
import {metricUnit} from './format.mjs';
import {lz} from './i18n.js';

export const chartUnitLabel = (label,unit) => metricUnit(unit) ? `${label} (${metricUnit(unit)})` : label;

export function useChartWidth(visible=true) {
  const ref=useRef(null);
  const [width,setWidth]=useState(0);
  useLayoutEffect(()=>{
    const node=ref.current;
    if(!node || !visible)return;
    const measure=()=>setWidth(node.clientWidth);
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(node);
    return ()=>observer.disconnect();
  },[visible]);
  return [ref,width];
}

export function ChartMark({shape,x=0,y=0,r=4,className}) {
  return shape==='pass'
    ? <circle className={className} cx={x} cy={y} r={r}/>
    : <rect className={className} x={x-r} y={y-r} width={r*2} height={r*2}
      transform={shape==='fail' ? `translate(${x} ${y}) scale(.82) rotate(45) translate(${-x} ${-y})` : undefined}/>;
}

export function ChartLegend({items}) {
  return items?.length>0 && <span className="eda-chart-legend" aria-label={lz('图例','Legend')}>
    {items.map(({label,style,shape},index)=><span key={index}>
      <svg width="18" height="12" aria-hidden="true" className={`eda-chart-${style || 'candidate'}`}>
        {shape ? <ChartMark shape={shape} x={9} y={6} r={3.5}/> : <line x1={1} x2={17} y1={6} y2={6}/>}
      </svg>
      {label}
    </span>)}
  </span>;
}

function Tooltip({anchor,tip,id}) {
  const ref=useRef(null);
  useLayoutEffect(()=>{
    const box=ref.current;
    function place() {
      const rect=anchor.getBoundingClientRect();
      box.style.left=Math.max(6,Math.min(rect.left+rect.width/2-box.offsetWidth/2,window.innerWidth-box.offsetWidth-6))+'px';
      const top=rect.top-box.offsetHeight-6;
      box.style.top=Math.max(6,Math.min(top>=6?top:rect.bottom+6,window.innerHeight-box.offsetHeight-6))+'px';
    }
    place();
    window.addEventListener('scroll',place,true);
    window.addEventListener('resize',place);
    return ()=>{window.removeEventListener('scroll',place,true);window.removeEventListener('resize',place);};
  },[anchor,tip]);
  return createPortal(<div className="eda-chart-tooltip" ref={ref} role="tooltip" id={id}>
    <strong>{tip.title}</strong>
    {(tip.lines || []).map((line,index)=><span key={index}>{line}</span>)}
  </div>,document.body);
}

export function ChartHint({tip,children}) {
  const id=useId();
  const [anchor,setAnchor]=useState(null);
  return <div tabIndex={0} onMouseEnter={e=>setAnchor(e.currentTarget)} onMouseLeave={()=>setAnchor(null)}
    onFocus={e=>setAnchor(e.currentTarget)} onBlur={()=>setAnchor(null)}
    onKeyDown={e=>{if(e.key==='Escape')setAnchor(null);}} aria-describedby={anchor?id:undefined}>
    {children}{anchor && <Tooltip anchor={anchor} tip={tip} id={id}/>}
  </div>;
}

export function chartTickInset(axis) {
  return Math.max(40,...axis.ticks.map(tick=>chartTick(tick,axis.unit,axis.step).length*7+11));
}

/**
 * Draw in CSS pixels. Domains and marks use axis display units, such as mW
 * and μm². A categorical X axis supplies [{value,label}] as ticks.
 */
export function Chart({title,legend,xAxis,yAxis,height=184,top=14,insets,references=[],className='',children}) {
  const [ref,width]=useChartWidth();
  const id=useId();
  const [active,setActive]=useState(null);
  const left=insets?.left ?? chartTickInset(yAxis);
  const right=Math.max(left+1,width-(insets?.right ?? 34));
  const bottom=height-(xAxis.label?48:28);
  const x=value=>left+(value-xAxis.low)/(xAxis.high-xAxis.low)*(right-left);
  const y=value=>bottom-(value-yAxis.low)/(yAxis.high-yAxis.low)*(bottom-top);
  const markProps=(tip,onSelect)=>({
    tabIndex:0,
    role:onSelect?'button':'img',
    'aria-label':[tip.title,...(tip.lines || [])].join(', '),
    'data-eda-chart-mark':'',
    onPointerEnter:event=>{if(event.pointerType!=='touch')setActive({anchor:event.currentTarget,tip});},
    onPointerLeave:event=>{if(document.activeElement!==event.currentTarget)setActive(null);},
    onFocus:event=>setActive({anchor:event.currentTarget,tip}),
    onBlur:()=>setActive(null),
    onClick:onSelect,
    onKeyDown:event=>{
      if(event.key==='Escape')setActive(null);
      if(onSelect && (event.key==='Enter'||event.key===' ')){event.preventDefault();onSelect();}
      if(['ArrowRight','ArrowLeft'].includes(event.key)){
        const items=[...ref.current.querySelectorAll('[data-eda-chart-mark]')];
        const index=items.indexOf(event.currentTarget);
        const next=items[index+(event.key==='ArrowRight'?1:-1)];
        if(next){event.preventDefault();next.focus();}
      }
    },
  });
  useEffect(()=>{
    if (active && !active.anchor.isConnected) setActive(null);
  },[active,xAxis,yAxis]);
  return <figure ref={ref} className={`eda-chart ${className}`} data-eda-chart>
    <figcaption><strong>{title}</strong><ChartLegend items={legend}/></figcaption>
    {width>0 && <svg width="100%" height={height} role="group" aria-label={title} className="eda-chart-svg">
      <defs><clipPath id={id}><rect x={left} y={top} width={right-left} height={bottom-top}/></clipPath></defs>
      <g clipPath={`url(#${id})`}>
        {references.filter(ref=>ref.bad).map(ref=>{
          const horizontal=ref.axis!=='x';
          const edge=(horizontal?y:x)(ref.value);
          const low=ref.bad==='below';
          return horizontal
            ? <rect className="eda-chart-bad-zone" key={ref.value+'y'} x={left} y={low?edge:top} width={right-left} height={low?bottom-edge:edge-top}/>
            : <rect className="eda-chart-bad-zone" key={ref.value+'x'} x={low?left:edge} y={top} width={low?edge-left:right-edge} height={bottom-top}/>;
        })}
      </g>
      {yAxis.ticks.map(tick=><g key={tick} data-eda-chart-y-tick>
        <line className="eda-chart-rule" x1={left} x2={right} y1={y(tick)} y2={y(tick)}/>
        <text className="eda-chart-tick" x={left-7} y={y(tick)+4} textAnchor="end">{chartTick(tick,yAxis.unit,yAxis.step)}</text>
      </g>)}
      {xAxis.ticks.map(({value,label})=><g key={value} data-eda-chart-x-tick>
        <line className="eda-chart-rule" x1={x(value)} x2={x(value)} y1={top} y2={bottom}/>
        <text className="eda-chart-tick" x={x(value)} y={bottom+16} textAnchor="middle">
          {label ?? chartTick(value,xAxis.unit,xAxis.step)}
        </text>
      </g>)}
      <line className="eda-chart-frame" x1={left} x2={right} y1={bottom} y2={bottom}/>
      <line className="eda-chart-frame" x1={left} x2={left} y1={top} y2={bottom}/>
      {references.map(ref=>{
        const isX=ref.axis==='x';
        const at=(isX?x:y)(ref.value);
        const labelToLeft=isX && at>right-94;
        return <g key={ref.axis+':'+ref.value} data-eda-chart-reference={ref.value}>
          <line className="eda-chart-reference" x1={isX?at:left} x2={isX?at:right} y1={isX?top:at} y2={isX?bottom:at}/>
          {ref.label && <text className="eda-chart-reference-label" x={isX?at+(labelToLeft?-4:4):left+5}
            textAnchor={labelToLeft?'end':'start'} y={isX?top+11:at-5}>{ref.label}</text>}
        </g>;
      })}
      {children({x,y,left,right,top,bottom,markProps,clip:`url(#${id})`})}
      {xAxis.label && <text className="eda-chart-axis-title" x={(left+right)/2} y={height-5} textAnchor="middle">{xAxis.label}</text>}
    </svg>}
    {active && <Tooltip anchor={active.anchor} tip={active.tip} id={id+'-tooltip'}/>}
  </figure>;
}
