import React, {useEffect, useId, useMemo, useRef, useState} from 'react';
import {desktopBridge, renderLayout} from './bridge.js';
import {fmt, metricUnit} from './format.mjs';
import {IconClose, IconLayers, IconSearch, IconTrend} from './icons.jsx';
import {lz} from './i18n.js';
import {COLORS, heatRamps} from './layout-drawing.mjs';
import {layerIds, LayoutCanvas} from './layout-inspection.jsx';
import {fitLayout, focusLayout, layoutCoordinates, layoutHitIndex, layoutScale, maxLayoutZoom, panLayout, showsLayoutDetails, visibleLayoutBounds, zoomLayout} from './layout-view.mjs';
import {getViewOptions, setViewOptions, useViewOption} from './view-options.js';

const currentView=()=>{
  const {layoutZoom,layoutPanX,layoutPanY}=getViewOptions();
  return {zoom:layoutZoom,x:layoutPanX,y:layoutPanY};
};
const updateView=({zoom,x,y})=>setViewOptions({
  layoutZoom:zoom,layoutPanX:x,layoutPanY:y,
});
const fit=()=>updateView(fitLayout());
const validBox=box=>Array.isArray(box) && box.length===4 && box.every(Number.isFinite) && box[2]>box[0] && box[3]>box[1];

export function useLayoutPreview({run,layout,visible,onRefresh,dir,attempt}) {
  const [image,setImage]=useState(null);
  const load=useRef(layout?.load);
  load.current=layout?.load;
  const stream=run?.artifacts?.gds;
  const mismatched=!!(stream?.sha256 && stream.sha256!==layout?.metadata?.gdsSha);
  const revision=layout?.path && !mismatched ? JSON.stringify([run?.id,run?.attempts,layout.path,layout.revision]) : null;
  useEffect(()=>{
    if (!revision || !load.current) { setImage(null); return; }
    // Keep the decoded image while inspecting the same layout interactively.
    if (!visible || image?.revision===revision) return;
    let url, cancelled=false, committed=false;
    void (async ()=>{
      try {
        const bytes=await load.current();
        if (cancelled) return;
        if (!(bytes instanceof Uint8Array) || !bytes.length) throw Error(lz('版图预览为空','The layout preview is empty'));
        url=URL.createObjectURL(new Blob([bytes],{type:'image/png'}));
        const decoded=new Image();
        decoded.src=url;
        await decoded.decode();
        if (cancelled) return;
        committed=true;
        setImage({url,bytes,revision,width:decoded.naturalWidth,height:decoded.naturalHeight});
      } catch (error) {
        if (!cancelled) setImage({revision,error:error.message});
      } finally {
        if (url && !committed) URL.revokeObjectURL(url);
      }
    })();
    return ()=>{cancelled=true;};
  }, [revision,visible,image?.revision]);
  useEffect(()=>()=>{ if (image?.url) URL.revokeObjectURL(image.url); },[image]);
  const thumbnail=image?.revision===revision ? image : null;

  const candidate=run?.layoutGdsRevision || run?.engineering?.layoutStream?.stamp;
  const generation=dir && candidate ? JSON.stringify([dir,candidate]) : null;
  const stale=!!(generation && (!layout?.path || !layout.metadata?.image || mismatched || thumbnail?.error));
  const [job,setJob]=useState(null);
  const requested=useRef(null);
  useEffect(()=>desktopBridge()?.onLayoutProgress?.(progress=>{
    if (!progress.interactive && progress.evidenceDir===run?.evidenceDir && progress.attempt===attempt) {
      setJob(previous=>previous?.key===generation ? {...previous,phase:progress.phase} : previous);
    }
  }),[generation,attempt]);
  const render=async ()=>{
    if (!generation || !attempt || requested.current?.running) return;
    const request={key:generation,running:true};
    requested.current=request;
    setJob({...request,phase:'start-container'});
    try {
      const result=await renderLayout({evidenceDir:run.evidenceDir,attempt});
      if (!result?.ok) throw Error(result?.error || lz('预览生成失败','Preview generation failed'));
      onRefresh?.();
    } catch (error) {
      if (requested.current===request) setJob({key:generation,error:error.message});
    } finally {
      request.running=false;
      setJob(previous=>previous?.key===generation ? {...previous,running:false,phase:null} : previous);
    }
  };
  useEffect(()=>{
    if (visible && stale && requested.current?.key!==generation && !requested.current?.running) void render();
  },[visible,stale,generation,job?.running]);
  return {thumbnail,stale,render,...(job?.key===generation ? job : {})};
}

export function layoutSourceLabel(geometry) {
  const name=geometry?.split('/').at(-1);
  if (!name) return null;
  return ({
    'ssh-layout-floorplan.json.gz':lz('布图快照','Floorplan snapshot'),
    'ssh-layout-placement.json.gz':lz('布局快照','Placement snapshot'),
    'ssh-layout-cts.json.gz':lz('时钟树快照','CTS snapshot'),
    'ssh-layout-route.json.gz':lz('布线快照','Routing snapshot'),
    '2_floorplan.odb':lz('布图检查点','Floorplan checkpoint'),
    '3_place.odb':lz('布局检查点','Placement checkpoint'),
    '4_cts.odb':lz('时钟树检查点','CTS checkpoint'),
    '5_1_grt.odb':lz('全局布线检查点','Global routing checkpoint'),
    '5_route.odb':lz('详细布线检查点','Detailed routing checkpoint'),
  })[name] || lz('交付 OpenDB','Delivered OpenDB');
}

const phaseText=phase=>({
  'checkpoint-geometry':lz('正在加载完整检查点几何…','Loading full checkpoint geometry…'),
  'start-container':lz('正在启动版图工具…','Starting layout tool…'),
  'read-odb':lz('正在读取 OpenDB…','Reading OpenDB…'),
  'export-geometry':lz('正在导出版图几何…','Exporting layout geometry…'),
  'write-pages':lz('正在写入版图分片…','Writing layout pages…'),
  'render-gds':lz('正在渲染 GDS…','Rendering GDS…'),
})[phase] || lz('正在读取版图…','Reading layout…');

function LayoutSearch({inspection,onLocate,onLocations}) {
  const id=useId();
  const [query,setQuery]=useState('');
  const [open,setOpen]=useState(false);
  const [active,setActive]=useState(0);
  const input=useRef(null);
  const [options,setOptions]=useState([]);
  useEffect(()=>{
    let active=true;
    setOptions([]);
    if (query.trim()) inspection.search(query).then(rows=>{if(active)setOptions(rows);}).catch(()=>{});
    return ()=>{active=false;};
  },[inspection.model?.lookup,query]);
  const visible=open && query.trim()!=='';
  const choose=option=>{
    if (!option) return;
    setOpen(false);
    setQuery('');
    onLocate(option);
  };
  return <div className="eda-layout-search-box" onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setOpen(false);}}>
    {inspection.focus && !query && <div className="eda-layout-focus-chip">
      <button type="button" title={inspection.focus.label} onClick={onLocations}>{inspection.focus.label}</button>
      <button type="button" aria-label={lz('清除高亮','Clear highlight')} onClick={()=>{inspection.clear();input.current.focus();}}><IconClose size={14}/></button>
    </div>}
    <div className="eda-layout-search-input">
      <IconSearch size={14}/>
      <input ref={input} role="combobox" aria-label={lz('查找网络或实例','Find net or instance')} aria-autocomplete="list"
        aria-expanded={visible} aria-controls={id} aria-activedescendant={visible && options[active] ? id+active : undefined}
        maxLength={4096} placeholder={lz('查找网络或实例','Find net or instance')} value={query} onFocus={()=>setOpen(true)}
        onChange={event=>{setQuery(event.target.value);setActive(0);setOpen(true);}}
        onKeyDown={event=>{
          if (event.key==='Escape' && visible) {event.preventDefault();event.stopPropagation();setOpen(false);}
          if (event.key==='Enter' && visible) {event.preventDefault();choose(options[active]);}
          if (['ArrowDown','ArrowUp'].includes(event.key) && options.length) {
            event.preventDefault();setOpen(true);
            const next=(active+(event.key==='ArrowDown' ? 1 : -1)+options.length)%options.length;
            setActive(next);
            document.getElementById(id+next)?.scrollIntoView({block:'nearest'});
          }
        }}/>
    </div>
    <div id={id} role="listbox" aria-label={lz('匹配对象','Matching objects')} hidden={!visible} className="eda-layout-popover eda-layout-matches">
      {options.map((item,index)=><button id={id+index} key={item.kind+':'+item.name} role="option" aria-selected={index===active}
        type="button" onPointerDown={event=>event.preventDefault()} onClick={()=>choose(item)}>
        <span className="eda-layout-object-kind">{item.kind==='net'?'net:':'inst:'}</span><span title={item.name}>{item.name}</span>
      </button>)}
      {!options.length && <span role="status">{lz('无匹配对象','No matching objects')}</span>}
    </div>
  </div>;
}

function LayoutLayers({inspection}) {
  return <div className="eda-layout-popover eda-layout-overlay eda-layout-layer-menu" aria-label={lz('可见图层','Visible layers')}>
    <div className="eda-layout-presets">
      {[['all',lz('全部','All')],['metal',lz('仅金属','Metal only')],['instances',lz('仅实例','Instances only')]]
        .map(([preset,label])=><button type="button" key={preset} onClick={()=>inspection.setLayerPreset(preset)}>{label}</button>)}
    </div>
    {layerIds(inspection.model).map(layer=><label key={layer}>
      <input type="checkbox" checked={!inspection.hidden.includes(layer)} onChange={event=>inspection.setLayer(layer,event.target.checked)}/>
      <i style={{background:layer==='instances'?'#64748b':layer==='markers'?'#ff7b86':COLORS[inspection.model.layers.indexOf(layer)%COLORS.length]}}/>
      {layer==='instances'?lz('实例','Instances'):layer==='markers'?lz('问题标记','Issue markers'):layer}
    </label>)}
  </div>;
}

function LayoutOverlay({inspection}) {
  const titleId=useId();
  return <div className="eda-layout-popover eda-layout-overlay eda-layout-heatmap-menu" role="radiogroup" aria-labelledby={titleId}>
    <div id={titleId} className="eda-layout-heatmap-title">{lz('热力图','Heatmap')}</div>
    {[['none',lz('关闭','Off')],['density',lz('布局密度','Placement density')],['congestion',lz('布线拥塞','Routing congestion')]]
      .map(([mode,label])=><label key={mode}>
        <input type="radio" name="layout-heatmap" disabled={mode!=='none' && !inspection.model[mode]} checked={inspection.heatmap===mode}
          onChange={()=>inspection.setHeatmap(mode)}/>
        {label}
      </label>)}
  </div>;
}

function useLayoutInspectionEffects({compact, interactive, inspection, viewport, viewKey, world, calibration, size, view}) {
  const {zoom:zoomValue, x, y} = view;
  useEffect(()=>{
    if (compact || !interactive || !inspection.canDownload || inspection.downloading || inspection.detailError) return;
    let timer;
    const observer=new IntersectionObserver(([entry])=>{
      clearTimeout(timer);
      if (entry.isIntersecting) {
        timer=setTimeout(()=>void inspection.loadCheckpoint().catch(()=>{}),300);
      }
    });
    observer.observe(viewport.current);
    return ()=>{clearTimeout(timer);observer.disconnect();};
  },[viewKey,compact,interactive,inspection.canDownload,inspection.downloading,inspection.detailError]);
  useEffect(()=>{
    if (!interactive || !world || !calibration) return;
    if (!showsLayoutDetails(zoomValue,calibration*world.units)) return inspection.loadVisible(null);
    let cancel;
    const id=setTimeout(()=>{cancel=inspection.loadVisible(visibleLayoutBounds(world.die,size,view));},100);
    return ()=>{clearTimeout(id);cancel?.();};
  },[interactive,world?.die,world?.units,size,zoomValue,x,y]);
  useEffect(()=>{
    if (!inspection.layersOpen && !inspection.overlayOpen) return;
    const dismiss=event=>{
      if (event.type==='keydown' ? event.key==='Escape' : !viewport.current?.parentNode?.querySelector('.eda-layout-panel-tools')?.contains(event.target)) {
        if (inspection.layersOpen) inspection.setLayersOpen(false);
        else inspection.setOverlayOpen(false);
      }
    };
    document.addEventListener('pointerdown',dismiss);
    document.addEventListener('keydown',dismiss);
    return ()=>{document.removeEventListener('pointerdown',dismiss);document.removeEventListener('keydown',dismiss);};
  },[inspection.layersOpen,inspection.overlayOpen]);
}

function layoutPointerActions({drag, view, hoverFrame, setPoint, setDragging, lookup, calibration, world, size, hidden, locate}) {
  function move(event) {
    const rect=event.currentTarget.getBoundingClientRect();
    const next={x:event.clientX-rect.left,y:event.clientY-rect.top};
    if (drag.current) {
      const last=drag.current;
      if (!last.moved && Math.hypot(next.x-last.start.x,next.y-last.start.y)<3) return;
      updateView(panLayout(view,next.x-last.x,next.y-last.y));
      drag.current={...last,...next,moved:true};
      return;
    }
    cancelAnimationFrame(hoverFrame.current);
    hoverFrame.current=requestAnimationFrame(()=>setPoint(next));
  }
  function select(event) {
    const last=drag.current;
    drag.current=null;
    setDragging(false);
    if (!last || last.moved || event.button!==0 || !lookup || !calibration) return;
    const rect=event.currentTarget.getBoundingClientRect();
    const coords=layoutCoordinates(world.die,size,view,event.clientX-rect.left,event.clientY-rect.top);
    const item=lookup(...coords,3/calibration,hidden);
    if (item) locate(item,false);
  }
  return {move, select};
}

function rasterStyle({raster, metadata, world, calibration, size, thumbnail, view}) {
  const {zoom:zoomValue, x, y} = view;
  let imageStyle;
  if (raster) {
    const box=metadata?.image;
    const units=world?.units;
    const width=world ? (box[2]-box[0])*units*calibration
      : Math.min(size.width,size.height*thumbnail.width/thumbnail.height)*zoomValue;
    const dx=world ? ((box[2]+box[0])*units-world.die[2]-world.die[0])*calibration/2 : 0;
    const dy=world ? (world.die[3]+world.die[1]-(box[3]+box[1])*units)*calibration/2 : 0;
    imageStyle={width,transform:`translate(-50%, -50%) translate(${x+dx}px, ${y+dy}px)`};
  }
  return imageStyle;
}

function LayoutStatus({interactive, inspection, preview, available, onLog}) {
  const {model} = inspection;
  const {thumbnail} = preview;
  const busy=interactive ? inspection.status==='loading' && !model : preview.running && !available || inspection.status==='loading' && !available;
  const phase=interactive || !preview.running ? inspection.phase : preview.phase;
  const failure=interactive ? inspection.error : preview.error || thumbnail?.error || (!available && inspection.error);
  const log=interactive || (!preview.error && inspection.error) ? 'layout-view.log' : 'layout-preview.log';
  if (available && !busy && !(failure && interactive)) return null;
  return (
    <div className="eda-layout-central" role={failure?'alert':'status'}>
      {busy && <div className="eda-layout-loading-track" aria-hidden="true"/>}
      <strong>{busy?phaseText(phase):failure?lz('无法加载版图','Layout unavailable'):lz('等待布局检查点','Waiting for placement checkpoint')}</strong>
      {!busy && failure && <span title={failure}>{lz('可重试或查看工具日志。','Retry or open the tool log.')}</span>}
      {!busy && failure && inspection.dir && <button type="button" onClick={()=>onLog(log)}>{lz('查看日志','View log')}</button>}
      {!busy && (interactive ? failure && inspection.available : preview.stale && !preview.running) &&
        <button type="button" onClick={()=>{void (interactive ? inspection.open() : preview.render()).catch(()=>{});}}>
          {interactive?lz('重试','Retry'):lz('生成版图预览','Render preview')}
        </button>}
    </div>
  );
}

function HeatmapLegend({heatmap, model}) {
  return (
    <div className="eda-layout-heat-key" data-heatmap={heatmap}>
      <span>{heatmap==='density'?lz('布局密度','Placement density'):lz('布线拥塞','Routing congestion')}</span>
      <span>{heatmap==='congestion'&&model.overflowMax?'0':'0%'}</span><i style={{backgroundImage:'linear-gradient(90deg,'+heatRamps[heatmap].join(',')+')'}}/>
      <span>{heatmap==='congestion'&&model.overflowMax?model.overflowMax:heatmap==='density'?'100%':'100%+'}</span>
      {heatmap==='congestion' && <span>{lz('热点不代表 DRC 违例','Hotspots do not indicate DRC violations')}</span>}
    </div>
  );
}

function layoutCursor({point, calibration, world, size, view, lookup, hidden}) {
  const [px,py]=point && calibration>0 ? layoutCoordinates(world.die,size,view,point.x,point.y) : [];
  const hit=Number.isFinite(px) ? lookup?.(px,py,3/calibration,hidden) : null;
  const maxMicrons=calibration>0 ? 90/(calibration*world.units) : 0;
  const magnitude=maxMicrons>0 ? 10**Math.floor(Math.log10(maxMicrons)) : 0;
  const ticks=maxMicrons>=5*magnitude ? 5*magnitude : maxMicrons>=2*magnitude ? 2*magnitude : magnitude;
  return {px, py, hit, ticks};
}

export function LayoutViewport({viewKey, inspection, preview={}, metadata, onLog, onLocations, compact=false}) {
  const viewport=useRef(null), drag=useRef(null), applied=useRef(null), hoverFrame=useRef(0);
  const [size,setSize]=useState({width:0,height:0});
  const [dragging,setDragging]=useState(false);
  const [point,setPoint]=useState(null);
  const [error,setError]=useState(null);
  const [requestedZoom]=useViewOption('layoutZoom'), [panX]=useViewOption('layoutPanX'), [panY]=useViewOption('layoutPanY');
  const {thumbnail}=preview;
  const {model,focus,hidden,heatmap}=inspection;
  const mode=compact?'interactive':inspection.mode;
  const interactive=mode==='interactive';
  const raster=!interactive && thumbnail?.url;
  const hasCalibration=validBox(metadata?.image);
  const decodedDie=useMemo(()=>!raster || !hasCalibration ? null : {
    die:validBox(metadata.die) ? metadata.die : metadata.image, units:1, instances:[],layers:[],nets:[],
  },[raster,metadata?.image?.join(','),metadata?.die?.join(',')]);
  // The same die transform is used by the image, the vector renderer and its overlays.
  const world=interactive || !raster ? model : hasCalibration ? model || decodedDie : null;
  const zoomLimit=maxLayoutZoom(raster ? null : world,size);
  const view=zoomLayout({zoom:requestedZoom,x:panX,y:panY},requestedZoom,undefined,zoomLimit);
  const {zoom:zoomValue}=view;
  const zoom=(factor,anchor)=>{
    const current=currentView();
    const clamped=zoomLayout(current,current.zoom,undefined,zoomLimit);
    updateView(zoomLayout(clamped,clamped.zoom*factor,anchor,zoomLimit));
  };
  const available=!!(raster || world);
  const calibration=world && layoutScale(world.die,size)*zoomValue;
  const lookup=useMemo(()=>{
    if (!model) return null;
    let index;
    return (...args)=>(index ??= layoutHitIndex(model))(...args);
  },[model]);
  const activeInspection=world && {...inspection,model:world,focus:world===model ? focus : null,
    heatmap:world===model ? heatmap : 'none',overlayOnly:!!raster};
  const {px, py, hit, ticks}=layoutCursor({point, calibration, world, size, view, lookup, hidden});

  useEffect(()=>{ applied.current=null; fit();setError(null); },[viewKey]);
  useEffect(()=>{
    if (world && focus && focus!==applied.current && size.width>0 && size.height>0) {
      if (focus.pan!==false) updateView(focusLayout(world.die,focus.bounds,size,zoomLimit));
      applied.current=focus;
    }
  },[focus,world,size,viewKey,zoomLimit]);
  useEffect(()=>{
    const element=viewport.current;
    const observer=new ResizeObserver(([entry])=>setSize({width:entry.contentRect.width,height:entry.contentRect.height}));
    observer.observe(element);
    return ()=>{observer.disconnect();cancelAnimationFrame(hoverFrame.current);};
  },[]);
  useEffect(()=>{
    const element=viewport.current;
    const wheel=event=>{
      if (!available) return;
      event.preventDefault();
      const rect=element.getBoundingClientRect();
      zoom(Math.exp(-0.002*event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?rect.height:1)),
        {x:event.clientX-rect.left-rect.width/2,y:event.clientY-rect.top-rect.height/2});
    };
    element.addEventListener('wheel',wheel,{passive:false});
    return ()=>element.removeEventListener('wheel',wheel);
  },[available,zoomLimit]);
  useLayoutInspectionEffects({compact, interactive, inspection, viewport, viewKey, world, calibration, size, view});

  const locate=(item,pan=true)=>{
    setError(null);
    void inspection.locate(item.kind,item.name,{explore:false,pan}).catch(error=>setError(error.message));
  };
  const {move, select} = layoutPointerActions({drag, view, hoverFrame, setPoint, setDragging, lookup, calibration, world, size, hidden, locate});

  const imageStyle = rasterStyle({raster, metadata, world, calibration, size, thumbnail, view});
  return <div className="eda-layout-viewer" data-eda-layout-viewer data-layout-mode={mode}>
    <div ref={viewport} className={`eda-layout-viewport${dragging?' is-dragging':''}`} data-eda-layout-viewport role="region"
      aria-label={lz('版图视图','Layout view')} tabIndex={available?0:undefined} aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown + - 0"
      onPointerDown={event=>{
        if (!available || (event.button!==0 && event.button!==1)) return;
        event.preventDefault(); event.currentTarget.focus();event.currentTarget.setPointerCapture(event.pointerId);
        const rect=event.currentTarget.getBoundingClientRect(), start={x:event.clientX-rect.left,y:event.clientY-rect.top};
        drag.current={...start,start,moved:false};setDragging(true);
      }}
      onPointerMove={move} onPointerUp={select} onLostPointerCapture={()=>{drag.current=null;setDragging(false);}}
      onPointerLeave={()=>{cancelAnimationFrame(hoverFrame.current);setPoint(null);}} onDoubleClick={available?fit:undefined}
      onKeyDown={event=>{
        const delta={ArrowLeft:[40,0],ArrowRight:[-40,0],ArrowUp:[0,40],ArrowDown:[0,-40]}[event.key];
        if (delta) {event.preventDefault();updateView(panLayout(view,...delta));}
        else if (event.key==='0') {event.preventDefault();fit();}
        else if (['-','+','='].includes(event.key)) {event.preventDefault();zoom(event.key==='-'?0.8:1.25);}
      }}>
      {raster && <img draggable={false} className="eda-layout-image" src={raster} style={imageStyle} alt={lz('GDS 版图预览','GDS layout preview')}/>}
      {activeInspection && <LayoutCanvas inspection={activeInspection} size={size} view={view}/>}
    </div>
    {!compact && !!model && (interactive || !raster || hasCalibration) && <LayoutSearch key={viewKey} inspection={inspection} onLocate={locate} onLocations={onLocations}/>}
    {!compact && interactive && model && <div className="eda-layout-panel-tools">
      <button type="button" aria-expanded={inspection.layersOpen} onClick={()=>inspection.setLayersOpen(!inspection.layersOpen)}><IconLayers size={14}/>{lz('图层','Layers')}</button>
      <button type="button" aria-expanded={inspection.overlayOpen} onClick={()=>inspection.setOverlayOpen(!inspection.overlayOpen)}><IconTrend size={14}/>{lz('叠加','Overlays')}</button>
      {inspection.layersOpen && <LayoutLayers inspection={inspection}/>}
      {inspection.overlayOpen && <LayoutOverlay inspection={inspection}/>}
    </div>}
    <LayoutStatus {...{interactive, inspection, preview, available, onLog}} />
    {available && <>
      {world && ticks>0 && <div className="eda-layout-coordinate">
        <span className="eda-layout-ruler"><i style={{width:ticks*calibration*world.units}}/>{ticks<1 ? `${fmt(ticks*1000,3)} nm` : `${fmt(ticks,4)} ${metricUnit('um')}`}</span>
        {Number.isFinite(px) && <span>x {fmt(px/world.units,2)}　y {fmt(py/world.units,2)} {metricUnit('um')}</span>}
      </div>}
      <div className="eda-layout-zoom">
        <button type="button" aria-label={lz('缩小版图','Zoom out')} onClick={()=>zoom(0.8)}>−</button>
        <button type="button" aria-label={lz('适合窗口','Fit to window')} title={lz('适合窗口（0）','Fit to window (0)')}
          data-eda-layout-scale onClick={fit}>{fmt(zoomValue*100,0)}%</button>
        <button type="button" aria-label={lz('放大版图','Zoom in')} disabled={zoomValue>=zoomLimit} onClick={()=>zoom(1.25)}>+</button>
      </div>
    </>}
    {!dragging && hit && point && !inspection.layersOpen && !inspection.overlayOpen && <span className="eda-layout-hover" style={{
      left:Math.max(4,Math.min(point.x+12,size.width-160)),top:Math.max(4,Math.min(point.y+12,size.height-42)),
    }}>{hit.kind==='net'?'net:':'inst:'} {hit.name}</span>}
    {available && heatmap!=='none' && world?.[heatmap] && <HeatmapLegend heatmap={heatmap} model={model}/>}
    {(error || inspection.detailError || (interactive && (inspection.source?.sampled || model?.truncated || model?.placementTruncated))) && <div className="eda-layout-message" role="status">
      {inspection.downloading ? lz('正在加载完整检查点几何…','Loading full checkpoint geometry…')
        : error || inspection.detailError || (inspection.source?.sampled ? lz('正在显示轻量快照。','Showing the lightweight snapshot.')
          : model?.truncated ? lz('此视图仅包含部分走线。','This view contains sampled routes.') : lz('此视图仅显示部分实例。','This view shows sampled instances.'))}
      {inspection.canDownload && !inspection.downloading && <button type="button" onClick={()=>void inspection.loadCheckpoint().catch(()=>{})}>
        {lz('加载完整几何','Load full geometry')}
      </button>}
    </div>}
  </div>;
}
