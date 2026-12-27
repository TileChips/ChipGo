import React, {useEffect, useRef, useState} from 'react';
import {errorMessage, revealPath, sshEvidence} from './bridge.js';
import {fmtBytes} from './format.mjs';
import {lz} from './i18n.js';
import {TableRegion} from './surfaces.jsx';

export function SshArtifacts({sessionId,runId,actions}) {
  const panel = useRef(null);
  const [query,setQuery] = useState('');
  const [page,setPage] = useState(null);
  const [busy,setBusy] = useState(null);
  const [notice,setNotice] = useState(null);
  const [downloaded,setDownloaded] = useState({});

  useEffect(()=>{
    actions.current = ()=>{
      panel.current.open = true;
      panel.current.scrollIntoView({block:'nearest'});
      return {open:true};
    };
    return ()=>{actions.current=null;};
  },[actions]);

  const request = async (action, args) => {
    setBusy(action);
    setNotice(null);
    try {
      const result = await sshEvidence({sessionId,runId,action,...args});
      if (action === 'list') setPage(result);
      else {
        setDownloaded(previous=>({...previous,[args.path]:result.absolutePath}));
        setNotice({text:lz('文件已保存到本地运行目录。','File saved to the local run directory.')});
      }
    } catch (error) {
      setNotice({error:true,text:errorMessage(error)});
    } finally {
      setBusy(null);
    }
  };

  return <details ref={panel} className="eda-card" data-eda-ssh-evidence
    onToggle={event=>{if(event.currentTarget.open && !page && !busy)void request('list',{});}}>
    <summary>{lz('SSH 远端文件','SSH remote files')}</summary>
    <div className="eda-stack" aria-busy={!!busy}>
      <form className="eda-row" onSubmit={event=>{event.preventDefault();void request('list',{query});}}>
        <input className="eda-input" type="search" aria-label={lz('按路径筛选','Filter by path')}
          placeholder={lz('按路径筛选，例如 cts 或 window.vcd','Filter by path, e.g. cts or window.vcd')}
          value={query} onChange={event=>setQuery(event.target.value)}/>
        <button className="eda-btn eda-btn-sm" disabled={!!busy} type="submit">{lz('筛选','Filter')}</button>
        <button className="eda-btn eda-btn-sm eda-btn-outline" disabled={!!busy}
          type="button" onClick={()=>void request('list',{query,refresh:true})}>{lz('更新远端索引','Refresh remote index')}</button>
      </form>
      {notice && <p className="eda-hint eda-environment-detail" role={notice.error?'alert':'status'}>{notice.text}</p>}
      {busy==='list' && <p className="eda-hint" role="status">{lz('正在加载文件清单…','Loading file index…')}</p>}
      {page && page.files.length===0 && <p className="eda-hint">{page.indexed
        ? lz('没有匹配的远端文件。','No matching remote files.')
        : lz('暂无本地索引，可更新远端索引。','The local index is empty. Refresh it from the server.')}</p>}
      {page?.files.length>0 && <>
        <TableRegion label={lz('SSH 远端文件','SSH remote files')}>
          <table className="eda-table"><thead><tr><th scope="col">{lz('文件','File')}</th>
            <th scope="col">{lz('大小','Size')}</th><th scope="col">{lz('操作','Action')}</th></tr></thead>
            <tbody>{page.files.map(file=><tr key={file.path}>
              <td><span className="eda-environment-detail">{file.path}</span></td><td>{fmtBytes(file.bytes)}</td>
              <td>{downloaded[file.path]
                ? <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>void revealPath(downloaded[file.path])
                  .catch(error=>setNotice({error:true,text:errorMessage(error)}))}>{lz('定位文件','Show file')}</button>
                : <button className="eda-btn eda-btn-sm eda-btn-outline" disabled={!!busy}
                  onClick={()=>void request('download',{path:file.path})}>{lz('下载','Download')}</button>}</td>
            </tr>)}</tbody>
          </table>
        </TableRegion>
        {page.total>40 && <div className="eda-row">
          <button className="eda-btn eda-btn-sm" disabled={!!busy || !page.offset}
            onClick={()=>void request('list',{query,offset:Math.max(0,page.offset-40)})}>{lz('上一页','Previous')}</button>
          <span>{page.offset+1}–{page.offset+page.files.length} / {page.total}</span>
          <button className="eda-btn eda-btn-sm" disabled={!!busy || page.offset+page.files.length>=page.total}
            onClick={()=>void request('list',{query,offset:page.offset+40})}>{lz('下一页','Next')}</button>
        </div>}
      </>}
    </div>
  </details>;
}
