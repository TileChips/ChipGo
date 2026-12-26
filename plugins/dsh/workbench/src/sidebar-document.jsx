import React, {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {MarkdownText} from '@deepseek-ai/dsh-client-ui-primitives';
import {desktopBridge} from './bridge.js';
import {lz} from './i18n.js';
import {WorkbenchSelect} from './workbench-select.jsx';

export function documentFormat(file) {
  if(!file || file.kind==='diff')return null;
  if(file.kind==='manual')return file.format;
  if(file.encoded && /\.pdf$/i.test(file.path))return 'pdf';
  return /\.(md|markdown)$/i.test(file.path)?'markdown':null;
}

function Markdown({text}) {
  return <div className="eda-sidebar-markdown" data-eda-render="markdown"><MarkdownText text={text}
    labels={{code:{copyLabel:lz('复制','Copy'),copiedLabel:lz('已复制','Copied')},footnotes:lz('脚注','Footnotes')}}/></div>;
}

function PdfPages({encoded,title,page=1}) {
  const [url,setUrl]=useState(null);
  useEffect(()=>{
    const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    const next=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
    setUrl(next);
    return ()=>URL.revokeObjectURL(next);
  },[encoded]);
  return url && <iframe className="eda-sidebar-pdf" data-eda-render="pdf" title={title} src={url+'#page='+page+'&navpanes=0&view=FitH'}/>;
}

function useDocumentData(load,deps,{keepContent=false}={}) {
  const [result,setResult]=useState({});
  useEffect(()=>{
    let current=true;
    setResult(previous=>keepContent?{data:previous.data,loading:true}:{});
    load().then(data=>{if(current)setResult({data});},e=>{if(current)setResult({error:e.message});});
    return ()=>{current=false;};
  },deps);
  return result;
}

function loadOriginal(file) {
  return file.manualId?desktopBridge().manualLibrary({action:'original',id:file.manualId}):Promise.resolve(file);
}

function OriginalDocument({file,format,title,commands,active}) {
  const {data,error}=useDocumentData(()=>loadOriginal(file),[file.manualId,file.text,file.encoded]);
  const scroll=useRef(null);
  const [page,setPage]=useState(file.view?.page||1);
  useLayoutEffect(()=>{
    if(!commands || !active)return;
    commands.current=args=>{
      if(args.action==='state')return {format,page:format==='pdf'?page:null,ready:!!data};
      if(args.action==='document-page' && format==='pdf'){setPage(args.page);return {page:args.page};}
      if(args.action==='document-scroll' && scroll.current){
        scroll.current.scrollTo({top:args.top,behavior:'instant'});
        return {top:scroll.current.scrollTop};
      }
      throw Error(lz('该文档不支持此操作','This document does not support that operation'));
    };
    return ()=>{commands.current=null;};
  });
  useEffect(()=>{
    const pane=scroll.current;
    if(!pane || !data || !file.view?.jump)return;
    const heading=[...pane.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(node=>node.textContent===file.view.heading);
    if(heading)pane.scrollTop+=heading.getBoundingClientRect().top-pane.getBoundingClientRect().top;
  },[data,file.view]);
  if(error)return <p role="alert">{error}</p>;
  if(!data)return <p role="status">{lz('正在读取…','Loading…')}</p>;
  if(format==='pdf')return <PdfPages encoded={data.encoded} title={title} page={page}/>;
  return <div className="eda-document-scroll" ref={scroll} tabIndex={0}>
    {file.truncated && <p>{lz('仅显示文件预览范围','Showing a partial file preview')}</p>}
    {format==='markdown'?<Markdown text={data.text}/>:<div className="eda-manual-text">{data.text}</div>}
    {format==='text' && /\.pdf$/i.test(file.path) && <small>{lz('旧版导入只保存了文本。重新导入原 PDF 可查看页面。','This older import contains text only. Import the original PDF to view its pages.')}</small>}
  </div>;
}

const variableHeader = /^[A-Z][A-Z0-9_]*(?: {2}\| {2}.*)?$/;

function OrfsVariables({text}) {
  const entries = text.split(/\n\n(?=[A-Z][A-Z0-9_]*(?: {2}\| {2}[^\n]*)?(?:\n|$))/);
  return <div className="eda-manual-variables">
    {entries.map((entry,index)=>{
      const [header,...lines] = entry.trimEnd().split('\n');
      return <div className="eda-manual-variable" key={index}>
        {variableHeader.test(header) ? <>
          <code>{header}</code>
          {lines.length > 0 && <p>{lines.join('\n')}</p>}
        </> : <p>{entry}</p>}
      </div>;
    })}
  </div>;
}

function ManualChapters({file,commands,active}) {
  const locale=lz('zh','en');
  const [position,setPosition]=useState(file.view);
  const scroll=useRef(null);
  useEffect(()=>setPosition(file.view),[file.view]);
  const {data,error,loading}=useDocumentData(()=>desktopBridge().manualLibrary({action:'read',id:file.manualId,
    section:position.section,offset:position.offset,locale}),[file.manualId,position.section,position.offset,locale],{keepContent:true});
  useEffect(()=>{scroll.current?.scrollTo(0,0);},[data]);
  const navigate=(section,offset=0)=>setPosition({section,offset});
  useLayoutEffect(()=>{
    if(!commands || !active)return;
    commands.current=args=>{
      if(args.action==='state')return {format:'manual',ready:!!data&&!loading,section:position.section,
        offset:position.offset,next:data?.next??null,contents:data?.contents??[]};
      if(!data||loading)throw Error(lz('手册内容正在读取','Manual content is loading'));
      if(args.action==='document-section'){
        if(!data.contents.some(chapter=>chapter.id===args.section))throw Error('Unknown manual chapter');
        navigate(args.section,args.offset??0);
        return {section:args.section,offset:args.offset??0};
      }
      if(args.action==='document-scroll'){
        scroll.current.scrollTo({top:args.top,behavior:'instant'});return {top:scroll.current.scrollTop};
      }
      throw Error(lz('手册不支持此操作','This manual does not support that operation'));
    };
    return ()=>{commands.current=null;};
  });
  if(error)return <p role="alert">{error}</p>;
  if(!data)return <p role="status">{lz('正在读取…','Loading…')}</p>;
  const ref=data.section.startsWith('ref-');
  const [intro,...examples]=data.text.split('\n\n');
  const markdown=examples.length && !ref ? intro+'\n\n```\n'+examples.join('\n\n')+'\n```':data.text;
  const orfsVariables = file.manualId==='orfs' && /^ref-\d+$/.test(data.section);
  const license = file.manualId==='orfs' && data.section==='ref-license';
  const chapter = lz('章节','Chapter');
  return <>
    <header className="eda-manual-controls">
      <div className="eda-manual-content">
        <h3>{data.title}</h3><small>{data.version}</small>
        <div className="eda-manual-chapter">
          <span>{chapter}</span>
          <WorkbenchSelect id={`manual-chapter:${file.manualId}`} label={chapter}
            value={position.section||data.section} options={data.contents.map(({id,title})=>({id,label:title}))}
            onChange={section=>setPosition({section,offset:0})}/>
        </div>
      </div>
    </header>
    <div className="eda-document-scroll eda-manual-body" ref={scroll} tabIndex={0} aria-busy={Boolean(loading)}>
      <div className="eda-manual-content">
        {orfsVariables?<OrfsVariables text={data.text}/>:license?<p className="eda-manual-text">{data.text}</p>:
          ref?<pre className="eda-manual-reference">{data.text}</pre>:<Markdown text={markdown}/>}
        {(position.offset>0 || data.next!=null) && <div className="eda-manual-pagination">
          <button className="eda-btn" disabled={loading||!position.offset} onClick={()=>setPosition({...position,offset:Math.max(0,position.offset-12000)})}>{lz('上一页','Previous')}</button>
          <button className="eda-btn" disabled={loading||data.next==null} onClick={()=>setPosition({...position,offset:data.next})}>{lz('下一页','Next')}</button>
        </div>}
        <p className="eda-manual-source">{lz('上游文档','Upstream documentation')} · {data.source}</p>
      </div>
    </div>
  </>;
}

export function SidebarDocument({file,commands,active}) {
  const format=documentFormat(file);
  return <article className="eda-sidebar-document" data-eda-manual-id={file.manualId} aria-label={file.titles?.[lz('zh','en')]||file.path}>
    {format==='manual'?<ManualChapters key={file.manualId} file={file} commands={commands} active={active}/>:<OriginalDocument file={file} format={format} title={file.path} commands={commands} active={active}/>}
  </article>;
}
