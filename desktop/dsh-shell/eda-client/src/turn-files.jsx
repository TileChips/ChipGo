import React, {useEffect,useState} from 'react';
import {IconFile} from './icons.jsx';
import {lz} from './i18n.js';

export async function readTurnChange(resource,sessionId,seq,index,signal) {
  const params=new URLSearchParams({sessionId,seq:String(seq)});
  if(index!==undefined)params.set('index',String(index));
  const response=await fetch('api/changes.'+resource+'?'+params,{signal,cache:'no-store'});
  if(!response.ok)throw Error(lz('这轮改动的记录暂不可用。','This turn’s change record is unavailable.'));
  return response.json();
}

export function diffText(diff) {
  if(diff.kind==='binary')return lz('二进制文件发生变更。','Binary file changed.');
  if(diff.kind==='oversized')return lz('文件超出逐行比较范围。','This file exceeds the line comparison limit.');
  if(diff.kind!=='text' || !Array.isArray(diff.hunks))throw Error(lz('无法读取差异。','Could not read the diff.'));
  const lines=[];
  if(diff.coarse)lines.push(lz('整文件比较','Whole-file comparison'));
  for(const hunk of diff.hunks){
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for(const line of hunk.lines)lines.push(line);
  }
  return lines.join('\n') || lz('没有文本差异。','No textual differences.');
}

function Counts({added,deleted}) {
  return <span className="eda-change-counts"><span>+{added}</span><span>−{deleted}</span></span>;
}

function Changes({sessionId,seq,sidebar}) {
  const [summary,setSummary]=useState(null),[error,setError]=useState(''),[expanded,setExpanded]=useState(false),[retry,setRetry]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    readTurnChange('summary',sessionId,seq,undefined,abort.signal).then(setSummary,e=>{if(!abort.signal.aborted)setError(e.message);});
    return ()=>abort.abort();
  },[sessionId,seq,retry]);
  if (!summary && !error) return null;
  if (summary?.files.length === 0) return null;
  const files=summary?.files || [];
  return <section className="eda-card eda-chat-changes" data-eda-turn-changes={seq}>
    <header><span className="eda-card-head-icon"><IconFile size={16}/></span><strong>{lz('文件改动','File changes')}</strong>{summary && <span className="eda-change-total">{summary.total}</span>}
      {summary && <Counts added={summary.added} deleted={summary.deleted}/>}</header>
    {(expanded ? files : files.slice(0,4)).map((file,index)=><button type="button" key={file.path} className="eda-chat-change-row"
      title={file.display} onClick={()=>{setError('');sidebar.openChange(sessionId,seq,index).catch(e=>setError(e.message));}}>
      <span className="eda-change-path" dir="auto">{file.display}</span>
      {file.binary || file.oversized
        ? <span className="eda-change-type">{file.binary?lz('二进制文件','Binary file'):lz('大文件','Large file')}</span>
        : <Counts added={file.added} deleted={file.deleted}/>}
    </button>)}
    {files.length>4 && <button type="button" className="eda-btn eda-btn-sm" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      {expanded?lz('收起','Show less'):lz(`查看全部 ${files.length} 个文件`,`Show all ${files.length} files`)}</button>}
    {error && <p role="alert">{error} {!summary && <button className="eda-btn" onClick={()=>{setError('');setRetry(n=>n+1);}}>{lz('重试','Retry')}</button>}</p>}
  </section>;
}

export function TurnFiles({turn,seq,sessionId,sidebar}) {
  const record=turn.data.get('deliverables');
  const [error,setError]=useState('');
  if(!record)return null;
  const paths=[...new Set((record.presented??[]).filter(f=>f.seq<seq).map(f=>f.path))];
  return <>
    {record.changes && <Changes key={sessionId+':'+record.changes.seq} seq={record.changes.seq} sessionId={sessionId} sidebar={sidebar}/>}
    {paths.length>0 && <section className="eda-card eda-chat-changes"><header><span className="eda-card-head-icon"><IconFile size={16}/></span><strong>{lz('交付文件','Delivered files')}</strong></header>
      {paths.map(path=><button className="eda-chat-change-row" type="button" key={path} onClick={()=>sidebar.openPath(sessionId,path).catch(e=>setError(e.message))}>{path}</button>)}
      {error && <p role="alert">{error}</p>}</section>}
  </>;
}
