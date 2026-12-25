import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {IconChevronDown,IconChevronRight,IconFolder,IconRefresh,IconSearch} from './icons.jsx';
import {FileTypeIcon} from './file-type-icon.jsx';
import {errorMessage} from './bridge.js';
import {lz} from './i18n.js';

const parentOf=path=>path.split('/').slice(0,-1).join('/');
const openParents=file=>{
  const parts=file.split('/').slice(0,-1);
  return new Set(['',...parts.map((_,index)=>parts.slice(0,index+1).join('/'))]);
};

export function FileTree({source,activeFile,active,commands}){
  const [expanded,setExpanded]=useState(()=>openParents(activeFile));
  const [folders,setFolders]=useState({});
  const [query,setQuery]=useState('');
  const [focused,setFocused]=useState(activeFile);
  const [error,setError]=useState(null);
  const pending=useRef(new Map()), rowsRef=useRef(new Map()), revealed=useRef(null);
  const load=async (path,refresh=false)=>{
    if(!refresh&&folders[path]?.rows)return folders[path].rows;
    if(pending.current.has(path))return pending.current.get(path);
    const operation=Promise.resolve().then(()=>source.list(path)).then(folder=>{
      setFolders(old=>({...old,[path]:folder}));
      return folder.rows;
    },failure=>{
      setFolders(old=>({...old,[path]:{error:errorMessage(failure)}}));
      throw failure;
    }).finally(()=>pending.current.delete(path));
    pending.current.set(path,operation);
    return operation;
  };
  const updateFolder=(path,open)=>setExpanded(old=>{
    const next=new Set(old);
    if(open)next.add(path);else next.delete(path);
    return next;
  });
  useEffect(()=>{
    if(!active)return;
    for(const path of expanded)if(!Object.hasOwn(folders,path))void load(path).catch(()=>{});
  },[active,expanded,folders]);
  useEffect(()=>{
    setExpanded(old=>new Set([...old,...openParents(activeFile)]));
    setFocused(activeFile);
  },[activeFile]);
  useLayoutEffect(()=>{
    if(!active||revealed.current===activeFile)return;
    const row=rowsRef.current.get(activeFile);
    if(row){row.scrollIntoView({block:'nearest',inline:'nearest'});revealed.current=activeFile;}
  },[active,activeFile,folders]);
  const match=query.trim().toLocaleLowerCase();
  const rows=[];
  function append(path,depth){
    const folder=folders[path];
    if(!folder?.rows){
      if(!match)rows.push({kind:'notice',path,depth,error:folder?.error});
      return false;
    }
    for(const entry of folder.rows){
      const nameMatches=entry.name.toLocaleLowerCase().includes(match);
      const open=entry.kind==='directory'&&(expanded.has(entry.path)||Boolean(match&&folders[entry.path]?.rows));
      const before=rows.length;
      rows.push({...entry,depth,open});
      if(open)append(entry.path,depth+1);
      if(match&&!nameMatches&&rows.length===before+1)rows.pop();
    }
    if(folder.truncated&&!match)rows.push({kind:'notice',path,depth,truncated:true});
    return true;
  }
  append('',0);
  const selectable=rows.filter(row=>row.kind!=='notice');
  const tabStop=selectable.some(row=>row.path===focused)?focused:
    selectable.find(row=>row.path===activeFile)?.path??selectable[0]?.path;
  const focusPath=path=>{if(path){setFocused(path);rowsRef.current.get(path)?.focus();}};
  const openFile=async path=>{
    setError(null);
    try {return await source.open(path);}
    catch(failure){setError(errorMessage(failure));throw failure;}
  };
  useLayoutEffect(()=>{
    if(!commands||!active)return;
    commands.current=async args=>{
      if(args.tool==='tree-state')return {query,rows:selectable.map(({path,name,kind,open,previewable})=>({path,name,kind,open,previewable}))};
      if(args.tool==='tree-refresh'){await Promise.all([...expanded].map(path=>load(path,true)));return {refreshed:true};}
      if(args.tool==='tree-filter'){setQuery(args.query??'');return {query:args.query??''};}
      const path=args.path??'';
      const entry=selectable.find(item=>item.path===path);
      if(args.tool==='tree-open'&&entry?.kind==='file'){
        if(entry.previewable===false)throw Error(lz('代码查看器无法预览此文件类型','The code viewer cannot preview this file type'));
        return openFile(path);
      }
      if(['tree-expand','tree-collapse'].includes(args.tool)&&entry?.kind==='directory'){
        const open=args.tool==='tree-expand';
        updateFolder(path,open);
        if(open)await load(path);
        return {path,expanded:open};
      }
      throw Error(lz('文件或目录不在当前文件树中','This file or folder is unavailable in the current tree'));
    };
    return ()=>{commands.current=null;};
  });
  const keydown=(event,row)=>{
    const at=selectable.indexOf(row);
    let next;
    switch(event.key){
      case 'ArrowDown':next=selectable[at+1]?.path;break;
      case 'ArrowUp':next=selectable[at-1]?.path;break;
      case 'Home':next=selectable[0]?.path;break;
      case 'End':next=selectable.at(-1)?.path;break;
      case 'ArrowRight':
        if(row.kind==='directory'&&!row.open)updateFolder(row.path,true);
        else if(row.open&&selectable[at+1]?.depth>row.depth)next=selectable[at+1].path;
        break;
      case 'ArrowLeft':
        if(row.open&&!match)updateFolder(row.path,false);else next=parentOf(row.path);
        break;
      default:return;
    }
    event.preventDefault();event.stopPropagation();focusPath(next);
  };
  return <aside className="eda-file-tree" aria-label={lz('文件树','File tree')} data-eda-file-tree>
    <div className="eda-file-tree-header">
      <div className="eda-file-tree-root" title={source.label}><IconFolder size={15}/><strong>{source.label}</strong></div>
      <button type="button" className="eda-reader-icon" title={lz('刷新目录','Refresh folders')} aria-label={lz('刷新目录','Refresh folders')}
        onClick={()=>{void Promise.allSettled([...expanded].map(path=>load(path,true)));}}><IconRefresh size={13}/></button>
    </div>
    <label className="eda-file-tree-filter" title={lz('筛选已加载目录中的文件','Filter files in loaded folders')}>
      <IconSearch size={13}/>
      <input value={query} maxLength={200} onChange={event=>setQuery(event.target.value)} placeholder={lz('筛选文件…','Filter files…')}
        aria-label={lz('筛选文件','Filter files')} onKeyDown={event=>{
          if(event.key==='Escape'&&query){event.preventDefault();event.stopPropagation();setQuery('');}
          if(event.key==='ArrowDown'&&tabStop){event.preventDefault();focusPath(tabStop);}
        }}/>
    </label>
    {error&&<p className="eda-file-tree-note" role="alert">{error}</p>}
    <div className="eda-file-tree-rows" role="tree" aria-label={source.label}>
      {!rows.length&&<p className="eda-file-tree-note" role="status">{match?lz('无匹配文件','No matching files'):lz('此目录为空','This folder is empty')}</p>}
      {rows.map(row=>{
        const style={'--tree-depth':Math.min(row.depth,10)};
        if(row.kind==='notice')return <div className="eda-file-tree-note" style={style} key={'status:'+row.path}>
          {row.truncated?<span role="status">{lz('此目录仅显示部分文件','Showing part of this folder')}</span>:
            row.error?<><span role="alert">{row.error}</span><button type="button" onClick={()=>void load(row.path,true).catch(()=>{})}>{lz('重试','Retry')}</button></>:
            <span role="status">{lz('正在读取…','Loading…')}</span>}
        </div>;
        const folder=row.kind==='directory';
        const Chevron=row.open?IconChevronDown:IconChevronRight;
        return <button type="button" role="treeitem" aria-level={row.depth+1} aria-expanded={folder?row.open:undefined} aria-disabled={row.previewable===false||undefined}
          aria-selected={!folder&&row.path===activeFile} aria-current={!folder&&row.path===activeFile?true:undefined}
          data-tree-path={row.path} tabIndex={row.path===tabStop?0:-1} style={style} key={row.path}
          title={row.previewable===false?lz(`${row.path}（无文本预览）`,`${row.path} (No text preview)`):row.path}
          ref={node=>{if(node)rowsRef.current.set(row.path,node);else rowsRef.current.delete(row.path);}}
          onFocus={()=>setFocused(row.path)} onKeyDown={event=>keydown(event,row)}
          onClick={()=>{if(folder)updateFolder(row.path,!expanded.has(row.path));else if(row.previewable!==false)void openFile(row.path).catch(()=>{});}}>
          {folder?<><Chevron size={11}/><IconFolder size={15}/></>:<><span className="eda-file-tree-indent"/><FileTypeIcon name={row.name}/></>}
          <span>{row.name}</span>
        </button>;
      })}
    </div>
  </aside>;
}
