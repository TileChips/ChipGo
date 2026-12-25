import React,{useEffect,useLayoutEffect,useState} from 'react';
import {desktopBridge} from './bridge.js';
import {lz} from './i18n.js';

export function TrajectoryToolList(props) {
  return <Catalog key={props.sessionId+':'+props.callId} {...props}/>;
}

const catalogControls=new Map();
export function selectToolCatalog(callId,source,query) {
  return catalogControls.get(callId)?.(source,query);
}

function Catalog({sessionId,callId,recorded,renderTools}) {
  const [source,setSource]=useState('registered');
  const [query,setQuery]=useState('');
  const [registry,setRegistry]=useState(null);
  const [error,setError]=useState(null);
  const [retry,setRetry]=useState(0);
  useLayoutEffect(()=>{
    catalogControls.set(callId,(next,search)=>{
      if(next==='recorded'&&!recorded)throw Error('Tool snapshot unavailable for this call');
      if(next!==undefined)setSource(next);
      if(search!==undefined)setQuery(search);
    });
    return ()=>catalogControls.delete(callId);
  },[callId,recorded]);
  useEffect(()=>{
    if(source!=='registered'||registry)return;
    let active=true;
    setError(null);
    (async()=>{
      const bridge=desktopBridge();
      if(!bridge?.toolCatalog)throw Error('catalog-bridge-missing');
      const result=await bridge.toolCatalog(sessionId);
      const tools=Array.isArray(result)?result:result?.tools;
      if(!Array.isArray(tools))throw Error('Catalog unavailable');
      if(active)setRegistry({tools,scope:result.scope??'all'});
    })().catch(reason=>{
      if(active)setError(/catalog-bridge-missing|No handler registered/i.test(reason.message)?'restart':'unavailable');
    });
    return ()=>{active=false;};
  },[source,registry,sessionId,retry]);
  const tools=source==='recorded'?recorded:registry?.tools;
  const search=query.trim().toLowerCase();
  const shown=tools?.filter(tool=>!search||(tool.name+' '+tool.description).toLowerCase().includes(search));
  return <section className="eda-trajectory-tools" data-eda-tool-list={source} data-call-id={callId} data-tool-count={tools?.length} data-tool-query={query} data-tool-matches={shown?.length} data-catalog-error={error||undefined}>
    <div className="eda-trajectory-tools-bar">
      <strong>{source==='recorded'?lz('调用时可用','Available at call time'):registry?.scope==='eda'?lz('已注册 EDA 工具','Registered EDA tools'):lz('已注册工具','Registered tools')}{tools && ' ('+tools.length+')'}</strong>
      {recorded && <button type="button" onClick={()=>setSource(source==='recorded'?'registered':'recorded')}>
        {source==='recorded'?lz('查看已注册工具','View registered tools'):lz('查看调用时工具','View tools at call time')}</button>}
    </div>
    <input type="search" className="eda-input" aria-label={lz('搜索工具','Search tools')} placeholder={lz('搜索工具','Search tools')} value={query} onChange={e=>setQuery(e.target.value)}/>
    {shown ? shown.length?renderTools(shown):<p role="status">{search?lz('没有匹配的工具','No matching tools'):lz('没有可用工具','No tools available')}</p>
      :error==='restart'?<p role="status">{lz('请重新启动 ChipGO 以加载工具注册表。','Restart ChipGO to load the tool registry.')}</p>
      :error?<p role="status">{lz('无法读取工具列表。','Could not load the tool list.')} <button type="button" onClick={()=>setRetry(n=>n+1)}>{lz('重试','Retry')}</button></p>
      :<p role="status">{lz('正在读取工具列表…','Loading tools…')}</p>}
  </section>;
}
