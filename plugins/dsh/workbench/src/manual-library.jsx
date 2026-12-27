import React, {useEffect, useRef, useState} from 'react';
import {desktopBridge} from './bridge.js';
import {lz} from './i18n.js';
import {IconFile, IconSearch} from './icons.jsx';
import {Card} from './panels/card.jsx';

const pageSize=12;
const request = args => desktopBridge().manualLibrary(args);
const initial = {query:'',offset:0};

export function ManualLibraryCard({active,actions,onOpen,onClose}) {
  const locale=lz('zh','en');
  const supported=typeof desktopBridge()?.manualLibrary==='function';
  const [view,setView]=useState(initial);
  const [response,setResponse]=useState(null);
  const [error,setError]=useState('');
  const [importing,setImporting]=useState(false);
  const fileInput=useRef(null);
  const root=useRef(null);
  const search=(query='')=>setView({query,offset:0});
  const openSeq=useRef(0);
  useEffect(()=>()=>{++openSeq.current;},[active]);
  const open=async(id,section,offset=0)=>{
    const seq=++openSeq.current;
    const manual=await request({action:'read',id,...(section?{section}:{}),limit:1,locale});
    if(seq!==openSeq.current || !root.current)return;
    onOpen({kind:'manual',format:manual.format,manualId:id,titles:manual.titles,path:manual.title,
      absolutePath:'manual:'+id,view:{section:manual.section,heading:manual.heading,page:manual.page,jump:Boolean(section),offset}});
  };
  useEffect(()=>{
    if(!active || !supported)return;
    let current=true;
    setError('');
    const params={action:'search',query:view.query,limit:pageSize};
    request({...params,locale,offset:view.offset}).then(data=>{
      if(current)setResponse({view,locale,data});
    }).catch(e=>{if(current)setError(e.message);});
    return ()=>{current=false;};
  },[view,locale,active,supported]);
  useEffect(()=>{
    if(!active || !supported)return;
    actions.current=async args=>{
      if(args.action==='manual-open'){await open(args.manualId,args.manualSection);return {opened:true};}
      if(args.action==='manual-close')onClose();
      else search(args.manualQuery);
      root.current?.scrollIntoView({block:'start'});
      return {opened:false};
    };
    return ()=>{actions.current=null;};
  },[actions,active,view.query,supported,locale,onOpen,onClose]);
  const add=async file=>{
    if(!file)return;
    setImporting(true);
    try {
      let payload;
      if(/\.pdf$/i.test(file.name)){
        if(file.size>12*1024*1024)throw Error(lz('PDF 超过 12 MiB','PDF exceeds 12 MiB'));
        const encoded=await new Promise((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(reader.result.split(',')[1]);
          reader.onerror=()=>reject(reader.error);
          reader.readAsDataURL(file);
        });
        payload={action:'import-pdf',name:file.name,encoded};
      }else{
        if(file.size>2097152)throw Error(lz('文件超过 2 MiB','File exceeds 2 MiB'));
        let text;
        try {text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());}
        catch {throw Error(lz('请将文档保存为 UTF-8 文本','Save the document as UTF-8 text'));}
        payload={action:'add',name:file.name,text};
      }
      const {id}=await request(payload);
      search('');
      await open(id);
    } catch(e){setError(e.message);}
    finally {setImporting(false);}
  };
  const data=response?.view===view && response.locale===locale ? response.data : null;
  const page=offset=>setView({...view,offset});
  const pagination=(step,next)=>(view.offset>0||next!=null) && <div className="eda-manual-pagination">
    <button className="eda-btn" disabled={!view.offset} onClick={()=>page(Math.max(0,view.offset-step))}>{lz('上一页','Previous')}</button>
    <button className="eda-btn" disabled={next==null} onClick={()=>page(next)}>{lz('下一页','Next')}</button>
  </div>;
  if(!supported)return null;
  return <div ref={root} data-eda-manual-library="">
    <Card title={lz('工具手册','Tool manuals')} icon={IconFile} extra={<button className="eda-btn" disabled={importing}
      title={lz('导入 Markdown、TXT 或 PDF','Import Markdown, TXT or PDF')}
      onClick={()=>fileInput.current?.click()}>{importing?lz('正在导入…','Importing…'):lz('添加手册','Add manual')}</button>}>
      <input hidden type="file" accept=".md,.txt,.pdf,text/markdown,text/plain,application/pdf" ref={fileInput}
        onChange={e=>{const file=e.target.files[0];e.target.value='';void add(file);}}/>
      <label className="eda-manual-search"><IconSearch size={16}/><input type="search" value={view.query}
          aria-label={lz('搜索工具手册','Search tool manuals')} maxLength={256}
          placeholder={lz('搜索工具、命令或问题','Search tools, commands or diagnostics')} onChange={e=>search(e.target.value)}/></label>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">{lz('正在读取手册…','Loading manuals…')}</p>}
      {data && <>
        {!data.available && <p role="status">{lz('内置手册随工具链下载，请在环境配置中完成安装。','Complete toolchain setup to download the built-in manuals.')}</p>}
        <ul className="eda-manual-list">{data.results.map(row=><li key={row.id+'/'+(row.section||'')}>
          <button onClick={()=>open(row.id,row.section,Math.floor((row.offset||0)/12000)*12000).catch(e=>setError(e.message))}>
            <span><strong>{row.title}</strong>{row.heading && <small>{row.heading}</small>}</span>
            <small>{row.origin==='user'?lz('我的资料','My library'):row.version}</small>
          </button>
          {row.excerpt && <p>{row.excerpt}</p>}
        </li>)}</ul>
        {!data.total && <p>{lz('没有找到匹配的手册','No matching manuals')}</p>}
        {pagination(pageSize,data.next)}
      </>}
    </Card>
  </div>;
}
