import {dshDom} from './dsh-dom.mjs';
import React, {createContext, useEffect, useLayoutEffect, useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {FileButton} from './reader/controls.jsx';
import {ReportReader,fileLanguage} from './reader/report-reader.jsx';
import {FileTree} from './file-tree.jsx';
import {baseName} from './bridge.js';
import {IconClose,IconMore,IconExpand,IconFolder} from './icons.jsx';
import {lz} from './i18n.js';
import {rightbarMode} from './rightbar-layout.js';
import {documentFormat,SidebarDocument} from './sidebar-document.jsx';

export const FileSidebarContext = createContext(null);
export const fileTabKey = file => file.tabKey ?? file.absolutePath ?? file.path;

export function OpenFileSidebarButton({onOpen}) {
  return <button type="button" className="eda-btn eda-btn-outline" data-eda-open-file-sidebar onClick={onOpen}>
    {lz('在右侧栏打开', 'Open in right sidebar')}
  </button>;
}


export function FileSidebar({files,file,fullscreen,onToggleFullscreen,onClose,onSelect,onCloseTab,actions,onCite,onProbe,onCompare,readerOptions,emptyTreeSource,emptyMessage}){
  const panel=useRef(null),tools=useRef(null);
  const [treeOpen,setTreeOpen]=useState(Boolean(emptyTreeSource));
  const [sourceTabs,setSourceTabs]=useState({});
  const [browse,setBrowse]=useState(false);
  useEffect(()=>setBrowse(false),[file]);
  const raw=document=>sourceTabs[fileTabKey(document)] ?? Boolean(document.view?.line);
  const preview=document=>documentFormat(document) && !raw(document);
  useEffect(()=>{
    const frame=requestAnimationFrame(()=>{
      panel.current?.querySelector('[role=tab][aria-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
      if(!panel.current||document.activeElement?.closest('.eda-file-tab-list'))return;
      panel.current.querySelector('.eda-file-document:not([hidden]) .eda-report-scroll')?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[file]);
  const dock=document.querySelector(`${dshDom.frame} > [data-rightbar-col]`);
  useEffect(()=>{
    const element=panel.current;
    if(!element)return;
    const command=event=>{
      if(event.detail==='fullscreen')onToggleFullscreen(rightbarMode()!=='fullscreen');
      if(event.detail==='close'){
        if(file)onCloseTab(fileTabKey(file));
        if(files.length<=1)onClose();
      }
    };
    element.addEventListener('chipgo-file-command',command);
    return ()=>element.removeEventListener('chipgo-file-command',command);
  },[dock,file,files.length,onClose,onCloseTab,onToggleFullscreen]);
  const browseSource=file && file.kind!=='manual' && preview(file)?readerOptions?.(file)?.treeSource:null;
  const selected=files.indexOf(file);
  const ownReaderCommands=useRef(null), treeCommands=useRef(null), documentCommands=useRef(null);
  const readerCommands=actions??ownReaderCommands;
  useLayoutEffect(()=>{
    const element=panel.current;
    if(!element)return;
    const invoke=async args=>{
      if(args.action==='state')return {
        open:true,
        files:files.map(item=>({path:item.path,key:fileTabKey(item),kind:item.kind})),
        selected: file ? fileTabKey(file) : null,
        display: !file || browse ? 'tree' : preview(file) ? 'preview' : 'source',
        document: !browse && documentCommands.current ? await documentCommands.current({action:'state'}) : null,
        reader: !browse && readerCommands.current ? await readerCommands.current({action:'report-view-state'}) : null,
      };
      if(args.action==='select-tab' || args.action==='close-tab'){
        const item=files[args.index];
        if(!item)throw Error(lz('文件标签不存在','File tab is unavailable'));
        const key=fileTabKey(item);
        if(args.action==='select-tab')onSelect(key);else onCloseTab(key);
        return {key};
      }
      if(args.action==='display'){
        if(args.mode==='tree' && browseSource)setBrowse(true);
        else if(args.mode==='preview' && file && preview(file))setBrowse(false);
        else if(file && !file.manualId && documentFormat(file)==='markdown' && args.mode!=='tree'){
          setBrowse(false);
          setSourceTabs(previous=>({...previous,[fileTabKey(file)]:args.mode==='source'}));
        }else throw Error(lz('当前文件不支持该显示模式','This display mode is unavailable for the current file'));
        return {mode:args.mode};
      }
      if(args.action.startsWith('document-')){
        if(!documentCommands.current)throw Error(lz('请先打开文档预览','Open a document preview first'));
        return documentCommands.current(args);
      }
      if(args.action==='report-tools' && args.tool.startsWith('tree-') && treeCommands.current)
        return treeCommands.current(args);
      if(!readerCommands.current)throw Error(lz('请先打开文本文件或源码视图','Open a text file or switch to Source first'));
      return readerCommands.current(args);
    };
    const command=event=>{event.detail.result=invoke(event.detail.args);};
    element.addEventListener('chipgo-file-viewer',command);
    return ()=>element.removeEventListener('chipgo-file-viewer',command);
  });
  if(!dock)return null;

  const choose=next=>{
    if(files[next])onSelect(fileTabKey(files[next]));
  };
  return createPortal(<aside ref={panel} className="eda-file-sidebar eda-reader-shell" data-eda-file-sidebar data-sidebar-right-open=""
    data-sidebar-right-panel={fullscreen?'fullscreen':'push'} aria-label={lz('文件查看器','File viewer')}
    onKeyDown={event=>{
      if(event.isComposing)return;
      const mod=event.ctrlKey||event.metaKey;
      const key=event.key.toLowerCase();
      if(mod&&key==='w'&&file){
        event.preventDefault();event.stopPropagation();onCloseTab(fileTabKey(file));
        if(files.length===1)onClose();
      }
      else if(mod&&key==='tab'&&files.length){event.preventDefault();event.stopPropagation();choose((selected+(event.shiftKey?-1:1)+files.length)%files.length);}
      else if(key==='escape')event.stopPropagation();
    }}>
    <header className="eda-file-sidebar-head">
      {!files.length && emptyTreeSource ? <strong>{lz('项目文件','Project files')}</strong> : <div className="eda-file-tab-space">
        <div className="eda-file-tab-list" role="tablist" aria-label={lz('已打开的文件','Open files')}>
          {files.map(document=>{
            const index=files.indexOf(document),key=fileTabKey(document),active=document===file,name=document.titles?.[lz('zh','en')]||baseName(document.path);
            return <div className="eda-reader-tab" data-active={active||undefined} key={key} onMouseDown={event=>{
              if(event.button===1)event.preventDefault();
            }} onAuxClick={event=>{
              if(event.button!==1)return;
              event.preventDefault();event.stopPropagation();onCloseTab(key);
            }}>
              <button type="button" role="tab" tabIndex={active?0:-1} id={`eda-file-tab-${index}`} aria-controls={`eda-file-document-${index}`}
                aria-selected={active} title={document.manualId?name:document.absolutePath || document.path} onClick={()=>choose(index)} onKeyDown={event=>{
                  const key=event.key;
                  if(!['Home','End','ArrowLeft','ArrowRight','Delete'].includes(key))return;
                  event.preventDefault();
                  if(key==='Delete'){onCloseTab(fileTabKey(document));return;}
                  const next=key==='Home'?0:key==='End'?files.length-1:(index+(key==='ArrowRight'?1:-1)+files.length)%files.length;
                  choose(next);requestAnimationFrame(()=>panel.current?.querySelector(`#eda-file-tab-${next}`)?.focus());
                }}><span className="eda-reader-lang" aria-hidden="true" data-language={fileLanguage(document)[0]}>{fileLanguage(document)[0]}</span><span>{name}</span></button>
              <FileButton label={lz(`关闭 ${name}`,`Close ${name}`)} icon={IconClose} onClick={()=>onCloseTab(key)}/>
            </div>;
          })}
        </div>
      </div>}
      {file?.kind!=='manual' && documentFormat(file)==='markdown' && <button className="eda-btn" onClick={()=>setSourceTabs({...sourceTabs,[fileTabKey(file)]:!raw(file)})}>{raw(file)?lz('预览','Preview'):lz('源码','Source')}</button>}
      {browseSource &&
        <FileButton icon={IconFolder} label={lz('浏览文件','Browse files')} aria-pressed={browse} onClick={()=>setBrowse(!browse)}/>}
      {file && !preview(file) && <FileButton label={lz('文件操作','File actions')} icon={IconMore} onClick={()=>tools.current?.()}/>}
      <FileButton label={lz('切换全屏','Toggle fullscreen')} icon={IconExpand} data-eda-file-fullscreen aria-pressed={fullscreen} onClick={()=>onToggleFullscreen(rightbarMode()!=='fullscreen')}/>
      <FileButton label={lz('关闭右侧栏','Close right sidebar')} icon={IconClose} onClick={onClose}/>
    </header>
    {files.length?files.map((document,index)=><div key={fileTabKey(document)} className="eda-file-document" role="tabpanel"
      id={`eda-file-document-${index}`} aria-labelledby={`eda-file-tab-${index}`} hidden={document!==file}>
      {browse && document===file && browseSource?
        <FileTree source={browseSource} activeFile={file.path} active commands={treeCommands}/>:
        preview(document)?<SidebarDocument file={document} commands={documentCommands} active={document===file}/>:<ReportReader report={document} actions={readerCommands} onCite={document.kind==='diff'?undefined:onCite}
        active={document===file} inSidebar toolsRef={tools} onProbe={onProbe} onCompare={onCompare} treeOpen={treeOpen} setTreeOpen={setTreeOpen} {...readerOptions?.(document)}/>}
    </div>):emptyTreeSource?<FileTree key={emptyTreeSource.key} source={emptyTreeSource} activeFile="" active commands={treeCommands}/>:
      <p className="eda-file-sidebar-empty">{emptyMessage ?? lz('在文件预览中选择「在右侧栏打开」。','Choose “Open in right sidebar” from a file preview.')}</p>}
  </aside>,dock);
}
