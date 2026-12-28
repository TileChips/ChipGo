import {dshDom} from './dsh-dom.mjs';
import calibrationWordmark from '../../../../docs/brand/chipgo/chipgo-wordmark.svg';
import {displacementSlices,encodeDisplacementPNG} from './liquid-optics.mjs';

let activeController=null;
export const liquidGlassState=()=>activeController?.snapshot() || {backend:'unavailable'};
export const previewLiquidGlass=args=>{
  if(!activeController)throw Error('Liquid Glass controller is not ready');
  return activeController.preview(args);
};

const SVG='http://www.w3.org/2000/svg';
// A neutral 1px map prevents an empty SVG image request while the sized map is
// generated. Empty resource names also break Electron's startup URL audit.
const NEUTRAL_MAP='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNoaGj4DwAFhAKAjM1mJgAAAABJRU5ErkJggg==';
// Width of the refracting edge and peak displacement, in CSS pixels.
// Primary actions only need the moving rim above their opaque fill.
const optics = {
  sidebar: {band:9, strength:5},
  header: {band:9, strength:5},
  composer: {band:8, strength:4},
  menu: {band:7, strength:5.5},
  dialog: {band:10, strength:6},
  selection: {band:5, strength:2.5},
  calibration: {band:9, strength:5},
};
const targets={sidebar:dshDom.sidebarCol,header:`.eda-wb-header,${dshDom.conversationRoot}:not([data-phase=hero]) ${dshDom.conversationHeader}`,composer:dshDom.composerCard,menu:'.eda-context-select-menu,[role="menu"]:not([data-eda-model-list]),[data-eda-model-menu]',dialog:'.eda-detail-dialog,.eda-task-dialog,dialog.eda-modal[open],[data-shortcut-modal="settings"],[role="presentation"]>[role="dialog"][aria-modal="true"]',primary:'.eda-workbench :is(.eda-btn-primary,.eda-btn-accent):not(:disabled)'};
const surfaceSelector=Object.values(targets).join(',');
const movingFrame = `${dshDom.frame}:is([data-eda-frame-resizing], [data-dragging])`;

export function installLiquidGlass() {
  const records=new Map(),groups=new Map(),textures=new Map(),deferredMaps=new Set();
  const resizingFrame=()=>document.querySelector(movingFrame);
  const motion=matchMedia('(prefers-reduced-motion: reduce)'),transparency=matchMedia('(prefers-reduced-transparency: reduce)');
  const supported=CSS.supports('backdrop-filter','url("#cm-optical-support")');
  let serial=0,scanFrame=0,pendingPreview=null,pointerFrame=0,pointer=null,hovered=null,disposed=false,baseline=false,previewTimer=0,fixture=null,textureFailure=null;
  const stats={mapsGenerated:0,pendingMaps:0,maxWorkMs:0,maxWorkPhase:'',phaseMaxMs:{},scans:0,pointerFrames:0};
  const svg=document.createElementNS(SVG,'svg'),defs=document.createElementNS(SVG,'defs');
  svg.setAttribute('data-cm-optical-defs','');svg.setAttribute('aria-hidden','true');
  svg.style.cssText='position:fixed;width:0;height:0;pointer-events:none;overflow:hidden';svg.append(defs);document.body.append(svg);
  const measure=(fn,phase='scan')=>{
    const start=performance.now();
    try{return fn();}
    finally{
      const elapsed=performance.now()-start;
      stats.phaseMaxMs[phase]=Math.max(stats.phaseMaxMs[phase]||0,elapsed);
      if(elapsed>stats.maxWorkMs){stats.maxWorkMs=elapsed;stats.maxWorkPhase=phase;}
    }
  };
  const enabled=()=>!baseline&&document.body.dataset.edaAppearance&&document.body.dataset.edaAppearance!=='classic'&&!document.body.hasAttribute('data-eda-reduce-transparency')&&!transparency.matches;
  const element=(tag,attrs)=>{const node=document.createElementNS(SVG,tag);for(const [k,v] of Object.entries(attrs))node.setAttribute(k,String(v));return node;};
  const texture=(width,height,radius,band)=>{
    const key=[width,height,radius,band].join(':');
    if(textures.has(key)){const value=textures.get(key);textures.delete(key);textures.set(key,value);return value;}
    const slices=displacementSlices(width,height,radius,band);stats.pendingMaps++;
    const value=new Promise(resolve=>{
      const pump=()=>{
        if(disposed){stats.pendingMaps--;resolve(null);return;}
        if(resizingFrame()){deferredMaps.add(pump);return;}
        const next=measure(()=>{const start=performance.now();let result;do{result=slices.next();}while(!result.done&&performance.now()-start<4);return result;},'map-generation');
        if(!next.done){setTimeout(pump,0);return;}
        // Encode the normal texture directly, without a canvas/GPU context.
        // Even OffscreenCanvas context creation can synchronously stall the
        // renderer while Chromium waits for the shared GPU process.
        const encoded=measure(()=>encodeDisplacementPNG(next.value),'map-preparation');
        void encoded.then(blob=>new Promise((done,reject)=>{if(!blob){reject(Error('Optical map encoding failed'));return;}const reader=new FileReader();reader.onload=()=>done(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);})).then(url=>{
          stats.pendingMaps--;stats.mapsGenerated++;resolve(url);
        }).catch(error=>{stats.pendingMaps--;textureFailure=String(error?.message||error);resolve(null);schedule();});
      };
      setTimeout(pump,0);
    });textures.set(key,value);
    while(textures.size>32)textures.delete(textures.keys().next().value);
    return value;
  };
  const resize=record=>measure(()=>{
    const {width,height,radius:measuredRadius}=record.size;
    if(width<2||height<2)return;
    const radius=Math.min(measuredRadius||12,width/2,height/2);
    if(record.kind==='primary')return;
    const {band,strength}=optics[record.kind];
    const key=[width,height,radius,band].join(':');if(key===record.key)return;record.key=key;
    record.filter.setAttribute('width',width);record.filter.setAttribute('height',height);
    record.image.setAttribute('width',width);record.image.setAttribute('height',height);
    record.displacement.setAttribute('scale',0);
    if(!supported||textureFailure)return;
    void texture(width,height,radius,band).then(url=>{
      if(!url||disposed||!records.has(record.node)||record.key!==key)return;
      if(record.kind==='calibration')record.map=url;
      record.image.setAttribute('href',record.refraction?url:NEUTRAL_MAP);
      record.displacement.setAttribute('scale',strength*2);
    });
    record.node.style.setProperty('--cm-optical-radius',radius+'px');
  },'surface-resize');
  const setState=(record,state,x=.28,y=.15)=>{
    if(!record)return;
    record.node.dataset.cmLightState=state;
    record.node.style.setProperty('--cm-light-x',`${motion.matches?28:x*100}%`);
    record.node.style.setProperty('--cm-light-y',`${motion.matches?15:y*100}%`);
    record.node.style.setProperty('--cm-press-scale',state==='pressed'&&!motion.matches&&['primary','selection'].includes(record.kind)?'.985':'1');
  };
  const resizeObserver=new ResizeObserver(entries=>{
    for(const entry of entries){
      const record=records.get(entry.target),box=entry.borderBoxSize[0];
      if(!record)continue;
      // The first notification usually reports exactly the size just read.
      if(box && record.size?.width===Math.round(box.inlineSize) && record.size?.height===Math.round(box.blockSize))continue;
      schedule();
      break;
    }
  });
  const setSize=(record,size)=>{
    const previous=record.size;
    if(!previous||previous.width!==size.width||previous.height!==size.height||previous.radius!==size.radius)record.dirty=true;
    record.size=size;
  };
  const attach=(node,kind)=>{
    let record=records.get(node);if(record)return record;
    const id=`cm-lens-${++serial}`;
    const filter=element('filter',{id,x:0,y:0,filterUnits:'userSpaceOnUse','color-interpolation-filters':'sRGB'});
    const image=element('feImage',{result:'lens',preserveAspectRatio:'none',href:NEUTRAL_MAP});
    const displacement=element('feDisplacementMap',{in:'SourceGraphic',in2:'lens',xChannelSelector:'R',yChannelSelector:'G'});
    filter.append(image,displacement);defs.append(filter);
    node.dataset.cmLiquid=kind;node.style.setProperty('--cm-refraction',supported?`url("#${id}")`:'none');
    let backing=null;
    if(kind==='dialog'||kind==='menu'){backing=document.createElement('span');backing.className='cm-liquid-reading-backing';backing.setAttribute('aria-hidden','true');node.append(backing);}
    record={node,kind,filter,image,displacement,backing,key:null,dirty:true,refraction:true};records.set(node,record);resizeObserver.observe(node,{box:'border-box'});setState(record,'idle');return record;
  };
  const detach=record=>{
    resizeObserver.unobserve(record.node);record.filter.remove();record.backing?.remove();records.delete(record.node);
    delete record.node.dataset.cmLiquid;delete record.node.dataset.cmLightState;
    for(const name of ['--cm-refraction','--cm-optical-radius','--cm-light-x','--cm-light-y','--cm-press-scale'])record.node.style.removeProperty(name);
    if(hovered===record)hovered=null;
  };
  const updateGroup=({nav,selected,box,previous,radius})=>{
    let group=groups.get(nav);
    if(!group){
      const lens=document.createElement('span');lens.className='cm-selection-lens';lens.setAttribute('aria-hidden','true');nav.append(lens);
      nav.dataset.cmSelectionGroup='';group={lens,selected:null};groups.set(nav,group);attach(lens,'selection');
    }
    const {width,height}=box;
    if(group.selected!==selected){
      group.animation?.cancel();
      group.animation=null;
      if(group.selected)delete group.selected.dataset.cmSelectionAnchor;
      group.selected=selected;
      selected.dataset.cmSelectionAnchor='';
      if(previous?.width && previous.height && width && height && !motion.matches){
        group.animation=group.lens.animate([
          {transform:`translate(${previous.left-box.left}px,${previous.top-box.top}px) scale(${previous.width/width},${previous.height/height})`},
          {transform:'none'},
        ],{duration:200,easing:'cubic-bezier(.2,.8,.2,1)'});
      }
    }
    setSize(records.get(group.lens),{width:Math.round(width),height:Math.round(height),radius});
  };
  const removeGroup=(nav,group)=>{
    group.animation?.cancel();
    if(group.selected)delete group.selected.dataset.cmSelectionAnchor;
    const record=records.get(group.lens);if(record)detach(record);
    group.lens.remove();delete nav.dataset.cmSelectionGroup;groups.delete(nav);
  };
  const surfaceSize=node=>({width:node.offsetWidth,height:node.offsetHeight,radius:parseFloat(getComputedStyle(node).borderTopLeftRadius)});
  const readGeometry=()=>{
    const candidates=[];
    for(const [kind,selector] of Object.entries(targets)){
      for(const node of document.querySelectorAll(selector)){
        // Inputs and buttons inside a glass sheet are thin controls on that
        // same material; a second refracting backdrop would double the cost.
        if(node.parentElement?.closest(surfaceSelector))continue;
        const box=node.getClientRects()[0];
        if(!box||box.bottom<0||box.top>innerHeight||box.right<0||box.left>innerWidth)continue;
        candidates.push({node,kind,size:surfaceSize(node)});
      }
    }
    if(fixture){
      const {lens}=fixture;
      fixture.bounds=lens.getBoundingClientRect();
      candidates.push({node:lens,kind:'calibration',size:surfaceSize(lens)});
    }
    const navs=new Set(),groupGeometry=[];
    for(const nav of document.querySelectorAll('.eda-workbench-tabs')){
      const selected=nav.querySelector('[role="tab"][aria-selected="true"]');
      if(!selected?.getClientRects().length)continue;
      navs.add(nav);
      const group=groups.get(nav),box=selected.getBoundingClientRect();
      const previous=group?.selected!==selected ? group?.lens.getBoundingClientRect() : null;
      groupGeometry.push({nav,selected,box,previous,radius:parseFloat(getComputedStyle(selected).borderTopLeftRadius)});
    }
    return {candidates,navs,groupGeometry};
  };
  const scan=()=>measure(()=>{
    if(disposed)return;stats.scans++;
    const mode=enabled()?(supported&&!textureFailure?'optical':'fallback'):'off';
    if(mode==='off'){
      if(document.body.dataset.cmLiquidMode!==mode)document.body.dataset.cmLiquidMode=mode;
      document.body.removeAttribute('data-cm-overlay-open');
      for(const record of [...records.values()])detach(record);
      for(const [nav,group] of groups)removeGroup(nav,group);
      return;
    }
    // Keep the whole scan timed, including geometry and all layer updates.
    const {candidates,navs,groupGeometry}=measure(readGeometry,'geometry');
    const present=new Set();
    if(document.body.dataset.cmLiquidMode!==mode)document.body.dataset.cmLiquidMode=mode;

    // A visible modal owns the optical focus. Its background is still visible
    // through the scrim, but need not be sampled a second time.
    document.body.toggleAttribute('data-cm-overlay-open',candidates.some(item=>item.kind==='dialog'));
    for(const {node,kind,size} of candidates){present.add(node);setSize(attach(node,kind),size);}
    for(const geometry of groupGeometry)updateGroup(geometry);
    for(const [nav,group] of groups){
      if(!navs.has(nav))removeGroup(nav,group);
      else present.add(group.lens);
    }
    for(const record of [...records.values()]){
      if(!present.has(record.node)||!record.node.isConnected){detach(record);continue;}
      if(record.dirty){record.dirty=false;resize(record);}
    }
  });
  // A timer after requestAnimationFrame can run after another panel has
  // mutated the DOM. A one-shot root resize observation runs after layout,
  // so reading all surfaces (including previews) needs no forced reflow.
  const afterLayout=new ResizeObserver(()=>{
    afterLayout.disconnect();
    scanFrame=0;
    if(disposed||resizingFrame())return;
    const pending=pendingPreview;
    pendingPreview=null;
    try{scan();pending?.resolve();}
    catch(error){if(!pending)throw error;pending.reject(error);}
  });
  function schedule(){
    if(disposed||resizingFrame())return;
    if(!scanFrame)scanFrame=requestAnimationFrame(()=>afterLayout.observe(document.documentElement));
    for(const pump of deferredMaps)setTimeout(pump,0);
    deferredMaps.clear();
  }
  function scanForPreview(){
    pendingPreview??=Promise.withResolvers();
    schedule();
    return pendingPreview.promise;
  }
  const recordAt=node=>{
    if(!(node instanceof Element))return null;
    const group=groups.get(node.closest('[data-cm-selection-group]'));
    return group?records.get(group.lens):records.get(node.closest('[data-cm-liquid]'));
  };
  const applyPointer=()=>measure(()=>{
    pointerFrame=0;if(!pointer)return;stats.pointerFrames++;
    const {record,x,y,state}=pointer;pointer=null;
    const box=record?.node.isConnected && !record.node.closest(movingFrame) && record.node.getBoundingClientRect();
    if(hovered&&hovered!==record)setState(hovered,'idle');hovered=record;
    if(box)setState(record,state,Math.max(0,Math.min(1,(x-box.left)/box.width)),Math.max(0,Math.min(1,(y-box.top)/box.height)));
  },'pointer');
  const onPointer=event=>{
    if(motion.matches)return;
    const record=recordAt(event.target);
    // Clicking a child control must not tint the entire sidebar or header.
    const pressed=(event.type==='pointerdown'||event.buttons) && record?.kind!=='sidebar' && record?.kind!=='header';
    pointer={record,x:event.clientX,y:event.clientY,state:pressed?'pressed':'hover'};
    if(!pointerFrame)pointerFrame=requestAnimationFrame(applyPointer);
  };
  const clearPointer=()=>{
    cancelAnimationFrame(pointerFrame);pointerFrame=0;pointer=null;
    if(hovered)setState(hovered,'idle');
    hovered=null;
  };
  for(const name of ['pointermove','pointerdown','pointerup'])document.addEventListener(name,onPointer,{passive:true});
  for(const name of ['pointerleave','pointercancel'])document.addEventListener(name,clearPointer);
  window.addEventListener('blur',clearPointer);
  const mutation=new MutationObserver(changes=>{
    if(changes.some(change=>!svg.contains(change.target)))schedule();
  });
  mutation.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-selected','open','data-eda-appearance','data-eda-density','data-eda-reduce-transparency','data-sidebar-collapsed','data-ds-dark-theme','data-eda-frame-resizing','data-dragging']});
  motion.addEventListener('change',clearPointer);transparency.addEventListener('change',schedule);window.addEventListener('resize',schedule);
  document.addEventListener('scroll',schedule,{capture:true,passive:true});
  const removeFixture=()=>{if(fixture){const record=records.get(fixture.lens);if(record)detach(record);fixture.root.remove();fixture=null;}};
  const snapshot=()=>({backend:baseline?'baseline':!enabled()?'opaque-or-classic':supported&&!textureFailure?'svg-refraction':'frosted-fallback',fallbackReason:textureFailure||(!supported?'SVG backdrop filters unsupported':null),reducedMotion:motion.matches,surfaces:records.size,mapCache:textures.size,...stats});
  const preview=async({surface,state='idle',x=.5,y=.5,refraction=true})=>{
    if(state==='baseline'&&surface!=='all')throw Error('Baseline preview requires all surfaces');
    if(state==='dismiss'&&surface!=='calibration')throw Error('Dismiss requires the calibration surface');
    clearTimeout(previewTimer);
    if(surface==='all'){
      baseline=state==='baseline';removeFixture();await scanForPreview();
      previewTimer=setTimeout(()=>{baseline=false;schedule();},30000);return snapshot();
    }
    if(surface==='calibration'){
      if(state==='dismiss'){removeFixture();return snapshot();}
      if(!fixture){
        const root=document.createElement('div');root.className='cm-optical-calibration';root.setAttribute('data-cm-calibration','');
        root.innerHTML='<div class="cm-calibration-pattern"></div><div class="cm-calibration-lens"><strong><img alt="ChipGO"> 0123456789</strong><span>材质校验 / Material check</span></div>';
        root.querySelector('img').src=calibrationWordmark;
        document.body.append(root);fixture={root,lens:root.querySelector('.cm-calibration-lens')};
      }
      await scanForPreview();
      const record=records.get(fixture?.lens);if(!record)throw Error('Optical appearance must be enabled');
      // Switching to zero scale can shift pixels on Retina displays. Compare
      // the neutral and refracting maps through the same filter instead.
      record.refraction=refraction;
      if(record.map)record.image.setAttribute('href',refraction?record.map:NEUTRAL_MAP);
      setState(record,state,x,y);
      const {x:left,y:top,width,height}=fixture.bounds;return {...snapshot(),bounds:{x:left,y:top,width,height}};
    }
    await scanForPreview();const kind=surface==='tabs'?'selection':surface;
    const record=[...records.values()].find(item=>item.kind===kind);if(!record)throw Error('Material surface is not visible');
    setState(record,state,x,y);previewTimer=setTimeout(()=>setState(record,'idle'),2000);return snapshot();
  };
  activeController={snapshot,preview};schedule();
  return ()=>{
    disposed=true;cancelAnimationFrame(scanFrame);afterLayout.disconnect();cancelAnimationFrame(pointerFrame);clearTimeout(previewTimer);
    pendingPreview?.reject(Error('Liquid Glass controller closed'));
    for(const pump of deferredMaps)pump();
    deferredMaps.clear();
    mutation.disconnect();resizeObserver.disconnect();motion.removeEventListener('change',clearPointer);transparency.removeEventListener('change',schedule);window.removeEventListener('resize',schedule);
    document.removeEventListener('scroll',schedule,true);
    for(const name of ['pointermove','pointerdown','pointerup'])document.removeEventListener(name,onPointer);
    for(const name of ['pointerleave','pointercancel'])document.removeEventListener(name,clearPointer);
    window.removeEventListener('blur',clearPointer);
    removeFixture();for(const record of [...records.values()])detach(record);for(const [nav,group] of groups)removeGroup(nav,group);
    svg.remove();delete document.body.dataset.cmLiquidMode;document.body.removeAttribute('data-cm-overlay-open');activeController=null;
  };
}
