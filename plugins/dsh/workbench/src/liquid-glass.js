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
const targets={sidebar:'.pI_x6G_sidebarCol',header:'.eda-wb-header,.wSkVaW_root:not([data-phase=hero]) .wSkVaW_header',composer:'.uV2eYG_card',menu:'.eda-context-select-menu,[role="menu"]:not([data-eda-model-list]),[data-eda-model-menu]',dialog:'.eda-detail-dialog,.eda-task-dialog,dialog.eda-modal[open],[data-shortcut-modal="settings"],[role="presentation"]>[role="dialog"][aria-modal="true"]',primary:'.eda-workbench :is(.eda-btn-primary,.eda-btn-accent):not(:disabled)'};
const surfaceSelector=Object.values(targets).join(',');
const movingFrame = '.pI_x6G_frame:is([data-eda-frame-resizing], [data-dragging])';

export function installLiquidGlass() {
  const records=new Map(),groups=new Map(),textures=new Map(),deferredMaps=new Set();
  const resizingFrame=()=>document.querySelector(movingFrame);
  const motion=matchMedia('(prefers-reduced-motion: reduce)'),transparency=matchMedia('(prefers-reduced-transparency: reduce)');
  const supported=CSS.supports('backdrop-filter','url("#cm-optical-support")');
  let serial=0,scanFrame=0,scanTimer=0,pointerFrame=0,pointer=null,hovered=null,disposed=false,baseline=false,previewTimer=0,fixture=null,textureFailure=null;
  const stats={mapsGenerated:0,pendingMaps:0,maxWorkMs:0,maxWorkPhase:'',scans:0,pointerFrames:0};
  const svg=document.createElementNS(SVG,'svg'),defs=document.createElementNS(SVG,'defs');
  svg.setAttribute('data-cm-optical-defs','');svg.setAttribute('aria-hidden','true');
  svg.style.cssText='position:fixed;width:0;height:0;pointer-events:none;overflow:hidden';svg.append(defs);document.body.append(svg);
  const measure=(fn,phase='scan')=>{const start=performance.now();const value=fn(),elapsed=performance.now()-start;if(elapsed>stats.maxWorkMs){stats.maxWorkMs=elapsed;stats.maxWorkPhase=phase;}return value;};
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
    const {width,height,radius:measuredRadius}=record.size || {width:record.node.offsetWidth,height:record.node.offsetHeight,radius:parseFloat(getComputedStyle(record.node).borderTopLeftRadius)};
    if(width<2||height<2)return;
    const radius=Math.min(measuredRadius||12,width/2,height/2);
    if(record.kind==='primary')return;
    const {band,strength}=optics[record.kind];
    const key=[width,height,radius,band].join(':');if(key===record.key)return;record.key=key;
    record.filter.setAttribute('width',width);record.filter.setAttribute('height',height);
    record.image.setAttribute('width',width);record.image.setAttribute('height',height);
    record.displacement.setAttribute('scale',0);record.strength=strength;
    if(!supported||textureFailure)return;
    void texture(width,height,radius,band).then(url=>{
      if(!url||disposed||!records.has(record.node)||record.key!==key)return;
      record.image.setAttribute('href',url);record.displacement.setAttribute('scale',record.refraction?strength*2:0);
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
    for(const entry of entries){const record=records.get(entry.target);if(record)record.dirty=true;}
    schedule();
  });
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
    record={node,kind,filter,image,displacement,backing,key:null,dirty:true,refraction:true};records.set(node,record);resizeObserver.observe(node);setState(record,'idle');return record;
  };
  const detach=record=>{
    resizeObserver.unobserve(record.node);record.filter.remove();record.backing?.remove();records.delete(record.node);
    delete record.node.dataset.cmLiquid;delete record.node.dataset.cmLightState;
    for(const name of ['--cm-refraction','--cm-optical-radius','--cm-light-x','--cm-light-y','--cm-press-scale'])record.node.style.removeProperty(name);
    if(hovered===record)hovered=null;
  };
  const updateGroup=({nav,selected,left,top,width,height,previous,radius})=>{
    let group=groups.get(nav);
    if(!group){
      const lens=document.createElement('span');lens.className='cm-selection-lens';lens.setAttribute('aria-hidden','true');nav.append(lens);
      nav.dataset.cmSelectionGroup='';group={lens,selected:null};groups.set(nav,group);attach(lens,'selection');
      resizeObserver.observe(nav);
    }
    const changedTab=group.selected!==selected;
    if(changedTab){
      if(group.selected)resizeObserver.unobserve(group.selected);
      resizeObserver.observe(selected);
    }
    const key=[left,top,width,height].join(':');
    group.selected=selected;
    if(group.key===key)return;
    // Querying all animations after a DOM write forces a style recalculation.
    group.animation?.cancel();
    group.animation=null;
    group.lens.style.width=width+'px';group.lens.style.height=height+'px';
    group.lens.style.transform=`translate(${left}px,${top}px)`;
    if(changedTab&&previous&&!motion.matches)group.animation=group.lens.animate([
      {transform:`translate(${previous.left}px,${previous.top}px) scale(${previous.width/width},${previous.height/height})`},
      {transform:`translate(${left}px,${top}px) scale(1,1)`},
    ],{duration:200,easing:'cubic-bezier(.2,.8,.2,1)'});
    group.key=key;
    const record=records.get(group.lens);
    record.dirty=true;
    record.size={width:Math.round(width),height:Math.round(height),radius};
  };
  const removeGroup=(nav,group)=>{
    group.animation?.cancel();
    resizeObserver.unobserve(nav);
    if(group.selected)resizeObserver.unobserve(group.selected);
    const record=records.get(group.lens);if(record)detach(record);
    group.lens.remove();delete nav.dataset.cmSelectionGroup;groups.delete(nav);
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
    const present=new Set(),candidates=[];
    for(const [kind,selector] of Object.entries(targets)){
      for(const node of document.querySelectorAll(selector)){
        const box=node.getBoundingClientRect();
        if(!node.getClientRects().length||box.bottom<0||box.top>innerHeight||box.right<0||box.left>innerWidth)continue;
        // Inputs and buttons inside a glass sheet are thin controls on that
        // same material; a second refracting backdrop would double the cost.
        if(node.parentElement?.closest(surfaceSelector))continue;
        candidates.push({node,kind,size:{width:node.offsetWidth,height:node.offsetHeight,radius:parseFloat(getComputedStyle(node).borderTopLeftRadius)}});
      }
    }
    // Read the complete geometry before attaching layers or changing styles.
    // Interleaving these reads and writes forces repeated full-app layouts.
    const navs=new Set(),groupGeometry=[];
    for(const nav of document.querySelectorAll('.eda-workbench-tabs')){
      const selected=nav.querySelector('[role="tab"][aria-selected="true"]');
      if(!selected?.getClientRects().length)continue;
      navs.add(nav);
      const group=groups.get(nav), parent=nav.getBoundingClientRect(), box=selected.getBoundingClientRect();
      const origin={left:parent.left+nav.clientLeft-nav.scrollLeft,top:parent.top+nav.clientTop-nav.scrollTop};
      const previous=group?.selected!==selected ? group?.lens.getBoundingClientRect() : null;
      groupGeometry.push({nav,selected,radius:parseFloat(getComputedStyle(selected).borderTopLeftRadius),left:box.left-origin.left,top:box.top-origin.top,width:box.width,height:box.height,
        previous:previous?{left:previous.left-origin.left,top:previous.top-origin.top,width:previous.width,height:previous.height}:null});
    }
    if(document.body.dataset.cmLiquidMode!==mode)document.body.dataset.cmLiquidMode=mode;

    // A visible modal owns the optical focus. Its background is still visible
    // through the scrim, but need not be sampled a second time.
    document.body.toggleAttribute('data-cm-overlay-open',candidates.some(item=>item.kind==='dialog'));
    for(const {node,kind,size} of candidates){present.add(node);const record=attach(node,kind);record.size=size;}
    for(const geometry of groupGeometry)updateGroup(geometry);
    for(const [nav,group] of groups){
      if(!navs.has(nav))removeGroup(nav,group);
      else present.add(group.lens);
    }
    if(fixture){present.add(fixture.lens);attach(fixture.lens,'calibration');}
    for(const record of [...records.values()]){
      if(!present.has(record.node)||!record.node.isConnected){detach(record);continue;}
      if(record.dirty){record.dirty=false;resize(record);}
    }
  });
  function schedule(){
    if(disposed||resizingFrame())return;
    // Let the browser lay out new panels before reading their geometry.
    // Coalesce DOM, resize and scroll events across that rendering step.
    if(!scanFrame&&!scanTimer)scanFrame=requestAnimationFrame(()=>{
      scanFrame=0;
      scanTimer=setTimeout(()=>{
        scanTimer=0;
        if(!disposed&&!resizingFrame())scan();
      },0);
    });
    for(const pump of deferredMaps)setTimeout(pump,0);
    deferredMaps.clear();
  }
  const recordAt=node=>{
    if(!(node instanceof Element))return null;
    const group=groups.get(node.closest('[data-cm-selection-group]'));
    return group?records.get(group.lens):records.get(node.closest('[data-cm-liquid]'));
  };
  const applyPointer=()=>measure(()=>{
    pointerFrame=0;if(!pointer)return;stats.pointerFrames++;
    const {record,x,y,state}=pointer;pointer=null;
    if(hovered&&hovered!==record)setState(hovered,'idle');hovered=record;
    if(!record||!record.node.isConnected||record.node.closest(movingFrame))return;
    const box=record.node.getBoundingClientRect();setState(record,state,Math.max(0,Math.min(1,(x-box.left)/box.width)),Math.max(0,Math.min(1,(y-box.top)/box.height)));
  });
  const onPointer=event=>{
    if(motion.matches)return;
    pointer={record:recordAt(event.target),x:event.clientX,y:event.clientY,state:event.type==='pointerdown'?'pressed':event.buttons?'pressed':'hover'};
    if(!pointerFrame)pointerFrame=requestAnimationFrame(applyPointer);
  };
  const clearPointer=()=>{if(hovered)setState(hovered,'idle');hovered=null;};
  for(const name of ['pointermove','pointerdown','pointerup'])document.addEventListener(name,onPointer,{passive:true});
  document.addEventListener('pointerleave',clearPointer);window.addEventListener('blur',clearPointer);
  const mutation=new MutationObserver(changes=>{
    if(changes.some(change=>!svg.contains(change.target)))schedule();
  });
  mutation.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-selected','open','data-eda-appearance','data-eda-density','data-eda-reduce-transparency','data-sidebar-collapsed','data-ds-dark-theme','data-eda-frame-resizing','data-dragging']});
  motion.addEventListener('change',clearPointer);transparency.addEventListener('change',schedule);window.addEventListener('resize',schedule);
  document.addEventListener('scroll',schedule,{capture:true,passive:true});
  const removeFixture=()=>{if(fixture){const record=records.get(fixture.lens);if(record)detach(record);fixture.root.remove();fixture=null;}};
  const snapshot=()=>({backend:baseline?'baseline':!enabled()?'opaque-or-classic':supported&&!textureFailure?'svg-refraction':'frosted-fallback',fallbackReason:textureFailure||(!supported?'SVG backdrop filters unsupported':null),reducedMotion:motion.matches,surfaces:records.size,mapCache:textures.size,...stats});
  const preview=({surface,state='idle',x=.5,y=.5,refraction=true})=>{
    if(state==='baseline'&&surface!=='all')throw Error('Baseline preview requires all surfaces');
    if(state==='dismiss'&&surface!=='calibration')throw Error('Dismiss requires the calibration surface');
    clearTimeout(previewTimer);
    if(surface==='all'){
      baseline=state==='baseline';removeFixture();scan();
      previewTimer=setTimeout(()=>{baseline=false;schedule();},30000);return snapshot();
    }
    if(surface==='calibration'){
      if(state==='dismiss'){removeFixture();return snapshot();}
      if(!fixture){
        const root=document.createElement('div');root.className='cm-optical-calibration';root.setAttribute('data-cm-calibration','');
        root.innerHTML='<div class="cm-calibration-pattern"></div><div class="cm-calibration-lens"><strong><img alt="ChipGO"> 0123456789</strong><span>材质校验 / Material check</span></div>';
        root.querySelector('img').src=calibrationWordmark;
        document.body.append(root);fixture={root,lens:root.querySelector('.cm-calibration-lens')};scan();
      }
      const record=records.get(fixture.lens);if(!record)throw Error('Optical appearance must be enabled');
      record.refraction=refraction;record.displacement.setAttribute('scale',refraction?optics.calibration.strength*2:0);setState(record,state,x,y);
      const rect=fixture.lens.getBoundingClientRect();return {...snapshot(),bounds:{x:rect.x,y:rect.y,width:rect.width,height:rect.height}};
    }
    scan();const kind=surface==='tabs'?'selection':surface;
    const record=[...records.values()].find(item=>item.kind===kind);if(!record)throw Error('Material surface is not visible');
    setState(record,state,x,y);previewTimer=setTimeout(()=>setState(record,'idle'),2000);return snapshot();
  };
  activeController={snapshot,preview};schedule();
  return ()=>{
    disposed=true;cancelAnimationFrame(scanFrame);clearTimeout(scanTimer);cancelAnimationFrame(pointerFrame);clearTimeout(previewTimer);
    for(const pump of deferredMaps)pump();
    deferredMaps.clear();
    mutation.disconnect();resizeObserver.disconnect();motion.removeEventListener('change',clearPointer);transparency.removeEventListener('change',schedule);window.removeEventListener('resize',schedule);
    document.removeEventListener('scroll',schedule,true);
    for(const name of ['pointermove','pointerdown','pointerup'])document.removeEventListener(name,onPointer);
    document.removeEventListener('pointerleave',clearPointer);window.removeEventListener('blur',clearPointer);
    removeFixture();for(const record of [...records.values()])detach(record);for(const [nav,group] of groups){group.lens.remove();delete nav.dataset.cmSelectionGroup;}
    svg.remove();delete document.body.dataset.cmLiquidMode;document.body.removeAttribute('data-cm-overlay-open');activeController=null;
  };
}
