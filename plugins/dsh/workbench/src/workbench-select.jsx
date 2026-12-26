import React, {useEffect, useId, useRef, useState} from 'react';
import {IconCheck, IconChevronDown} from './icons.jsx';

const controls=new Map();
let active=null;
const visible=entry=>entry?.node.current?.getClientRects().length>0;
export const selectSnapshot=()=>active?{control:active,value:controls.get(active)?.value(),options:controls.get(active)?.options()||[]}:null;
export function closeWorkbenchSelect(){if(active)controls.get(active)?.close();active=null;}
export function openWorkbenchSelect(id){
  const entry=controls.get(id);
  if(!visible(entry) || entry.disabled())throw Error('Selection control is not available in the selected page');
  closeWorkbenchSelect();active=id;entry.open();return selectSnapshot();
}
export function chooseWorkbenchOption(id,value){
  const entry=controls.get(id);
  if(!visible(entry) || entry.disabled())throw Error('Selection control is not available in the selected page');
  return entry.choose(value);
}

/** Shared rounded listbox for surface navigation, runs and workbench filters. */
export function WorkbenchSelect({id,label,value,placeholder='',options,onChange,className='',triggerIcon,disabled=false}){
  const [open,setOpen]=useState(false),[placement,setPlacement]=useState({});
  const root=useRef(null),trigger=useRef(null),menu=useRef(null),callbacks=useRef(null);
  const menuId=useId();
  const selected=options.find(option=>option.id===value);
  const close=()=>{if(menu.current?.contains(document.activeElement))trigger.current?.focus({preventScroll:true});setOpen(false);if(active===id)active=null;};
  const choose=next=>{
    if(disabled || !options.some(option=>option.id===next&&!option.disabled))throw Error('Option is not available in this selection control');
    onChange(next);close();trigger.current?.focus();return {control:id,value:next};
  };
  callbacks.current={close,choose,value,options,disabled,open:()=>setOpen(true)};
  useEffect(()=>{
    const entry={node:root,disabled:()=>callbacks.current.disabled,value:()=>callbacks.current.value,options:()=>callbacks.current.options.map(({id,label,disabled})=>({id,label,...(disabled?{disabled}: {})})),close:()=>callbacks.current.close(),open:()=>callbacks.current.open(),choose:next=>callbacks.current.choose(next)};
    controls.set(id,entry);
    return ()=>{if(controls.get(id)===entry)controls.delete(id);if(active===id)active=null;};
  },[id]);
  useEffect(()=>{
    if(disabled && open)close();
  },[disabled,open]);
  useEffect(()=>{
    if(!open)return;
    const place=()=>{
      if(!trigger.current?.getClientRects().length){close();return;}
      const box=trigger.current.getBoundingClientRect();
      const pane=root.current.closest('[data-eda-file-sidebar], [data-eda-workbench-scroll], [data-eda-workspace-island], [data-eda-workbench]')?.getBoundingClientRect();
      const bottom=Math.min(innerHeight,pane?.bottom??innerHeight)-8,top=Math.max(0,pane?.top??0)+8;
      const below=bottom-box.bottom-6,above=box.top-top-6;
      const upwards=below<Math.min(240,options.length*(id==='run'?64:38)+12)&&above>below;
      setPlacement({top:upwards?'auto':'calc(100% + 6px)',bottom:upwards?'calc(100% + 6px)':'auto',maxHeight:Math.max(48,Math.min(300,upwards?above:below))});
    };
    const outside=event=>{if(!root.current?.contains(event.target))close();};
    trigger.current?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    place();document.addEventListener('pointerdown',outside);document.addEventListener('scroll',place,true);window.addEventListener('resize',place);
    const frame=requestAnimationFrame(()=>{
      const selected=menu.current?.querySelector('[role=option][aria-selected=true]:not(:disabled)');
      const target=selected||menu.current?.querySelector('[role=option]:not(:disabled)')||menu.current;
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:'nearest',inline:'nearest'});
    });
    return ()=>{cancelAnimationFrame(frame);document.removeEventListener('pointerdown',outside);document.removeEventListener('scroll',place,true);window.removeEventListener('resize',place);};
  },[open,options.length,value]);
  const keys=event=>{
    if(disabled || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey)return;
    if(event.key==='Escape' && open){event.preventDefault();event.stopPropagation();close();trigger.current?.focus();return;}
    if(event.key==='Tab' && open){close();return;}
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    event.preventDefault();
    if(!open){openWorkbenchSelect(id);return;}
    const nodes=[...(menu.current?.querySelectorAll('[role=option]:not(:disabled)')||[])];
    if(!nodes.length)return;
    const at=nodes.indexOf(document.activeElement);
    const next=event.key==='Home'?0:event.key==='End'?nodes.length-1:(at+(event.key==='ArrowUp'?-1:1)+nodes.length)%nodes.length;
    nodes[next].focus();
  };
  return <div className={`eda-context-select ${className}`} ref={root} data-eda-select={id} onKeyDown={keys}>
    <button ref={trigger} type="button" disabled={disabled} className="eda-context-select-trigger" aria-label={label} aria-haspopup="listbox" aria-controls={menuId} aria-expanded={open} onClick={()=>open?close():openWorkbenchSelect(id)}>
      <span title={selected?.label||placeholder}>{triggerIcon}{selected?.shortLabel||selected?.label||placeholder}</span><IconChevronDown size={16} className="eda-context-select-chevron"/>
    </button>
    {open&&<div ref={menu} id={menuId} className="eda-context-select-menu" role="listbox" tabIndex={-1} aria-label={label} style={placement}>
      {options.length?options.map(option=><button key={option.id} type="button" role="option" tabIndex={-1} disabled={option.disabled} aria-selected={option.id===value} className="eda-context-select-option" onClick={()=>choose(option.id)}><span title={option.label}>{option.shortLabel||option.label}{option.meta && <small>{option.meta}</small>}</span>{option.id===value&&<IconCheck size={14} className="eda-context-select-check"/>}</button>):<div className="eda-context-select-empty">{placeholder}</div>}
    </div>}
  </div>;
}
