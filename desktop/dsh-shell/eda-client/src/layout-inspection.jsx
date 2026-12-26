import React, {useEffect, useMemo, useRef, useState} from 'react';
import {desktopBridge, readWorkbenchBytes, renderLayout, sshEvidence} from './bridge.js';
import {lz} from './i18n.js';
import {readLayoutJson, loadLayoutRows, layoutPages, netGeometry, visiblePages, visibleRows} from './layout-chunks.mjs';
import {layoutFocus, normalizeLayoutName, placementDensity, searchLayoutNames} from './layout-view.mjs';
import {drawLayout, layoutGeometry, layoutHighlight} from './layout-drawing.mjs';
import {prioritizedTimingPaths} from './physical-locations.mjs';
import {absolutePath} from './runs.js';

const NO_MARKERS=[];
const EMPTY = {mode:'preview', status:'idle', phase:null, model:null, focus:null, hidden:[], layersOpen:false, overlayOpen:false, heatmap:'none', source:null, error:null};
const layerOrder = new Intl.Collator('en',{numeric:true});
export const layerIds = model => ['instances','markers',...model.layers.toSorted(layerOrder.compare)];

async function readGeometry(root, file, sha256=null) {
  if (/layout-data-[a-f0-9]{24}\//.test(file) || file.endsWith('/layout-view.json.gz')) {
    return readLayoutJson(async layoutOffset=>{
      const result=await readWorkbenchBytes(absolutePath(root,file),{binary:true,layoutOffset});
      if (!result?.ok) throw Error(result?.message || 'layout view is missing');
      return result.value;
    },file.endsWith('.gz'),sha256);
  }
  const read = await readWorkbenchBytes(absolutePath(root,file), {binary:true});
  const data = read?.value?.data;
  if (!read?.ok || !data) throw Error(read?.message || 'layout view is missing');
  const bytes = typeof data === 'string' ? Uint8Array.fromBase64(data) : data;
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
}

export function useLayoutInspection(run, workspace, visible) {
  const attempt = Number.isInteger(run?.attempts) ? 'attempt-'+String(run.attempts).padStart(2,'0') : null;
  const dir = attempt && run?.evidenceDir ? run.evidenceDir+'/'+attempt : null;
  const [choice,choose] = useState(null);
  const stageViews = run?.engineering?.stageViews || [];
  const selected = choice?.dir === dir && stageViews.find(item=>item.stage===choice.stage);
  const registered=run?.engineering?.layoutProvider==='adapter';
  const stageView = selected || ((registered || (!run?.artifacts?.odb?.path && !run?.engineering?.layoutCheckpoint)) && stageViews.at(-1));
  const direct=stageView?.format==='chipgo-v1';
  const latestLabel = registered ? lz('最新视图','Latest view') : run?.artifacts?.odb?.path ? lz('最终版图','Final layout') : lz('最新检查点','Latest checkpoint');
  const congestionStamp = (!stageView || stageView.stage==='route') && stageViews.find(view=>view.stage==='route')?.congestionStamp;
  const key = JSON.stringify([workspace,run?.id,dir,stageView?.stage,stageView?.stamp,stageView?.sha256,stageView?.remoteStamp,stageView?.odb?.stamp,run?.artifacts?.odb?.sha256,run?.engineering?.layoutCheckpoint?.stamp,congestionStamp]);
  const remoteView=!!(stageView && !stageView.odb && run?.sshEvidence && run.sessionId &&
    (stageView.cached || stageView.remoteStamp || (stageView.path && stageView.odbPath)));
  const available = !!(workspace && dir && /(?:^|\/)desktop\/eda\/\.runtime\/runs\//.test(dir.replaceAll('\\','/'))
    && (registered ? direct : run?.artifacts?.odb?.path || run?.engineering?.layoutAvailable));
  const current = useRef(null);
  if (current.current?.key !== key) current.current = {key, state:stageView ? {...EMPTY, mode:'interactive'} : EMPTY, pending:null, requested:null};
  const scope = current.current;
  const [,redraw] = useState(0);
  const {mode,status,model,focus,hidden,layersOpen,overlayOpen,heatmap,source,error,phase,detailError} = scope.state;
  const paths = useMemo(()=>prioritizedTimingPaths(run?.engineering?.paths),[run?.engineering?.paths]);
  const markers = run?.engineering?.markers || NO_MARKERS;
  const update = patch => {
    if (current.current !== scope) return;
    scope.state = {...scope.state,...patch};
    redraw(value=>value+1);
  };

  useEffect(()=>desktopBridge()?.onLayoutProgress?.(progress=>{
    if (!remoteView && progress.interactive && progress.evidenceDir===run?.evidenceDir &&
        progress.attempt===attempt && progress.stage===stageView?.stage) update({phase:progress.phase});
  }), [key]);

  async function prepare({full=true}={}) {
    if (!available) throw Error(lz('此尝试没有可用的版图视图','No layout is available for this attempt'));
    const sampled=!direct && !!(stageView?.path && !stageView.odb && !(remoteView && (full || stageView.cached)));
    if (scope.state.model && (!scope.state.source?.sampled || sampled)) return scope.state.model;
    if (scope.pending) {
      const previous=await scope.pending;
      if (sampled || !scope.state.source?.sampled) return previous;
      return prepare({full});
    }
    scope.requested=true;
    const keepPreview=!!scope.state.model;
    update({status:keepPreview?'ready':'loading',downloading:remoteView && !sampled,phase:remoteView && !sampled?'checkpoint-geometry':'start-container',error:null,detailError:null});
    const pending = (async ()=>{
      let result;
      if (direct) {
        result={ok:true,detail:{stage:stageView.stage,adapter:stageView.adapter,geometry:stageView.path,sampled:false}};
      } else if (sampled) {
        result={ok:true,detail:{stage:stageView.stage,geometry:stageView.path,sampled:true}};
      } else if (remoteView) {
        const detail=await sshEvidence({sessionId:run.sessionId,runId:run.id,action:'checkpoint-view',attempt,stage:stageView.stage});
        result={ok:detail.ok,detail:{...detail,stage:stageView.stage}};
      } else {
        result=await renderLayout({evidenceDir:run.evidenceDir,attempt,interactive:true,workspace,stage:stageView?.stage});
      }
      if (!result?.ok) throw Error(result?.error || 'Layout export failed');
      const folder = result.detail?.directory && /^layout-data-[a-f0-9]{24}$/.test(result.detail.directory) ? dir+'/'+result.detail.directory : null;
      const plain=result.detail?.format==='json';
      const loaded = await readGeometry(workspace, (direct || sampled) ? run.evidenceDir+'/'+stageView.path :
        folder ? folder+(plain?'/summary.json':'/summary.json.gz') : dir+'/layout-view.json.gz',direct ? stageView.sha256 : null);
      if (![1,2].includes(loaded.version) || !Number.isFinite(loaded.units) || loaded.units <= 0 ||
          loaded.die?.length !== 4 || !loaded.die.every(Number.isFinite) ||
          loaded.die[0] >= loaded.die[2] || loaded.die[1] >= loaded.die[3]) throw Error('Invalid layout view');
      loaded.folder = folder;
      loaded.instances ??= [];
      loaded.chunks ??= [];
      loaded.nets ??= [];
      loaded.netIndex = new Map(loaded.nets.map(row=>[normalizeLayoutName(row[0]),row]));
      // Navigation only needs spatial geometry. Build name indexes on the first lookup.
      let lookup;
      loaded.lookup = () => lookup ??= (async ()=>{
        await loaded.placements;
        const chunkIndex=new Map(), netNames=[];
        function indexRows(rows) {
          for (const [name,pages] of rows) {
            netNames.push(name);
            chunkIndex.set(normalizeLayoutName(name),pages);
          }
        }
        if (plain) {
          for (let i=0;i<loaded.namePages;i++) indexRows(await readGeometry(workspace,folder+'/names-'+i+'.json'));
        } else if (loaded.names) indexRows(loaded.names);
        else for (const [name] of loaded.nets) netNames.push(name);
        const instanceIndex=new Map(),instanceNames=[];
        for (const row of loaded.instances) {
          instanceIndex.set(normalizeLayoutName(row[0]),row);
          instanceNames.push(row[0]);
        }
        return {chunkIndex,netNames,instanceIndex,instanceNames};
      })().catch(error=>{lookup=null;throw error;});
      loaded.density = loaded.placementTruncated ? null : placementDensity(loaded.core,loaded.instances);
      loaded.overflowMax = loaded.congestionKind === 'overflow'
        ? loaded.congestion.reduce((max,cell)=>Math.max(max,cell[4]),1) : null;
      loaded.pages=layoutPages(index=>{
        if (!folder || loaded.chunks[index]?.file !== 'nets-'+index+(plain?'.json':'.json.gz')) throw Error('Invalid OpenDB page');
        return readGeometry(workspace,folder+'/'+loaded.chunks[index].file);
      });
      const nextHeatmap=loaded[scope.state.heatmap] ? scope.state.heatmap : 'none';
      update({status:'ready',phase:null,downloading:false,model:loaded,source:result.detail,focus:null,detailError:null,heatmap:nextHeatmap,
        hidden:scope.state.hidden.filter(layer=>layerIds(loaded).includes(layer))});
      if (plain) {
        loaded.placements=loadLayoutRows(loaded.instancePages,i=>readGeometry(workspace,folder+'/instances-'+i+'.json'))
          .then(instances=>{
            loaded.instances=instances;
            loaded.density=loaded.placementTruncated ? null : placementDensity(loaded.core,instances);
            if (scope.state.model?.pages===loaded.pages) update({model:{...scope.state.model,instances,density:loaded.density}});
          });
        await loaded.placements;
      }
      return loaded;
    })();
    scope.pending = pending;
    try { return await pending; }
    catch (reason) {
      update(keepPreview ? {status:'ready',phase:null,downloading:false,detailError:reason.message}
        : {status:'error',phase:null,downloading:false,error:reason.message});
      throw reason;
    }
    finally { scope.pending = null; }
  }

  // A GDS preview can be displayed without exporting the full OpenDB model.
  // Explicit interaction and location requests still call prepare directly.
  const previewOnly = mode==='preview' && !stageView &&
    !!(run?.layoutGdsRevision || run?.engineering?.layoutStream?.stamp || run?.layoutPath);
  useEffect(()=>{
    if (!visible || previewOnly || !available || scope.requested) return;
    void (async ()=>{
      const model=await prepare({full:false});
      if (current.current===scope && remoteView && model && scope.state.source?.sampled) {
        await prepare({full:true});
      }
    })().catch(()=>{});
  }, [key,visible,available,previewOnly]);

  function loadCheckpoint() {
    return prepare({full:true});
  }

  function open() {
    update({mode:'interactive'});
    return loadCheckpoint();
  }

  function loadVisible(bounds) {
    const model=scope.state.model;
    if (bounds && remoteView && scope.state.source?.sampled && !scope.pending && !scope.state.detailError) {
      void loadCheckpoint().catch(()=>{});
    }
    if (!model?.chunks.length) return;
    let cancelled=false;
    const active=()=>!cancelled && current.current===scope && scope.state.model?.pages===model.pages;
    const nets=[];
    const indexes=bounds && visiblePages(model,bounds);
    if (!indexes && !model.nets.length && !model.exactViewport) return;
    void model.pages(indexes || [],page=>{
      for (const row of visibleRows(page,bounds)) nets.push(row);
    },active).then(()=>{
      if (active()) update({model:{...scope.state.model,nets,exactViewport:!!indexes},detailError:null});
    }).catch(reason=>{if(active())update({detailError:reason.message});});
    return ()=>{cancelled=true;};
  }

  async function locate(kind,value,{explore=true, pan=true}={}) {
    const request=Symbol();
    scope.locationRequest=request;
    let item = kind==='marker' ? markers[value] : kind==='path' ? paths[value] : value?.trim();
    if (!item) throw Error(lz('此运行没有该定位记录','This location is unavailable in the selected run'));
    const base = await (explore ? open() : loadCheckpoint());
    const model = {...base,...await base.lookup()};
    if (kind==='net' && /^(vdd|vss)$/i.test(item) && !model.netIndex.has(item) && !model.chunkIndex.has(item)) {
      item=model.netNames.find(name=>name.toLowerCase()===item.toLowerCase()) || item;
    }
    const active=()=>current.current===scope && scope.locationRequest===request && scope.state.model?.pages===model.pages;
    const names = kind==='net' ? [item] : kind==='instance' ? [] : kind==='path' ? item.nets : [item.net];
    const netIndex=await netGeometry(model,(names || []).filter(Boolean).map(normalizeLayoutName),active);
    if (!active()) return;
    const focus = layoutFocus({...model,netIndex},kind,item);
    if (!focus) {
      const message=lz('此检查点没有该对象的可显示几何','This checkpoint has no displayable geometry for the object');
      update({focus:null,detailError:message});
      throw Error(message);
    }
    const layers = new Set(focus.nets.flatMap(parts=>parts.map(([index])=>model.layers[index])));
    if (focus.instances.length) layers.add('instances');
    if (kind==='marker') {
      layers.add('markers');
      const layer = model.layers.find(name=>name.toLowerCase()===item.layer?.toLowerCase());
      if (layer) layers.add(layer);
    }
    update({focus:{...focus,index:kind==='path' || kind==='marker' ? value : undefined,pan},detailError:null,hidden:scope.state.hidden.filter(layer=>!layers.has(layer))});
    return focus;
  }
  function setLayer(layer, visible) {
    if (!model || !layerIds(model).includes(layer)) throw Error(lz('未知版图图层','Unknown layout layer'));
    const hidden = scope.state.hidden.filter(item=>item!==layer);
    update({hidden:visible ? hidden : [...hidden,layer]});
  }
  function setHeatmap(heatmap) {
    if (!model || !['none','density','congestion'].includes(heatmap) || (heatmap!=='none' && !model[heatmap])) {
      throw Error(lz('此尝试没有该热力图数据','This heatmap is unavailable for the selected attempt'));
    }
    update({heatmap});
  }
  function snapshot() {
    const {mode,status,model,hidden,layersOpen,overlayOpen,heatmap,focus,source,phase} = scope.state;
    return {available,mode,status,phase,layers:model ? layerIds(model).map(id=>({id,visible:!hidden.includes(id)})) : [],
      layersOpen,overlayOpen,heatmap,heatmaps:model ? ['density','congestion'].filter(name=>model[name]) : [],
      focus:focus ? {kind:focus.kind,label:focus.label,boundsUm:focus.bounds.map(value=>value/model.units),partial:focus.partial} : null,
      geometryShapes:model?.shapeCount ?? null,viewportShapes:model?.nets.reduce((sum,row)=>sum+row[1].reduce((n,part)=>n+part[1].length/4,0),0) ?? 0,
      source:source ? {geometry:source.geometry, sampled:source.sampled===true,congestion:model.congestionKind==='overflow' ? source.overflow : model.congestion ? source.congestion : null} : null,
      congestionKind:model?.congestionKind ?? null,
      markers:markers.map(({rule,layer,x,y},index)=>({index,rule,layer,x,y})),
      paths:paths.map(({startpoint,endpoint,slack},index)=>({index,startpoint,endpoint,slack}))};
  }
  return {key,available,dir,stageViews,latestLabel,selectedStage:selected?.stage || '',selectStage:stage=>choose({dir,stage}),mode,status,model,focus,hidden,layersOpen,overlayOpen,heatmap,source,error,phase,detailError,markers,checkpoint:stageView?.stage,
    prepare,open,locate,loadCheckpoint,canDownload:!!(remoteView && source?.sampled),downloading:scope.state.downloading,setLayer,setHeatmap,snapshot,loadVisible,search:async value=>model && value.trim() ? searchLayoutNames(await model.lookup(),value) : [],
    setLayersOpen:layersOpen=>update({layersOpen,overlayOpen:false}),
    setOverlayOpen:overlayOpen=>update({overlayOpen,layersOpen:false}),
    setLayerPreset:preset=>model && update({hidden:preset==='all' ? [] : preset==='metal'
      ? ['instances','markers',...model.layers.filter(name=>! /^(?:m\d|met(?:al)?|li)/i.test(name))] : ['markers',...model.layers]}),
    preview:()=>update({mode:'preview',layersOpen:false,overlayOpen:false}),
    clear:()=>{scope.locationRequest=null;update({focus:null,detailError:null});},
  };
}
export function LayoutCanvas({inspection, size, view}) {
  const ref = useRef(null);
  const {model,hidden,heatmap,focus,markers,overlayOnly} = inspection;
  const geometry = useMemo(()=>layoutGeometry(model),[model]);
  const highlighted = useMemo(()=>layoutHighlight({model,hidden,focus}),[model.layers,hidden,focus]);
  useEffect(()=>{
    drawLayout(ref.current,{model,hidden,heatmap,focus,markers,overlayOnly},geometry,highlighted,size,view);
  },[model,geometry,hidden,heatmap,focus,highlighted,markers,overlayOnly,size,view.zoom,view.x,view.y]);
  return <canvas className="eda-layout-canvas" ref={ref} data-eda-layout-canvas
    data-eda-layout-focus={focus?.kind} data-eda-layout-heatmap={heatmap} aria-hidden="true"/>;
}
