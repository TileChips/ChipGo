import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {baseName,loadSettings,openPath,revealPath,errorMessage} from './bridge.js';
import {lz} from './i18n.js';
import {useVirtualizer} from '@tanstack/react-virtual';
import {highlightDesignCode} from './design-input-code.jsx';
import {IconChevronDown,IconChevronRight,IconClose,IconSearch,IconExternal,IconCopy,IconChat,IconTag,IconMore,IconFilter,IconAlert,IconCheck,IconFolder} from './icons.jsx';
import {fmtDate} from './format.mjs';
import {FileTree} from './file-tree.jsx';
import fileText from '../../../../desktop/src/file-text.cjs';

const PAGE=180;
const MAX_SELECTION=120;
export const reportSeverity = line => /\b(?:fatal|error)\b/i.test(line)?'error':/\bwarn(?:ing)?\b/i.test(line)?'warning':'info';

export function previewWindow(report,{query='',severity='all',offset=0,anchor,limit=PAGE}) {
  const rows=report.text ? report.text.replace(/\r\n?/g,'\n').replace(/\n$/,'').split('\n').map((text,index)=>
    ({line:index+1,text,severity:reportSeverity(text)})) : [];
  const anchorLine=anchor ? rows.findLast(row=>row.text.includes(anchor))?.line : null;
  const matches=rows.filter(row=>(severity==='all'||row.severity===severity)&&row.text.toLowerCase().includes(query.toLowerCase()));
  const start=anchorLine?Math.max(0,anchorLine-9):offset;
  return {rows:(anchorLine?rows:matches).slice(start,start+limit),offset:start,total:matches.length,anchorLine,truncated:report.truncated};
}

const tokens = /("[^"\\]*(?:\\.[^"\\]*)*")|\b(ERROR|FATAL|WARN(?:ING)?|PASS|FAIL|Startpoint|Endpoint|slack|create_(?:generated_)?clock|set_[a-z_]+)\b|(?<![\w.])[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?(?![\w.])/gi;
export function ReportLine({text,query=''}) {
  const needle=query.toLowerCase(), folded=text.toLowerCase();
  if (needle && folded.includes(needle)) {
    const parts=[];
    let start=0;
    for(let at=folded.indexOf(needle); at>=0; at=folded.indexOf(needle,start)){
      parts.push(text.slice(start,at),<mark key={at}>{text.slice(at,at+query.length)}</mark>);
      start=at+query.length;
    }
    return <>{parts}{text.slice(start)}</>;
  }
  const result=[];
  let cursor=0;
  for(const token of text.matchAll(tokens)){
    result.push(text.slice(cursor,token.index));
    result.push(<span key={token.index} className={token[1]?'eda-code-string':token[2]?'eda-code-keyword':'eda-code-number'}>{token[0]}</span>);
    cursor=token.index+token[0].length;
  }
  return <>{result}{text.slice(cursor)}</>;
}
const {makeFileMatcher}=fileText;
const CHUNK=160, MAX_VIEW=500000;

export function FileButton({label,icon:Icon,iconSize=14,children,...props}){
  return <button type="button" className="eda-reader-icon" title={label} aria-label={label} {...props}>{Icon?<Icon size={iconSize}/>:children}</button>;
}

export function fileLanguage(report){
  if(report.kind==='diff')return ['DIFF',lz('文件差异','Diff')];
  if(report.kind==='manual' && report.format==='manual')return ['DOC',lz('手册','Manual')];
  const ext=/\.log\.txt$/i.test(report.path)?'log':report.path.split('.').at(-1)?.toLowerCase();
  return ({sv:['SV','SystemVerilog'],svh:['SV','SystemVerilog'],v:['V','Verilog'],vh:['V','Verilog'],
    rpt:['RPT',lz('报告','Report')],log:['LOG',lz('日志','Log')],sdc:['SDC','SDC'],tcl:['TCL','Tcl'],
    md:['MD','Markdown'],markdown:['MD','Markdown'],pdf:['PDF','PDF'],
    json:['{}','JSON'],jsonl:['{}','JSONL'],def:['DEF','DEF'],lef:['LEF','LEF']})[ext]??['TXT',lz('文本','Text')];
}

export function FileMenu({children,onDismiss,point,className=''}){
  const ref=useRef(null);
  useLayoutEffect(()=>{
    if(!point)return;
    const node=ref.current, bounds=node.offsetParent.getBoundingClientRect();
    const width=node.offsetWidth,height=node.offsetHeight;
    node.style.left=Math.max(4,Math.min(point.x-bounds.left,bounds.width-width-4))+'px';
    node.style.top=Math.max(4,Math.min(point.y-bounds.top,bounds.height-height-4))+'px';
  },[point,children]);
  useEffect(()=>{
    ref.current?.querySelector('button')?.focus({preventScroll:true});
    const close=e=>{if(!ref.current?.contains(e.target))onDismiss();};
    document.addEventListener('pointerdown',close,true);
    return ()=>document.removeEventListener('pointerdown',close,true);
  },[]);
  return <div ref={ref} className={`eda-reader-menu ${className}`} data-positioned={!!point||undefined} onKeyDown={e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();onDismiss();return;}
    if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
    e.preventDefault();
    const list=[...e.currentTarget.querySelectorAll('button:not(:disabled)')];
    const index=list.indexOf(document.activeElement);
    list[e.key==='Home'?0:e.key==='End'?list.length-1:(index+(e.key==='ArrowDown'?1:-1)+list.length)%list.length]?.focus();
  }}>{children}</div>;
}

function fallback(report,options){
  const rows=previewWindow(report,{limit:Number.MAX_SAFE_INTEGER}).rows;
  if(options.mode==='document')return {total:rows.length,truncated:report.truncated,revision:'preview',diagnostics:rows.filter(row=>row.severity!=='info')};
  if(options.mode==='watch')return {revision:'preview'};
  if(options.mode==='lines')return {rows:rows.slice(options.offset,options.offset+options.limit),total:rows.length,revision:'preview'};
  if(options.regex)throw Error(lz('正则查找需要本地文件索引。','Regular expression search needs a local file index.'));
  const matcher=makeFileMatcher(options),marks=[];
  let occurrences=0;
  const filtered=rows.filter(row=>{
    if(options.severity&&options.severity!=='all'&&options.severity!==row.severity)return false;
    const count=matcher?[...row.text.matchAll(matcher)].length:options.severity&&options.severity!=='all'?1:0;
    if(!count)return false;
    marks.push({line:row.line,index:occurrences,count});occurrences+=count;
    return true;
  });
  return {total:filtered.length,marks,occurrences,rows:filtered.slice(options.offset??0,(options.offset??0)+(options.limit??160)),
    anchorLine:options.anchor?rows.findLast(row=>row.text.includes(options.anchor))?.line:null};
}

function highlighted(row,matcher,selected,positions,plain=false){
  const {text,syntax}=row;
  if(matcher)matcher.lastIndex=0;
  const hits=positions?positions.filter(([,length])=>length):matcher?[...text.matchAll(matcher)].filter(hit=>hit[0].length).map(hit=>[hit.index,hit[0].length]):[];
  if(!syntax&&!hits.length)return plain?text:<ReportLine text={text}/>;
  let from=0;
  return (syntax??[{content:text}]).map(({content,color},index)=>{
    const to=from+content.length,pieces=[];
    let cursor=from;
    for(const [i,[offset,length]] of hits.entries()){
      const a=Math.max(from,offset),b=Math.min(to,offset+length);
      if(a>=b)continue;
      pieces.push(text.slice(cursor,a),<mark key={a} data-current={i===selected||undefined}>{text.slice(a,b)}</mark>);
      cursor=b;
    }
    from=to;
    return <span key={index} style={{color,fontStyle:color?.includes('comment')?'italic':undefined}}>{pieces}{text.slice(cursor,to)}</span>;
  });
}

function visibleSegments(total,folded){
  let from=1,index=0;
  const intervals=[];
  for(const [line,last] of Object.entries(folded)){
    const end=Number(line);
    if(end<from)continue;
    intervals.push({from,index,count:end-from+1});
    index+=end-from+1;from=last+1;
  }
  if(from<=total)intervals.push({from,index,count:total-from+1});
  return {intervals,count:intervals.length?intervals.at(-1).index+intervals.at(-1).count:0};
}
function floorItem(items,value,key){
  let lo=0,hi=items.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(items[mid][key]<=value)lo=mid+1;else hi=mid;}
  return items[lo-1];
}
function nativeFilePath(file) {
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(file) ? file.replaceAll('/','\\') : file;
}

function AbsoluteFileTrail({file,root,onBrowse}) {
  const separator=file.startsWith('/')?'/':'\\';
  const prefix=root ? nativeFilePath(root).replace(/[\\/]+$/,'')+separator : '';
  const withinRoot=prefix && (separator==='\\' ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix));
  const start=withinRoot ? prefix.length : file.lastIndexOf(separator)+1;
  const parts=file.slice(start).split(separator);
  const leading=file.slice(0,start);
  const link=(label,directory,current)=>onBrowse && withinRoot
    ? <button type="button" aria-current={current} onClick={event=>void onBrowse(directory,event).catch(()=>{})}>{label}</button>
    : <span aria-current={current}>{label}</span>;
  return <span className="eda-reader-absolute" dir="ltr" title={file}>
    {link(leading,'')}<wbr/>
    {parts.map((part,index)=>{
      const last=index===parts.length-1;
      return <React.Fragment key={index}>{link(part,parts.slice(0,last?index:index+1).join('/'),last?'page':undefined)}
        {!last&&<>{separator}<wbr/></>}</React.Fragment>;
    })}
  </span>;
}

export function ReportReader({report,actions,fieldLine,onOpenSidebar,onCite,active=true,inSidebar=false,toolsRef,onProbe,onCompare,
  live=false,referencedLines=[],browseFiles,openSibling,breadcrumbRoot,browseBreadcrumbRoot=false,treeSource,treeOpen=false,setTreeOpen}){
  const saved=report.view;
  const [meta,setMeta]=useState(null),[chunks,setChunks]=useState({});
  const [query,setQuery]=useState(saved?.query??''),[severity,setSeverity]=useState(saved?.severity??'all');
  const [flags,setFlags]=useState(saved?.flags??{}),[filter,setFilter]=useState(saved?.filter??false);
  const [hits,setHits]=useState(null),[match,setMatch]=useState(saved?.match??null);
  const [wrapped,setWrapped]=useState(saved?.wrapped??false),[range,setRange]=useState(saved?.range??null);
  const [current,setCurrent]=useState(saved?.line??fieldLine??1),[folded,setFolded]=useState({});
  const [overlay,setOverlay]=useState(null),[menu,setMenu]=useState(null),[jumpText,setJumpText]=useState('');
  const [notice,setNotice]=useState(null),[panel,setPanel]=useState(null),[batch,setBatch]=useState(0);
  const [sortSlack,setSortSlack]=useState(1);
  const [watch,setWatch]=useState(false),[following,setFollowing]=useState(false);
  const [review,setReview]=useState(null),[reviewBusy,setReviewBusy]=useState(false);
  const [menuPoint,setMenuPoint]=useState(null),[directory,setDirectory]=useState(null);
  const [editorName,setEditorName]=useState(null);
  const scroll=useRef(null),find=useRef(null),lineInput=useRef(null),anchor=useRef(null),drag=useRef(null),crumb=useRef(null);
  const requests=useRef(new Set()),searchID=useRef(0),manual=useRef(null),pending=useRef(null),revision=useRef(null),lastPosition=useRef(1);
  const previousScroll=useRef(null),autoStarted=useRef(null),treeCommands=useRef(null);
  const showTree=Boolean(treeOpen&&treeSource);
  const toggleTree=(next=!showTree)=>{
    if(!treeSource||!setTreeOpen)throw Error(lz('此文件没有可浏览的目录','This file has no browsable folder'));
    setTreeOpen(next);
    return {open:next};
  };
  const [language,label]=fileLanguage(report);
  const rtl=language==='SV'||language==='V';
  const file=report.absolutePath??report.path;
  const isLog=/\.(?:log|out|err)(?:\.txt)?$/i.test(report.path);
  const autoFollow=isLog&&(live||inSidebar)&&!!report.readWindow;
  const absolute=/^(?:[a-z]:[/\\]|[/\\])/i.test(file);
  const read=async options=>{
    const value=await report.readWindow?.(options);
    return value&&(options.mode==='search'?'marks' in value:'revision' in value)?value:fallback(report,options);
  };
  const act=task=>{setNotice(null);void Promise.resolve().then(task).catch(error=>setNotice({error:true,text:errorMessage(error)}));};
  const focus=()=>scroll.current?.focus({preventScroll:true});
  const closeMenu=()=>{setMenu(null);focus();};
  const open=name=>{setMenu(null);setOverlay(name);if(name==='jump')setJumpText('');};
  const closeOverlay=()=>{setOverlay(null);focus();};
  const readDirectory=async (path,point)=>{
    if(!browseFiles)throw Error(lz('该文件没有可浏览的目录','Folder browsing is unavailable for this file'));
    setMenuPoint(point);
    setDirectory({path,rows:null});setMenu('directory');
    try{
      const rows=await browseFiles(path);
      setDirectory(previous=>previous?.path===path?{path,rows}:previous);
      return {path,rows};
    }catch(error){
      setDirectory(previous=>previous?.path===path?{path,error:errorMessage(error)}:previous);
      throw error;
    }
  };
  const inspectReview=async()=>{
    setReviewBusy(true);
    try{
      const result=await report.review({includeText:true});
      if(result.status==='ok'&&!result.hunks.some(hunk=>hunk.currentLine===current)){
        const line=result.hunks[0]?.currentLine;
        if(line){pending.current={line};setCurrent(line);}
      }
      setReview(result);
      return {status:result.status,changeId:result.changeId,hunks:result.hunks};
    }
    finally{setReviewBusy(false);}
  };
  const decide=async (operation,hunkId)=>{
    if(reviewBusy||!review?.changeId)return;
    setReviewBusy(true);
    try{
      const result=await report.review({operation,changeId:review.changeId,hunkId});
      setReview(await report.review({includeText:true}));
      if(operation==='reject')adopt(await read({mode:'document'}));
      return result;
    }finally{setReviewBusy(false);}
  };
  const options={query,severity,...flags};
  const searchKey=JSON.stringify(options);
  const folds=useMemo(()=>new Map([...(meta?.folds??[]),...(meta?.paths??[])].map(item=>[item.line,item.end])),[meta]);
  const reviewLines=useMemo(()=>panel==='review'&&typeof review?.text==='string'?
    (review.text?review.text.replace(/\r\n?/g,'\n').replace(/\n$/,'').split('\n'):[]):null,[panel,review]);
  const reviewHunks=useMemo(()=>new Map((reviewLines?review.hunks:[]).map(hunk=>[hunk.currentLine,hunk])),[review,reviewLines]);
  const lineCount=reviewLines?Math.max(reviewLines.length,...reviewHunks.keys(),0):meta?.total??0;
  const segments=useMemo(()=>visibleSegments(lineCount,reviewLines?{}:folded),[lineCount,folded,reviewLines]);
  const filtered=!reviewLines&&filter&&Boolean(hits);
  const count=filtered?hits.total:segments.count;
  const section=Math.min(batch,Math.floor(Math.max(0,count-1)/MAX_VIEW)), start=section*MAX_VIEW;
  const lineAt=index=>{
    if(filtered)return hits.marks[index]?.line;
    const part=floorItem(segments.intervals,index,'index');
    return part?part.from+index-part.index:null;
  };
  const indexAt=line=>{
    if(filtered)return hits.marks.findIndex(item=>item.line===line);
    const part=floorItem(segments.intervals,line,'from');
    return part?part.index+Math.min(line-part.from,part.count-1):-1;
  };
  const virtual=useVirtualizer({count:active?Math.max(0,Math.min(MAX_VIEW,count-start)):0,
    getScrollElement:()=>scroll.current,estimateSize:()=>20,overscan:10,useAnimationFrameWithResizeObserver:true});
  const items=virtual.getVirtualItems();
  const first=items[0]?.index,last=items.at(-1)?.index;
  const reviewSyntax=useMemo(()=>rtl&&reviewLines&&first!=null?
    highlightDesignCode(reviewLines.slice(start+first,start+last+1).join('\n'),report.path):null,
  [reviewLines,first,last,start,rtl,report.path]);
  const reveal=(line,normal=false)=>{
    setFollowing(false);
    pending.current={line,normal};
    setCurrent(line);
    if(normal)setFilter(false);
    const covering=Object.entries(folded).filter(([a,b])=>Number(a)<line&&line<=b);
    if(covering.length)setFolded(previous=>Object.fromEntries(Object.entries(previous).filter(([a,b])=>!(Number(a)<line&&line<=b))));
    const index=indexAt(line);
    if(index>=0&&Math.floor(index/MAX_VIEW)!==section)setBatch(Math.floor(index/MAX_VIEW));
    else if(index>=0&&virtual.scrollElement&&!covering.length&&!(normal&&filtered)){
      virtual.scrollToIndex(index-start,{align:'center'});pending.current=null;
    }
  };
  useLayoutEffect(()=>{
    if(!active||following||!pending.current||!virtual.scrollElement)return;
    const {line,normal}=pending.current;
    if(normal&&filtered)return;
    const index=indexAt(line);
    if(index<0)return;
    if(Math.floor(index/MAX_VIEW)!==section){setBatch(Math.floor(index/MAX_VIEW));return;}
    virtual.scrollToIndex(index-start,{align:'center'});pending.current=null;
  });
  useLayoutEffect(()=>{
    if(!active||following)return;
    const element=scroll.current;
    if(!element)return;
    let previousHeight=element.clientHeight;
    const resize=new ResizeObserver(()=>{
      const height=element.clientHeight;
      if(height&&height!==previousHeight&&!pending.current){
        const index=indexAt(lastPosition.current);
        if(index>=start&&index<start+MAX_VIEW)virtual.scrollToIndex(index-start,{align:'center'});
      }
      previousHeight=height;
    });
    resize.observe(element);
    return ()=>resize.disconnect();
  },[active,following,start,filtered,folded,meta?.revision]);
  // Pin the scrollport to the rendered end, including changes in measured row
  // height after a wrapped line loads and changes in available sidebar height.
  useLayoutEffect(()=>{
    if(!active||!following||!scroll.current)return;
    pending.current=null;
    setCurrent(Math.max(1,lineCount));
    const lastSection=Math.floor(Math.max(0,count-1)/MAX_VIEW);
    if(section!==lastSection){setBatch(lastSection);return;}
    const el=scroll.current;
    const pin=()=>{el.scrollTop=el.scrollHeight;};
    pin();
    const resize=new ResizeObserver(pin);
    resize.observe(el);
    resize.observe(el.querySelector('[data-eda-report-text]'));
    return ()=>resize.disconnect();
  },[active,following,lineCount,count,section]);
  const adopt=next=>{
    if(revision.current!==next.revision){revision.current=next.revision;setChunks({});requests.current.clear();}
    setMeta(next);
  };
  useEffect(()=>{
    let alive=true;
    setMeta(null);setChunks({});setRange(saved?.range??null);setCurrent(saved?.line??fieldLine??1);
    setReview(null);setPanel(null);setMenu(null);setWatch(false);setFollowing(false);
    revision.current=null;setFolded({});requests.current.clear();manual.current=null;
    previousScroll.current=null;autoStarted.current=null;
    void read({mode:'document'}).then(async next=>{
      if(!alive)return;
      const line=saved?.line??saved?.range?.[0]??fieldLine;
      if(line)pending.current={line};
      adopt(next);
      if(!line&&report.anchor){
        const result=await read({mode:'search',anchor:report.anchor});
        if(alive&&result.anchorLine){pending.current={line:result.anchorLine};setCurrent(result.anchorLine);}
      }
    }).catch(error=>{if(alive)setNotice({error:true,text:errorMessage(error)});});
    return ()=>{alive=false;searchID.current++;};
  },[report]);
  useEffect(()=>{
    if(!active||!autoFollow||!meta||autoStarted.current===report)return;
    autoStarted.current=report;
    setWatch(true);
    if(saved?.following===false || (saved?.following!==true && (report.anchor||saved?.range||fieldLine)))return;
    setFollowing(true);
  },[active&&autoFollow,Boolean(meta),report]);
  useEffect(()=>{
    if(menu!=='file')return;
    let alive=true;
    void loadSettings().then(result=>{if(alive&&result?.settings?.externalEditor)setEditorName(result.settings.externalEditor);}).catch(()=>{});
    return ()=>{alive=false;};
  },[menu]);
  useEffect(()=>{
    if(!watch||!active||!meta)return;
    let alive=true,busy=false;
    const timer=setInterval(async()=>{
      if(busy)return;
      busy=true;
      try{
        const signal=await read({mode:'watch'});
        if(!alive||signal.revision===revision.current)return;
        const next=await read({mode:'document'});
        if(!alive)return;
        adopt(next);
      }catch(error){if(alive)setNotice({error:true,text:errorMessage(error)});}
      finally{busy=false;}
    },1000);
    return ()=>{alive=false;clearInterval(timer);};
  },[watch,active,Boolean(meta),report]);
  useEffect(()=>{
    if(!active||!meta||first==null||reviewLines)return;
    const blocks=new Set();
    for(let i=first;i<=last;i++){
      const line=lineAt(start+i);
      if(line)blocks.add(Math.floor((line-1)/CHUNK));
      else if(filtered)blocks.add(`s${Math.floor((start+i)/CHUNK)}`);
    }
    const rev=meta.revision;
    for(const block of blocks){
      const isHit=typeof block==='string',key=isHit?`${searchKey}:${block}`:block;
      if(chunks[key]||requests.current.has(key))continue;
      requests.current.add(key);
      const request=isHit?{mode:'search',...options,offset:Number(block.slice(1))*CHUNK,limit:CHUNK}:{mode:'lines',offset:block*CHUNK,limit:CHUNK};
      void read(request).then(value=>{
        requests.current.delete(key);
        if(rev!==revision.current)return;
        const syntax=rtl&&!isHit?highlightDesignCode(value.rows.map(row=>row.text).join('\n'),report.path):null;
        const rows=value.rows.map((row,i)=>({...row,syntax:syntax?.[i]}));
        setChunks(previous=>{
          const next={...previous,[key]:rows};
          const keys=Object.keys(next);
          if(keys.length>32)for(const old of keys.filter(item=>!blocks.has(Number(item))&&item!==String(key)).slice(0,keys.length-32))delete next[old];
          return next;
        });
      }).catch(error=>{requests.current.delete(key);if(revision.current===rev)setNotice({error:true,text:errorMessage(error)});});
    }
  },[active,meta?.revision,first,last,start,filtered,searchKey,folded,reviewLines]);
  useEffect(()=>{virtual.measure();},[wrapped,section,filtered,folded,reviewLines]);
  useEffect(()=>{(overlay==='find'?find.current:overlay==='jump'?lineInput.current:null)?.focus({preventScroll:true});},[overlay]);
  const search=async (opts,move=true,offset=0)=>{
    const id=++searchID.current;
    if(!opts.query&&opts.severity==='all'){setHits(null);setMatch(null);return {total:0,occurrences:0};}
    try{
      makeFileMatcher(opts);
      const result=await read({mode:'search',...opts,offset,limit:CHUNK});
      if(id!==searchID.current)return null;
      setHits(result);
      if(move){
        const row=result.marks.find(item=>item.line>=current)??result.marks[0];
        setMatch(row?{line:row.line,index:row.index,within:0}:null);
        if(row)reveal(row.line);
      }
      return result;
    }catch(error){
      if(id===searchID.current){setHits(null);setMatch(null);setNotice({error:true,text:errorMessage(error)});}
      return null;
    }
  };
  useEffect(()=>{
    if(!active||!meta)return;
    if(manual.current===searchKey){manual.current=null;return;}
    const timer=setTimeout(()=>void search(options,!following&&(!saved||overlay==='find')),200);
    return ()=>clearTimeout(timer);
  },[active,searchKey,meta?.revision]);
  useEffect(()=>{
    if(!active||!report.review)return;
    let alive=true;
    void report.review().then(value=>{if(alive&&value.status==='ok')setReview(previous=>previous?.text!==undefined?previous:value);}).catch(()=>{});
    return ()=>{alive=false;};
  },[report,active]);
  const nextMatch=async direction=>{
    if(!hits?.marks.length)return null;
    if(hits.marksLimited){
      const targetOccurrence=match?(match.index+direction+hits.occurrences)%hits.occurrences:direction>0?0:hits.occurrences-1;
      const row=hits.marks.find(item=>targetOccurrence>=item.index&&targetOccurrence<item.index+item.count);
      const target=row?{line:row.line,index:targetOccurrence,within:targetOccurrence-row.index,rowIndex:hits.marks.indexOf(row),positions:row.positions}:
        (await read({mode:'search',...options,targetOccurrence})).target;
      if(!target)return null;
      setMatch(target);reveal(target.line);
      if(filtered&&target.rowIndex>=hits.marks.length){
        const nextSection=Math.floor(target.rowIndex/MAX_VIEW);
        setBatch(nextSection);requestAnimationFrame(()=>virtual.scrollToIndex(target.rowIndex-nextSection*MAX_VIEW,{align:'center'}));
      }
      return {line:target.line};
    }
    const rows=hits.marks,index=rows.findIndex(row=>row.line===match?.line),row=rows[index];
    let within=(match?.within??0)+direction,target=row;
    if(!row||within<0||within>=row.count){
      const at=index<0?(direction>0?0:rows.length-1):(index+direction+rows.length)%rows.length;
      target=rows[at];within=direction>0?0:target.count-1;
    }
    setMatch({line:target.line,index:target.index+within,within});reveal(target.line);
    return {line:target.line};
  };
  const jump=(line,end=line)=>{
    if(!meta||!Number.isSafeInteger(line)||!Number.isSafeInteger(end)||line<1||end<line||end>meta.total||end-line>=MAX_SELECTION)
      throw Error(lz('请输入可读范围内的行号，一次最多选择 120 行。','Enter a line in the readable range. Select up to 120 lines.'));
    anchor.current=end>line?line:null;setRange(end>line?[line,end]:null);setMatch(null);reveal(line,true);setOverlay(null);
    return {first:line,last:end,total:meta.total,truncated:meta.truncated};
  };
  const choose=(line,extend)=>{
    if(!extend||anchor.current==null)anchor.current=extend?(range?.[0]??current):line;
    const a=anchor.current;
    setRange([Math.max(a-MAX_SELECTION+1,Math.min(a,line)),Math.min(a+MAX_SELECTION-1,Math.max(a,line))]);
    setCurrent(line);setMatch(null);
  };
  const reference=(path=file,span=range)=>`${path}${span?`:${span[0]}${span[1]!==span[0]?`-${span[1]}`:''}`:''}`;
  const excerpt=async ([line,end])=>{
    const result=await read({mode:'lines',offset:line-1,limit:end-line+1});
    if(result.rows.length!==end-line+1)throw Error(lz('所选行已改变。','Selected lines have changed.'));
    return result.rows.map(row=>row.text).join('\n');
  };
  const copy=async kind=>{
    if(kind==='lines'&&!range)throw Error(lz('请先选择行。','Select lines first.'));
    await navigator.clipboard.writeText(kind==='lines'?await excerpt(range):kind==='path'?nativeFilePath(file):reference());
    setNotice({text:lz('已复制','Copied')});
    return {copied:true,kind};
  };
  const cite=async prompt=>{
    if(!onCite)throw Error(lz('没有可引用的对话。','No conversation is available.'));
    const span=range??[current,current],value=reference(file,span);
    await onCite({path:file,first:span[0],last:span[1],label:reference(baseName(report.path),span),reference:value,
      excerpt:(await excerpt(span)).slice(0,12000),prompt});
    return {added:true,reference:value};
  };
  const external=()=>openPath(file,{editor:'preferred',line:current});
  const latest=()=>{setWatch(true);setFilter(false);setFolded({});setFollowing(true);};
  const toggleFollow=()=>following?setFollowing(false):latest();
  const toggleFold=line=>{
    const end=folds.get(line);
    if(!end)return;
    setFolded(old=>{
      const next={...old};
      if(next[line])delete next[line];else next[line]=end;
      return next;
    });
    setCurrent(line);pending.current={line};
  };
  const locate=name=>{
    const matches=(meta?.symbols??[]).filter(item=>item.kind==='module'&&item.name===name);
    if(matches.length===1)return jump(matches[0].line);
    if(onProbe)return onProbe(name);
    throw Error(lz('找不到唯一的 RTL 定义。','No unique RTL definition found.'));
  };
  const snapshot=()=>({query,severity,filter,flags,range,wrapped,line:current,match,overlay,panel,menu,following:watch?following:undefined});
  useLayoutEffect(()=>{
    if(!active)return;
    if(toolsRef)toolsRef.current=()=>setMenu(menu==='file'?null:'file');
    if(!actions)return;
    actions.current=args=>{
      switch(args.action){
        case 'report-external':return external();
        case 'report-reveal':
          if(!absolute)throw Error(lz('此文件没有本地路径','This file has no local path'));
          return revealPath(file);
        case 'report-dismiss':
          if(menu)closeMenu();else if(overlay)closeOverlay();else if(panel)setPanel(null);else setRange(null);
          return {dismissed:true};
        case 'report-filter':{
          const nextFlags={...flags};
          for(const flag of ['caseSensitive','wholeWord','regex'])if(typeof args[flag]==='boolean')nextFlags[flag]=args[flag];
          const opts={query:args.query??query,severity:args.severity??severity,...nextFlags};
          manual.current=JSON.stringify(opts);
          const operation=search(opts,true,args.offset??0);
          setQuery(opts.query);setSeverity(opts.severity);setFlags(nextFlags);
          if(typeof args.filter==='boolean')setFilter(args.filter);
          setOverlay('find');
          return operation.then(result=>result?{total:result.total,occurrences:result.occurrences,offset:result.offset}:null);
        }
        case 'report-jump':return jump(args.line,args.endLine);
        case 'report-match':return nextMatch(args.direction==='previous'?-1:1);
        case 'report-wrap':setWrapped(args.enabled??!wrapped);return {wrapped:args.enabled??!wrapped};
        case 'report-copy':return copy(args.copyKind??'reference');
        case 'report-cite':return cite();
        case 'report-view-state':return snapshot();
        case 'report-tools':{
          if(args.tool==='tree-toggle')return toggleTree(args.enabled);
          if(args.tool==='tree-state' && !treeCommands.current)return {rows:[],closed:true};
          if(args.tool?.startsWith('tree-')){
            if(!treeCommands.current)throw Error(lz('请先打开文件树','Open the file tree first'));
            return treeCommands.current(args);
          }
          if(['paths','messages','outline'].includes(args.tool))setPanel(args.tool);
          else if(['find','jump'].includes(args.tool))open(args.tool);
          else if(args.tool==='file-menu')setMenu('file');
          else if(args.tool==='browse')return readDirectory(args.path??'',null);
          else if(args.tool==='open-sibling'&&directory?.rows?.some(item=>item.path===args.path)){
            closeMenu();return openSibling(args.path);
          }
          else if(args.tool==='tail')latest();
          else if(args.tool==='tail-pause')setFollowing(false);
          else if(args.tool==='fold')toggleFold(args.line);
          else if(args.tool==='cross-probe')return locate(args.symbol);
          else if(args.tool==='compare'&&onCompare)return onCompare(report);
          else if(args.tool==='review'&&report.review){setPanel('review');setOverlay(null);setRange(null);return inspectReview();}
          else if(args.tool==='next-change'&&reviewHunks.size)return nextChange();
          else if(['accept','reject'].includes(args.tool)&&report.review)return decide(args.tool,args.hunkId);
          else throw Error('Unknown file viewer tool');
          return {tool:args.tool};
        }
        default:throw Error('Unknown file viewer action');
      }
    };
    return ()=>{actions.current=null;if(toolsRef)toolsRef.current=null;};
  });
  const nextChange=(direction=1)=>{
    const lines=[...reviewHunks.keys()];
    const line=direction>0?lines.find(item=>item>current)??lines[0]:lines.findLast(item=>item<current)??lines.at(-1);
    if(line){reveal(line);return {line};}
  };
  const keyboard=e=>{
    if(e.isComposing)return;
    const mod=e.ctrlKey||e.metaKey,key=e.key.toLowerCase();
    let task;
    if(mod&&key==='f')task=()=>open('find');
    else if(mod&&key==='g')task=()=>open('jump');
    else if(mod&&key==='l'&&onCite&&!reviewLines)task=()=>cite();
    else if(e.altKey&&key==='z')task=()=>setWrapped(!wrapped);
    else if(e.altKey&&reviewHunks.size&&['arrowdown','arrowup'].includes(key))task=()=>nextChange(key==='arrowdown'?1:-1);
    else if(!reviewLines&&e.target===scroll.current&&(key==='contextmenu'||e.shiftKey&&key==='f10'))task=()=>{
      const box=scroll.current.querySelector('[data-report-current]')?.getBoundingClientRect()??scroll.current.getBoundingClientRect();
      if(!range)choose(current,false);
      setMenuPoint({x:box.left+20,y:box.bottom});setMenu('selection');
    };
    else if(key==='f3'||key==='enter'&&overlay==='find'&&e.target===find.current)task=()=>nextMatch(e.shiftKey?-1:1);
    else if(key==='escape'&&(menu||overlay||panel||range))task=()=>{
      if(menu)closeMenu();else if(overlay)closeOverlay();else if(panel)setPanel(null);else setRange(null);
    };
    else if(e.target===scroll.current&&['arrowdown','arrowup'].includes(key)&&meta){
      const line=Math.max(1,Math.min(lineCount,current+(key==='arrowdown'?1:-1)));
      task=()=>{if(e.shiftKey)choose(line,true);else{setRange(null);anchor.current=null;setMatch(null);}reveal(line,true);};
    }
    if(task){e.preventDefault();e.stopPropagation();act(task);}
  };
  const matcher=useMemo(()=>{
    if(!hits||!query||flags.regex)return null;
    try{return makeFileMatcher(options);}catch{return null;}
  },[searchKey,Boolean(hits)]);
  const regexPositions=useMemo(()=>flags.regex?new Map(hits?.marks.map(item=>[item.line,item.positions])??[]):null,[flags.regex,hits]);
  const symbols=meta?.symbols??[], symbol=symbols.findLast(item=>item.kind!=='instance'&&item.line<=current&&(folds.get(item.line)??item.end??item.line)>=current);
  useLayoutEffect(()=>{
    if(!active||!crumb.current)return;
    const element=crumb.current;
    const align=()=>{
      const filename=element.querySelector('[aria-current=page]');
      if(filename)element.scrollLeft=Math.max(0,filename.offsetLeft+filename.offsetWidth-element.clientWidth);
    };
    align();
    const resize=new ResizeObserver(align);
    resize.observe(element);
    return ()=>resize.disconnect();
  },[file,active,symbol,breadcrumbRoot]);
  const ruler=useMemo(()=>{
    const bins=new Map();
    const entries=[...(meta?.diagnostics??[]),...(hits?.marks??[]).map(hit=>({...hit,severity:'match'}))];
    for(const item of entries){
      const position=Math.min(99.4,(item.line-1)/Math.max(1,meta?.total-1)*99.4);
      const key=`${item.severity}:${Math.round(position*2)}`;
      if(!bins.has(key))bins.set(key,{...item,position});
    }
    return [...bins.values()];
  },[meta,hits]);
  const selection=range&&items.findLast(item=>lineAt(start+item.index)>=range[0]&&lineAt(start+item.index)<=range[1]);
  const viewportOffset=virtual.scrollOffset??0;
  const height=scroll.current?.clientHeight??0;
  const selectionTop=Math.max(4,Math.min(height-34,(selection?.end??20)-viewportOffset+4));
  const showSelection=selection&&selection.end>=viewportOffset&&selection.start<viewportOffset+height&&!overlay&&!menu;
  const snapshotToSidebar=()=>onOpenSidebar(snapshot());
  const displayPath=report.displayPath??report.path;
  const crumbParts=/^(?:[a-z]:[/\\]|[/\\])/i.test(displayPath)?[baseName(displayPath)]:displayPath.replaceAll('\\','/').split('/').filter(Boolean);
  const browse=async (path,event)=>{
    const box=event.currentTarget.getBoundingClientRect();
    await readDirectory(path,{x:box.left,y:box.bottom+3});
  };
  const editorLabel=editorName==='system'?lz('关联应用','associated app'):editorName;
  const problemButton=(level,Icon)=>{
    const count=meta?.problems?.[level]??0;
    const label=level==='error'?lz(`错误 ${count}`,`${count} errors`):lz(`警告 ${count}`,`${count} warnings`);
    return <button type="button" data-severity={level} aria-label={label} title={label} aria-pressed={filter&&severity===level}
      onClick={()=>{const next=severity===level?'all':level;setSeverity(next);setFilter(next!=='all');}}><Icon size={12}/>{count}</button>;
  };
  const fileItems=<>
    <button type="button" onClick={()=>{closeMenu();act(()=>copy('path'));}}>{lz('复制路径','Copy path')}</button>
    {absolute&&<button type="button" onClick={()=>{closeMenu();act(()=>revealPath(file));}}>{lz('定位文件','Reveal file')}</button>}
    {absolute&&<button type="button" onClick={()=>{closeMenu();act(external);}}>{editorLabel?lz(`在 ${editorLabel} 中打开`,`Open in ${editorLabel}`):lz('在编辑器中打开','Open in editor')}</button>}
    {onOpenSidebar&&<button type="button" onClick={snapshotToSidebar}>{lz('在右侧栏打开','Open in right sidebar')}</button>}
    <hr/>
    <button type="button" onClick={()=>open('find')}>{lz('查找','Find')}<kbd>Ctrl+F</kbd></button>
    <button type="button" onClick={()=>open('jump')}>{lz('跳至行','Go to line')}<kbd>Ctrl+G</kbd></button>
    <button type="button" aria-pressed={wrapped} onClick={()=>{setWrapped(!wrapped);closeMenu();}}>{lz('自动折行','Word wrap')}<kbd>Alt+Z</kbd>{wrapped&&<IconCheck size={13}/>}</button>
    {(symbols.length||meta?.paths?.length||meta?.diagnostics?.length||report.review||isLog||onCompare)?<hr/>:null}
    {symbols.length>0&&<button type="button" onClick={()=>{setMenu(null);setPanel('outline');}}>{lz('RTL 大纲','RTL outline')}</button>}
    {meta?.paths?.length>0&&<button type="button" onClick={()=>{setMenu(null);setPanel('paths');}}>{lz('时序路径','Timing paths')}</button>}
    {!!meta?.diagnostics?.length&&<button type="button" onClick={()=>{closeMenu();setPanel('messages');}}>{lz('消息汇总','Message summary')}</button>}
    {report.review&&<button type="button" onClick={()=>{setMenu(null);setOverlay(null);setRange(null);setPanel('review');act(inspectReview);}}>{lz('审阅 Agent 修改','Review Agent changes')}</button>}
    {isLog&&report.readWindow&&<button type="button" aria-pressed={following} onClick={()=>{toggleFollow();closeMenu();}}>{lz('跟随日志','Follow log')}{following&&<IconCheck size={13}/>}</button>}
    {onCompare&&<button type="button" onClick={()=>{closeMenu();act(()=>onCompare(report));}}>{lz('与上次运行比较','Compare with previous run')}</button>}
  </>;
  const selectionItems=<>
    {onCite&&<button type="button" title={lz('加入对话 (Ctrl+L)','Add to chat (Ctrl+L)')} onClick={()=>act(()=>cite())}><IconChat size={14}/>{lz('加入对话','Add to chat')}</button>}
    <FileButton label={lz('复制选中行','Copy selected lines')} icon={IconCopy} onClick={()=>act(()=>copy('lines'))}/>
    <FileButton label={lz('复制为引用','Copy as reference')} icon={IconTag} onClick={()=>act(()=>copy('reference'))}/>
    {onCite&&meta?.paths?.some(path=>current>=path.line&&current<=path.end)&&
      <button type="button" onClick={()=>act(()=>cite(lz('解释这条时序路径。','Explain this timing path.')))}>{lz('解释路径','Explain path')}</button>}
    {onCite&&meta?.diagnostics?.some(row=>row.severity==='error'&&row.line>=range?.[0]&&row.line<=range?.[1])&&
      <button type="button" onClick={()=>act(()=>cite(lz('定位并修复所引用的违例。','Investigate and fix the referenced violation.')))}>{lz('修复违例','Fix violation')}</button>}
  </>;
  const pathAction=meta?.paths?.some(path=>current>=path.line&&current<=path.end);
  const errorAction=meta?.diagnostics?.some(row=>row.severity==='error'&&row.line>=(range?.[0]??current)&&row.line<=(range?.[1]??current));
  const modified=meta?.modifiedAt ? fmtDate(meta.modifiedAt) : null;
  const selectionMenu=<>
    {onCite&&<button type="button" onClick={()=>{closeMenu();act(cite);}}>{lz('加入对话','Add to chat')}</button>}
    <button type="button" onClick={()=>{closeMenu();act(()=>copy('lines'));}}>{lz('复制','Copy')}</button>
    <button type="button" onClick={()=>{closeMenu();act(()=>copy('reference'));}}>{lz('复制为引用','Copy as reference')}</button>
    {onCite&&(pathAction||errorAction)&&<hr/>}
    {onCite&&pathAction&&<button type="button" onClick={()=>{closeMenu();act(()=>cite(lz('解释这条时序路径。','Explain this timing path.')));}}>{lz('解释路径','Explain path')}</button>}
    {onCite&&errorAction&&<button type="button" onClick={()=>{closeMenu();act(()=>cite(lz('定位并修复所引用的违例。','Investigate and fix the referenced violation.')));}}>{lz('修复违例','Fix violation')}</button>}
  </>;
  return <div className="eda-file-viewer eda-reader" data-eda-file-viewer data-eda-wrap={wrapped||undefined} data-log={isLog||undefined} data-tree-open={showTree||undefined}
    style={{'--reader-gutter-size':`${String(Math.max(lineCount,1)).length}ch`}} onKeyDown={keyboard}>
    <nav className="eda-reader-crumb" aria-label={lz('文件路径','File breadcrumbs')} onContextMenu={event=>{event.preventDefault();setMenu('file');}}>
      {inSidebar&&absolute ? <div className="eda-reader-parts eda-reader-full-path">
        <AbsoluteFileTrail file={nativeFilePath(file)} root={treeSource?.absoluteRoot} onBrowse={browseFiles&&browse}/>
        {symbol&&<button type="button" className="eda-reader-symbol" title={symbol.name} onClick={()=>setPanel(panel==='outline'?null:'outline')}>{symbol.kind==='module'?'module ':''}{symbol.name}</button>}
      </div> : <div className="eda-reader-parts" title={file}>
        {breadcrumbRoot&&<>
          {browseBreadcrumbRoot?
            <button type="button" className="eda-reader-root" title={breadcrumbRoot} onClick={event=>{void browse('',event).catch(()=>{});}}>{breadcrumbRoot}</button>:
            <span className="eda-reader-root" title={breadcrumbRoot}>{breadcrumbRoot}</span>}
          <span aria-hidden="true">›</span>
        </>}
        <div ref={crumb} className="eda-reader-trail">
          {crumbParts.map((part,index)=>{
            const currentPage=index===crumbParts.length-1?'page':undefined;
            const directory=crumbParts.slice(0,index+(currentPage?0:1)).join('/');
            return <React.Fragment key={index}>
              {index>0&&<span aria-hidden="true">›</span>}
              {browseFiles?<button type="button" title={part} aria-current={currentPage} onClick={event=>{void browse(directory,event).catch(()=>{});}}>{part}</button>:
                <span title={part} aria-current={currentPage}>{part}</span>}
            </React.Fragment>;
          })}
          {symbol&&<><span aria-hidden="true">›</span><button type="button" onClick={()=>setPanel(panel==='outline'?null:'outline')}>{symbol.kind==='module'?`module ${symbol.name}`:symbol.name}</button></>}
        </div>
      </div>}
      {report.field&&<span className="eda-reader-field" title={report.field} data-eda-opt-source-field>{report.field}</span>}
      <div className="eda-reader-crumb-actions">
      {treeSource&&<FileButton label={lz('文件树','File tree')} icon={IconFolder} iconSize={16} aria-expanded={showTree} onClick={()=>toggleTree()}/>}
      {!inSidebar&&<FileButton label={lz('查找 (Ctrl+F)','Find (Ctrl+F)')} icon={IconSearch} onClick={()=>open('find')}/>}
      {onOpenSidebar&&<FileButton label={lz('在右侧栏打开','Open in right sidebar')} icon={IconExternal} data-eda-open-file-sidebar onClick={snapshotToSidebar}/>}
      {!inSidebar&&<FileButton label={lz('文件操作','File actions')} icon={IconMore} aria-expanded={menu==='file'} onClick={()=>setMenu(menu==='file'?null:'file')}/>}
      </div>
    </nav>
    {menu==='file'&&<FileMenu onDismiss={closeMenu}>{fileItems}</FileMenu>}
    {menu==='selection'&&<FileMenu point={menuPoint} onDismiss={closeMenu}>{selectionMenu}</FileMenu>}
    {menu==='directory'&&<FileMenu point={menuPoint} onDismiss={closeMenu}>
      {directory?.error?<p role="alert">{directory.error}</p>:!directory?.rows?<p role="status">{lz('读取目录…','Reading folder…')}</p>:
        directory.rows.length?directory.rows.map(item=><button key={item.path} type="button" onClick={()=>{closeMenu();act(()=>openSibling(item.path));}}>{item.name}</button>):
        <p>{lz('此目录没有可预览的文件。','No previewable files in this folder.')}</p>}
    </FileMenu>}
    {overlay==='find'&&<div className={`eda-reader-float eda-reader-find${panel?' eda-reader-find-docked':''}`} role="search">
      <input ref={find} value={query} maxLength={500} placeholder={lz('查找','Find')} aria-label={lz('文件内查找','Find in file')} onChange={e=>{manual.current=null;setQuery(e.target.value);}}/>
      <span className="eda-reader-count" role="status">{query||severity!=='all'?`${match?match.index+1:0}/${hits?.occurrences??0}`:''}</span>
      <FileButton label={lz('区分大小写','Match case')} aria-pressed={!!flags.caseSensitive} onClick={()=>setFlags({...flags,caseSensitive:!flags.caseSensitive})}>Aa</FileButton>
      <FileButton label={lz('全字匹配','Match whole word')} aria-pressed={!!flags.wholeWord} onClick={()=>setFlags({...flags,wholeWord:!flags.wholeWord})}>ab</FileButton>
      <FileButton label={lz('正则表达式','Regular expression')} aria-pressed={!!flags.regex} onClick={()=>setFlags({...flags,regex:!flags.regex})}>.*</FileButton>
      <FileButton label={lz('上一处 (Shift+Enter)','Previous match (Shift+Enter)')} icon={IconChevronDown} data-up="" onClick={()=>act(()=>nextMatch(-1))}/>
      <FileButton label={lz('下一处 (Enter)','Next match (Enter)')} icon={IconChevronDown} onClick={()=>act(()=>nextMatch(1))}/>
      <FileButton label={lz('仅显示匹配行','Show matching lines only')} icon={IconFilter} aria-pressed={filter} onClick={()=>{pending.current={line:match?.line??current};setFilter(!filter);}}/>
      <FileButton label={lz('关闭查找','Close find')} icon={IconClose} onClick={closeOverlay}/>
    </div>}
    {overlay==='jump'&&<form className="eda-reader-float eda-reader-jump" onSubmit={event=>{
      event.preventDefault();const value=jumpText.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
      act(()=>{jump(Number(value?.[1]),value?.[2]?Number(value[2]):undefined);focus();});
    }}>
      <input ref={lineInput} aria-label={lz('行号或范围','Line or range')} placeholder={lz('输入行号或范围','Enter a line or range')} value={jumpText} maxLength={24} onChange={e=>setJumpText(e.target.value)}/>
      <FileButton label={lz('关闭跳行','Close go to line')} icon={IconClose} onClick={closeOverlay}/>
    </form>}
    {panel&&panel!=='review'&&<div className="eda-reader-inspector">
      <div className="eda-reader-inspector-head"><strong>{panel==='paths'?lz('时序路径','Timing paths'):panel==='outline'?lz('RTL 大纲','RTL outline'):lz('消息汇总','Message summary')}</strong>
        {panel==='paths'&&<button type="button" className="eda-reader-sort" onClick={()=>setSortSlack(-sortSlack)}>
          {sortSlack>0?lz('Slack 升序','Slack ascending'):lz('Slack 降序','Slack descending')}
        </button>}
        <FileButton label={lz('关闭列表','Close list')} icon={IconClose} onClick={()=>setPanel(null)}/>
      </div>
      <div className="eda-reader-inspector-scroll">
        {panel==='paths'&&<div className="eda-reader-paths">{[...(meta?.paths??[])].sort((a,b)=>(a.slack-b.slack)*sortSlack).map(path=><div key={path.line} className="eda-reader-path">
          <button type="button" onClick={()=>act(()=>jump(path.line))} title={lz(`跳至第 ${path.line} 行`,`Go to line ${path.line}`)} data-slack={path.status}>{path.slack} ({path.status})</button>
          <button type="button" title={`Startpoint: ${path.start}`} onClick={()=>act(()=>locate(path.start.split('/')[0]))}>{path.start}</button>
          <span aria-hidden="true">→</span>
          <button type="button" title={`Endpoint: ${path.endpoint}`} onClick={()=>act(()=>locate(path.endpoint.split('/')[0]))}>{path.endpoint}</button>
        </div>)}</div>}
        {panel==='outline'&&!symbols.length&&<p role="status">{lz('此文件没有可提取的 RTL 章节。','No RTL sections found in this file.')}</p>}
        {panel==='messages'&&!meta?.groups?.length&&!meta?.diagnostics?.length&&<p role="status">{lz('没有可显示的诊断消息。','No diagnostic messages to display.')}</p>}
        {panel==='outline'&&symbols.map(item=><button type="button" key={`${item.line}:${item.kind}`} onClick={()=>act(()=>jump(item.line))}>{item.name} <small>L{item.line}</small></button>)}
        {panel==='messages'&&meta?.groups?.map(item=><button type="button" key={item.line} data-severity={item.severity} onClick={()=>act(()=>jump(item.line))}>
          {item.severity==='error'?lz('错误','Error'):lz('警告','Warning')} [{item.id}] ×{item.count}
        </button>)}
        {panel==='messages'&&!meta?.groups?.length&&meta?.diagnostics?.map(item=><button type="button" key={item.line} data-severity={item.severity} onClick={()=>act(()=>jump(item.line))}>
          {item.severity==='error'?lz('错误','Error'):lz('警告','Warning')} (L{item.line})
        </button>)}
      </div>
    </div>}
    {panel==='review'&&<section className="eda-reader-review" aria-label={lz('审阅工作副本修改','Review working-copy changes')}>
      <div className="eda-reader-inspector-head"><strong>{lz('工作副本修改','Working-copy changes')}</strong>
        <FileButton label={lz('下一处修改 (Alt+↓)','Next change (Alt+↓)')} icon={IconChevronDown} disabled={!reviewHunks.size} onClick={()=>nextChange()}/>
        <FileButton label={lz('返回文件','Back to file')} icon={IconClose} onClick={()=>setPanel(null)}/>
      </div>
        {reviewBusy&&!review&&<p role="status">{lz('读取修改…','Reading changes…')}</p>}
        {review?.status==='unavailable'&&<p>{review.code==='file-changed'?lz('文件已变化，请重新打开修改记录。','The file has changed. Reopen its review.'):
          lz('没有可审阅的修改记录。','No reviewable changes were recorded.')}</p>}
    </section>}
    <div className="eda-reader-split">
    <div className="eda-reader-editor">
      <div ref={scroll} className={`eda-report-scroll eda-reader-scroll${inSidebar?' eda-file-sidebar-scroll':''}`} role="region" aria-label={lz('文件内容','File contents')} tabIndex={0}
        onScroll={event=>{
          const el=event.currentTarget;
          const previous=previousScroll.current;
          if(following&&previous?.height===el.scrollHeight&&el.scrollTop<previous.top-5
              &&el.scrollTop+el.clientHeight<el.scrollHeight-2)setFollowing(false);
          previousScroll.current={top:el.scrollTop,height:el.scrollHeight};
          const center=virtual.getVirtualItemForOffset(el.scrollTop+el.clientHeight/2);
          if(center&&el.clientHeight)lastPosition.current=lineAt(start+center.index)??lastPosition.current;
        }}
        onWheel={event=>{
          const el=event.currentTarget;
          if(event.deltaY<0&&following)setFollowing(false);
          const down=event.deltaY>0&&el.scrollTop+el.clientHeight>=el.scrollHeight-2&&count>(section+1)*MAX_VIEW;
          const up=event.deltaY<0&&el.scrollTop<=0&&section>0;
          if(down||up){setBatch(section+(down?1:-1));requestAnimationFrame(()=>{el.scrollTop=down?0:el.scrollHeight;});}
        }} onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}}
        onContextMenu={event=>{
          const line=Number(event.target.closest('[data-file-line]')?.dataset.fileLine);
          if(!line||reviewLines)return;
          event.preventDefault();
          if(!range||line<range[0]||line>range[1])choose(line,false);
          setMenuPoint({x:event.clientX,y:event.clientY});
          setMenu('selection');
        }}>
        {!meta&&!notice?.error&&<p role="status">{lz('正在建立行索引…','Indexing lines…')}</p>}
        {meta&&!count&&<p>{filtered?lz('没有匹配行','No matching lines'):lz('空文件','Empty file')}</p>}
        <div className="eda-report-lines" data-eda-report-text style={{height:virtual.getTotalSize()}}>
          {items.map(item=>{
            const index=start+item.index;
            let line=lineAt(index),row;
            if(reviewLines)row=line<=reviewLines.length?{text:reviewLines[line-1],syntax:reviewSyntax?.[item.index-first]}:null;
            else if(line)row=chunks[Math.floor((line-1)/CHUNK)]?.[(line-1)%CHUNK];
            else if(filtered){row=chunks[`${searchKey}:s${Math.floor(index/CHUNK)}`]?.[index%CHUNK];line=row?.line;}
            if(!line)return null;
            const selected=range&&line>=range[0]&&line<=range[1],isCurrent=line===(match?.line??current);
            const cited=!reviewLines&&referencedLines.some(([a,b])=>line>=a&&line<=b);
            const changed=(reviewLines||review?.absolutePath===file)&&review?.hunks?.some(hunk=>line>=hunk.currentLine&&line<hunk.currentLine+hunk.afterCount&&hunk.decision!=='reject');
            const timing=!reviewLines&&meta?.paths?.find(path=>path.line===line);
            const hunk=reviewHunks.get(line);
            return <div key={item.key} ref={wrapped||meta?.paths?.length||reviewLines?virtual.measureElement:undefined} data-index={item.index} style={{top:item.start}}
              className="eda-report-line" data-file-line={line} data-report-selected={selected||undefined} data-report-current={isCurrent||undefined}
              data-severity={rtl?undefined:row?.severity} data-file-cited={cited||undefined} data-file-changed={changed||undefined}
              data-diff={reviewLines&&changed?'added':report.kind==='diff'&&row?.text?(row.text.startsWith('+')?'added':row.text.startsWith('-')?'removed':row.text.startsWith('@@')?'section':undefined):undefined}>
              {timing&&<div className="eda-reader-lens" data-slack={timing.status} title={`${timing.start} → ${timing.endpoint}`}>
                <strong>{timing.slack} ({timing.status})</strong><span>{timing.start} → {timing.endpoint}</span>
              </div>}
              {hunk&&<div className="eda-reader-inline-change">
                <header><span>{lz(`修改 ${hunk.id}`,`Change ${hunk.id}`)} (L{hunk.currentLine})</span>
                  {hunk.decision?<span role="status">{hunk.decision==='accept'?lz('已接受','Accepted'):lz('已拒绝','Rejected')}</span>:<div>
                    <button type="button" disabled={reviewBusy} onClick={()=>act(()=>decide('accept',hunk.id))}>{lz('接受','Accept')}</button>
                    <button type="button" disabled={reviewBusy} onClick={()=>act(()=>decide('reject',hunk.id))}>{lz('拒绝','Reject')}</button>
                  </div>}
                </header>
                {hunk.removed&&hunk.decision!=='reject'&&<code data-diff="removed">{hunk.removed.replace(/\r?\n$/,'').split(/\r?\n/).map(line=>`− ${line}`).join('\n')}</code>}
              </div>}
              <div className="eda-reader-gutter">
                <button type="button" tabIndex={-1} className="eda-file-line-number" aria-label={lz(`选择第 ${line} 行`,`Select line ${line}`)}
                  onPointerDown={e=>{if(e.button!==0||reviewLines)return;e.preventDefault();drag.current=e.pointerId;choose(line,e.shiftKey);focus();}}
                  onPointerEnter={e=>{if(drag.current===e.pointerId&&(e.buttons&1))choose(line,true);}}
                  onClick={e=>{if(e.detail===0&&!reviewLines)choose(line,e.shiftKey);}}>{line<= (reviewLines?.length??lineCount)?line:''}</button>
                {folds.has(line)&&!filtered&&!reviewLines&&<button type="button" className="eda-reader-fold" aria-expanded={!folded[line]}
                  aria-label={lz(`折叠或展开第 ${line} 行`,`Toggle fold at line ${line}`)} onClick={()=>toggleFold(line)}>
                  {folded[line]?<IconChevronRight size={12}/>:<IconChevronDown size={12}/>}</button>}
              </div>
              <code onClick={event=>{
                if(!rtl||!(event.ctrlKey||event.metaKey)||!row?.text)return;
                const instance=row.text.match(/^\s*([\w$]+)\s+(?:#\s*\([^;]*\)\s*)?([\w$]+)\s*\(/);
                if(instance&&!/^(?:module|if|else|for|while|function|task)$/.test(instance[1]))act(()=>locate(instance[1]));
              }}>{row&&highlighted(row,matcher,isCurrent?(match?.positions&&!regexPositions?.get(line)?0:match?.within):-1,
                regexPositions?.get(line)??(match?.line===line?match.positions:null),isLog||!!reviewLines)}
                {folded[line]&&!reviewLines&&' …'}</code>
            </div>;
          })}
        </div>
      </div>
      {!!ruler.length&&!reviewLines&&<div className="eda-reader-ruler" aria-hidden="true">{ruler.map(item=><i key={`${item.severity}:${item.line}`}
        data-severity={item.severity} style={{top:`${item.position}%`}}/>)}</div>}
      {showSelection&&!reviewLines&&<div className="eda-reader-selection" style={{top:selectionTop}}>{selectionItems}</div>}
    </div>
    {showTree&&<FileTree source={treeSource} key={treeSource.key} active={active}
      activeFile={displayPath.replaceAll('\\','/')} commands={treeCommands}/>}
    </div>
    <footer className="eda-reader-status">
      <button type="button" aria-keyshortcuts="Control+G Meta+G" onClick={()=>open('jump')}>
        {range&&range[0]!==range[1]?lz(`行 ${range[0]}–${range[1]}（${range[1]-range[0]+1} 行）`,`Ln ${range[0]}–${range[1]} (${range[1]-range[0]+1} lines)`):lz(`行 ${current}`,`Ln ${current}`)}
      </button>
      <span>{label}</span>
      {!rtl&&report.kind!=='diff'&&<div className="eda-reader-problems">{problemButton('error',IconClose)}{problemButton('warning',IconAlert)}</div>}
      {modified&&<time dateTime={meta.modifiedAt}>{lz(`更新于 ${modified}`,`Updated ${modified}`)}</time>}
      {meta?.truncated&&<span data-eda-report-truncated>{lz('已达到读取上限','Read limit reached')}</span>}
      {meta?.longLines>0&&<span data-eda-report-truncated title={lz(`${meta.longLines} 行超过单行读取上限`,`${meta.longLines} lines exceeded the per-line read limit`)}>{lz('长行截断','Long lines clipped')}</span>}
      {watch&&<button type="button" onClick={toggleFollow}>{following?lz('正在跟随','Following'):lz('跳到最新','Jump to latest')}</button>}
      {notice&&<span role={notice.error?'alert':'status'} title={notice.text} className="eda-reader-notice" data-error={notice.error||undefined}>{notice.text}</span>}
    </footer>
  </div>;
}
