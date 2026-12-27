import React from 'react';
import {useEffect, useRef, useState} from 'react';
import {DetailButton} from '../details.jsx';
import {absolutePath} from '../runs.js';
import {DesignInputCode} from '../design-input-code.jsx';
import {tr, lz} from '../i18n.js';
import {fmtBytes} from '../format.mjs';
import {baseName, errorMessage, joinPath, layoutWindow, openPath, revealPath} from '../bridge.js';
import {LayoutViewport, layoutSourceLabel, useLayoutPreview} from '../layout-surface.jsx';
import {WorkbenchSelect} from '../workbench-select.jsx';
import {IconExpand, IconFolder, IconLayers, IconMore, IconPackage, IconRefresh} from '../icons.jsx';

import {Card,useActionNote,Note} from '../panels/card.jsx';

function ArtifactTile({kind, entry, runDir, readFile, imageUrl}) {
  const [preview, setPreview] = useState(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const load = async () => {
    const current = ++request.current;
    if (!['def', 'lef', 'nl', 'sdc'].includes(kind)) return;
    setPreview({status:'loading'});
    try {
      if (typeof readFile !== 'function') throw Error(lz('文件读取暂不可用', 'File reading is unavailable'));
      const loaded = await readFile(entry.path);
      if (current === request.current) setPreview({status:'ok', ...loaded});
    } catch (error) { if (current === request.current) setPreview({status:'error', error:errorMessage(error)}); }
  };
  const [note, , action] = useActionNote();
  return <DetailButton id={`artifact-${kind}`} title={baseName(entry.path)} className="eda-artifact" data-eda-artifact={kind} onOpen={() => void load()}
    footerActions={<>
      <button type="button" className="eda-btn eda-btn-outline" disabled={!runDir} onClick={() => void action(() => openPath(joinPath(runDir, entry.path)), lz('已请求关联查看器','Requested associated viewer'))}>{lz('在关联应用中打开','Open in associated app')}</button>
      <button type="button" className="eda-btn eda-btn-outline" disabled={!runDir} onClick={() => void action(() => revealPath(joinPath(runDir, entry.path)), lz('已定位文件','File revealed'))}>{lz('定位文件','Reveal file')}</button>
    </>}
    sidebarPreview={preview?.status==='ok' ? {...preview,path:entry.relPath || entry.path,absolutePath:preview.path,kind:'code'} : null}
    trigger={<><span className="eda-artifact-kind">{kind.toUpperCase()}</span><span className="eda-artifact-path" title={entry.path}>{baseName(entry.path)}</span><span className="eda-artifact-size">{fmtBytes(entry.bytes)}</span></>}>
    <dl className="eda-defs eda-artifact-facts">
      <div><dt>{lz('文件路径','File path')}</dt><dd>{entry.path}</dd></div>
      <div><dt>{lz('文件大小','File size')}</dt><dd>{fmtBytes(entry.bytes)}</dd></div>
      {entry.sha256 && <div><dt>SHA256</dt><dd>{entry.sha256}</dd></div>}
    </dl>
    <Note note={note}/>
    {kind === 'gds' && imageUrl && <div className="eda-artifact-layout"><img src={imageUrl} alt={lz('GDS 版图','GDS layout')}/></div>}
    {preview?.status === 'loading' && <p role="status">{lz('正在读取…','Reading…')}</p>}
    {preview?.status === 'error' && <p role="alert">{preview.error}</p>}
    {preview?.status === 'ok' && <><div data-eda-artifact-preview><DesignInputCode text={preview.text} fileName={entry.relPath || entry.path || entry.name} emptyLabel={lz('（空文件）','(empty file)')}/></div>{preview.truncated && <p>{lz('已截取预览','Preview truncated')}</p>}</>}
  </DetailButton>;
}

/** Layout preview and deliverable files for the selected run. */
export function DeliveryPanel({run, layout, workspace, onRefresh, readArtifactFile, inspection, openLayoutWindow, visible, onOpenReport, onLocations}) {
  const [error,setError]=useState(null);
  const menu=useRef(null);
  const menuTrigger=useRef(null);
  const attempt = Number.isInteger(run?.attempts) ? 'attempt-'+String(run.attempts).padStart(2,'0') : null;
  const runDir = run?.evidenceDir && workspace ? absolutePath(workspace,run.evidenceDir) : '';
  const preview = useLayoutPreview({run,layout:inspection.checkpoint?null:layout,
    visible:visible && !inspection.checkpoint && inspection.mode==='preview',onRefresh,dir:inspection.dir,attempt});
  const imageUrl = !inspection.checkpoint && preview.thumbnail?.url;
  const vector = inspection.model && (inspection.mode==='interactive' || !imageUrl);
  const source = vector ? (inspection.source?.adapter || layoutSourceLabel(inspection.source?.geometry)) : imageUrl ? lz('GDS 预览','GDS preview') : null;
  const context = [run.top || run.benchmark, run.id, attempt,
    inspection.selectedStage || inspection.latestLabel,
    vector && inspection.heatmap==='density' ? lz('布局密度','Placement density') :
      vector && inspection.heatmap==='congestion' ? lz('布线拥塞','Routing congestion') : source,
  ].filter(Boolean).join(' · ');
  const expand = async () => {
    if (vector) {
      const upgrade=inspection.canDownload && inspection.source?.sampled;
      const model=upgrade ? await inspection.loadCheckpoint() : inspection.model;
      const {hidden,heatmap,markers}=inspection;
      const focus=upgrade ? null : inspection.focus;
      const {die,units,layers,nets,instances,lod,overflowMax,chunks,folder,truncated}=model;
      return layoutWindow('open',{context,locale:lz('zh','en'),chunkDirectory:folder?absolutePath(workspace,folder):undefined,inspection:{
        model:{die,units,layers,instancePages:model.instancePages,nets:folder?[]:nets,instances:folder?[]:instances,lod,overflowMax,chunks,truncated,[heatmap]:model[heatmap]},
        hidden,heatmap,focus,markers:markers.map(({x,y})=>({x,y})),
      }});
    }
    if (imageUrl) return layoutWindow('open',{context,locale:lz('zh','en'),bytes:preview.thumbnail.bytes});
    throw Error(lz('当前没有可放大的版图','No layout is available to enlarge'));
  };
  useEffect(()=>{
    openLayoutWindow.current=expand;
    return ()=>{openLayoutWindow.current=null;};
  },[openLayoutWindow,context,vector,inspection.model,inspection.hidden,inspection.heatmap,inspection.focus,inspection.markers,inspection.canDownload,inspection.source,preview.thumbnail]);

  function toggleMenu() {
    const panel=menu.current;
    if (panel.matches(':popover-open')) { panel.hidePopover(); return; }
    const trigger=menuTrigger.current.getBoundingClientRect();
    panel.style.top=Math.min(trigger.bottom+4,window.innerHeight-100)+'px';
    panel.style.right=Math.max(8,window.innerWidth-trigger.right)+'px';
    panel.showPopover();
    panel.querySelector('button')?.focus();
  }
  function act(operation) {
    setError(null);
    void Promise.resolve().then(operation).catch(reason=>setError(reason.message));
  }
  const toolbar=<div className="eda-layout-header-actions">
    {inspection.stageViews.length>0 && <WorkbenchSelect id="layoutCheckpoint" label={lz('版图检查点','Layout checkpoint')}
      value={inspection.selectedStage} onChange={inspection.selectStage}
      options={[{id:'',label:inspection.latestLabel},...inspection.stageViews.map(item=>({id:item.stage,label:item.adapter ? item.stage+' · '+item.adapter : layoutSourceLabel((item.odb || item.remoteStamp || item.cached) ? item.odbPath : item.path)}))]}/>}
    {source && !inspection.stageViews.length && <span className="eda-layout-source" data-eda-layout-source title={inspection.source?.geometry || source}>{source}</span>}
    <div className="eda-layout-modes" role="group" aria-label={lz('版图模式','Layout mode')}>
      <button type="button" aria-pressed={inspection.mode==='preview'} onClick={inspection.preview}>{lz('预览','Preview')}</button>
      <button type="button" aria-pressed={inspection.mode==='interactive'} disabled={!inspection.available} onClick={()=>{void inspection.open().catch(()=>{});}}>{lz('交互','Interactive')}</button>
    </div>
    <button type="button" className="eda-layout-header-icon" data-eda-layout-expand disabled={!vector && !imageUrl}
      title={lz('放大查看','Enlarge layout')} aria-label={lz('放大查看','Enlarge layout')} onClick={()=>act(expand)}>
      <IconExpand size={16}/>
    </button>
    {(runDir || !inspection.checkpoint && preview.stale) && <>
      <button ref={menuTrigger} type="button" className="eda-layout-header-icon" aria-label={lz('更多版图操作','More layout actions')}
        title={lz('更多版图操作','More layout actions')} onClick={toggleMenu}><IconMore size={17}/></button>
      <div popover="auto" ref={menu} className="eda-layout-menu">
        {!inspection.checkpoint && preview.stale && !preview.running && <button type="button" onClick={()=>{menu.current.hidePopover();void preview.render();}}><IconRefresh size={14}/>{lz('生成版图预览','Render preview')}</button>}
        {runDir && <button type="button" onClick={()=>{menu.current.hidePopover();act(()=>openPath(runDir));}}><IconFolder size={14}/>{lz('打开运行目录','Open run directory')}</button>}
      </div>
    </>}
  </div>;
  const delivery=run?.agentCore?.deliveryValid&&run.agentCore.delivery;
  const pinned=delivery&&/^dsh-[a-z0-9-]+$/i.test(delivery.tag);
  const artifacts=pinned?delivery.artifacts??{}:run?.agentCore?.deliveryValid===false?{}:run?.artifacts??{};
  const deliveryDir=pinned&&workspace?absolutePath(workspace,'desktop/eda/.runtime/runs/'+delivery.tag):runDir;
  const same=!pinned||delivery.runId===run.id&&delivery.attempt===run.attempts;
  const gdsList=['gds','def','lef','nl','odb','sdc'].filter(kind=>artifacts[kind]?.path);
  return (
    <div className="eda-stack">
      <div className="eda-grid eda-delivery-pair" data-eda-delivery-pair>
        <Card title={lz('版图','Layout')} icon={IconLayers} className="eda-implementation-card" extra={toolbar} data-eda-workbench-implementation>
          <div className="eda-layout-frame" data-eda-impl-layout>
            <LayoutViewport viewKey={inspection.key} inspection={inspection} preview={inspection.checkpoint?{}:preview} metadata={layout?.metadata}
              onLog={file=>onOpenReport?.(attempt+'/'+file)} onLocations={onLocations}/>
            {error && <div className="eda-layout-message" role="alert">{error}</div>}
          </div>
        </Card>
          <Card title={tr('wbpanel.delivery.artifacts', 'Artifacts')} icon={IconPackage} className="eda-artifacts-card" data-eda-workbench-artifacts>
            {pinned&&<p>{lz('已选交付','Selected delivery')} · {delivery.runId} / #{delivery.attempt} · {delivery.snapshot.slice(0,12)}</p>}
            {gdsList.length === 0 ? (
              <div className="eda-empty">
                <strong>{tr('wbpanel.delivery.noArtifacts', 'No artifacts yet')}</strong>
              </div>
            ) : (
              <div className="eda-artifact-grid">
                {gdsList.map(kind => {
                  const entry = artifacts[kind] || {};
                  return (
                    <ArtifactTile key={`${delivery?.snapshot??run.id}-${kind}`} kind={kind} entry={entry} runDir={deliveryDir} readFile={p=>readArtifactFile(p,delivery?.snapshot)} imageUrl={same?imageUrl:null}/>
                  );
                })}
              </div>
            )}
          </Card>
      </div>
    </div>
  );
}
