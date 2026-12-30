export const MIN_LAYOUT_ZOOM = 0.05;
export const MAX_PREVIEW_ZOOM = 64;
// CSS pixels per micron. A 1 nm feature spans two CSS pixels at this scale.
export const MAX_LAYOUT_PIXELS_PER_MICRON = 2000;
export function maxLayoutZoom(model, size) {
  const scale = model && layoutScale(model.die, size) * model.units;
  return scale > 0 ? MAX_LAYOUT_PIXELS_PER_MICRON / scale : MAX_PREVIEW_ZOOM;
}
export function showsLayoutDetails(zoom, pixelsPerMicron) {
  return zoom >= 2 || pixelsPerMicron >= 100;
}
export function zoomLayout(view, zoom, anchor = {x: 0, y: 0}, maxZoom = MAX_PREVIEW_ZOOM) {
  const next = Math.min(maxZoom, Math.max(MIN_LAYOUT_ZOOM, zoom));
  const ratio = next / view.zoom;
  return {zoom: next, x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio};
}
export const panLayout = (view, dx, dy) => ({...view, x: view.x + dx, y: view.y + dy});
export const fitLayout = () => ({zoom: 1, x: 0, y: 0});
export const normalizeLayoutName = name => name.trim().replace(/\\(.)/g,'$1');

export function searchLayoutNames(model, input, limit = 20) {
  const query = normalizeLayoutName(input).toLowerCase();
  const type = /^(net|inst):\s*/.exec(query)?.[1];
  const needle = query.replace(/^(net|inst):\s*/, '');
  if (!model || !query) return [];
  const groups = [[],[],[],[]];
  for (const [kind,names] of [['net',model.netNames],['instance',model.instanceNames]]) {
    if (type && type !== (kind==='net' ? 'net' : 'inst')) continue;
    for (const name of names) {
      const candidate = normalizeLayoutName(name).toLowerCase();
      let rank = candidate===needle ? 0 : candidate.startsWith(needle) ? 1 : candidate.includes(needle) ? 2 : -1;
      if (rank < 0 && needle.length > 1) {
        let offset = 0;
        for (const char of needle) {
          offset = candidate.indexOf(char, offset)+1;
          if (!offset) break;
        }
        if (offset) rank = 3;
      }
      if (rank >= 0 && groups[rank].length < limit) groups[rank].push({kind,name});
    }
  }
  return groups.flat().slice(0,limit);
}

export function layoutCoordinates(die, size, view, x, y) {
  const scale = layoutScale(die,size)*view.zoom;
  return [(die[0]+die[2])/2+(x-size.width/2-view.x)/scale,
    (die[1]+die[3])/2-(y-size.height/2-view.y)/scale];
}

export function visibleLayoutBounds(die, size, view) {
  const [left,top]=layoutCoordinates(die,size,view,0,0);
  const [right,bottom]=layoutCoordinates(die,size,view,size.width,size.height);
  return [left,bottom,right,top];
}

export function intersectsLayout(a,b) {
  return a[0]<=b[2] && a[2]>=b[0] && a[1]<=b[3] && a[3]>=b[1];
}

const instanceIndexes=new WeakMap();
export function layoutHitIndex(model) {
  let instances=instanceIndexes.get(model.instances);
  if (!instances) {
    instances=buildHitIndex({...model,nets:[]});
    instanceIndexes.set(model.instances,instances);
  }
  const routes=buildHitIndex({...model,instances:[]});
  return (x,y,radius,hidden)=>{
    const net=routes(x,y,radius,hidden);
    if (net?.distance===0) return net;
    const cell=instances(x,y,radius,hidden);
    return !cell || (net && net.distance<=cell.distance+radius/2) ? net : cell;
  };
}

function buildHitIndex(model) {
  const {die,layers}=model;
  const bins=64, cells=new Map(), wide=[];
  const col=x=>Math.max(0,Math.min(bins-1,Math.floor((x-die[0])*bins/(die[2]-die[0]))));
  const row=y=>Math.max(0,Math.min(bins-1,Math.floor((y-die[1])*bins/(die[3]-die[1]))));
  function insert(kind,name,layer,boxes,offset) {
    const x1=col(boxes[offset]), x2=col(boxes[offset+2]), y1=row(boxes[offset+1]), y2=row(boxes[offset+3]);
    const item={kind,name,layer,boxes,offset};
    if ((x2-x1+1)*(y2-y1+1)>64) { wide.push(item); return; }
    for (let y=y1;y<=y2;y++) for (let x=x1;x<=x2;x++) {
      const key=bins*y+x;
      if (!cells.has(key)) cells.set(key,[]);
      cells.get(key).push(item);
    }
  }
  for (const instance of model.instances) if (!instance[5]) insert('instance',instance[0],'instances',instance,1);
  for (const [name,parts] of model.nets) for (const [layer,boxes] of parts) {
    for (let i=0;i<boxes.length;i+=4) insert('net',name,layers[layer],boxes,i);
  }
  return (x,y,radius,hidden)=>{
    let closest=null, score=Infinity;
    const seen=new Set();
    function consider(items) {
      for (const item of items || []) {
        if (seen.has(item) || hidden.includes(item.layer)) continue;
        seen.add(item);
        const {boxes,offset:i}=item;
        const distance=Math.hypot(Math.max(boxes[i]-x,0,x-boxes[i+2]),Math.max(boxes[i+1]-y,0,y-boxes[i+3]));
        if (distance>radius) continue;
        const rank=distance+(item.kind==='instance' ? radius/2 : 0);
        if (rank<score) { closest={...item,distance}; score=rank; }
      }
    }
    for (let by=row(y-radius);by<=row(y+radius);by++) for (let bx=col(x-radius);bx<=col(x+radius);bx++) consider(cells.get(bins*by+bx));
    consider(wide);
    return closest;
  };
}

export function layoutScale(die, size) {
  return 0.92 * Math.min(size.width / (die[2] - die[0]), size.height / (die[3] - die[1]));
}

export function focusLayout(die, bounds, size, maxZoom = MAX_PREVIEW_ZOOM) {
  const scale = layoutScale(die, size);
  const zoom = Math.min(maxZoom, Math.max(1, Math.min(
    0.6 * size.width / (scale * Math.max(1, bounds[2]-bounds[0])),
    0.6 * size.height / (scale * Math.max(1, bounds[3]-bounds[1])),
    bounds[2] === bounds[0] && bounds[3] === bounds[1] ? 12 : maxZoom,
  )));
  return {
    zoom,
    x: (die[0] + die[2] - bounds[0] - bounds[2]) * scale * zoom / 2,
    y: (bounds[1] + bounds[3] - die[1] - die[3]) * scale * zoom / 2,
  };
}

export function placementDensity(core, instances, bins = 32) {
  const [left,bottom,right,top] = core;
  const width = (right-left)/bins, height = (top-bottom)/bins;
  if (!(width > 0) || !(height > 0) || !instances.length || !instances.some(row=>!row[5])) return null;
  const cells = Array.from({length:bins*bins},(_,i)=>{
    const x = left + (i%bins)*width, y = bottom + Math.floor(i/bins)*height;
    return [x,y,x+width,y+height,0];
  });
  for (const [,x1,y1,x2,y2,filler] of instances) {
    if (filler || x1 >= right || x2 <= left || y1 >= top || y2 <= bottom) continue;
    const startX = Math.max(0,Math.floor((x1-left)/width)), stopX = Math.min(bins,Math.ceil((x2-left)/width));
    const startY = Math.max(0,Math.floor((y1-bottom)/height)), stopY = Math.min(bins,Math.ceil((y2-bottom)/height));
    for (let y=startY;y<stopY;y++) for (let x=startX;x<stopX;x++) {
      const cell=cells[y*bins+x];
      cell[4] += Math.max(0,Math.min(cell[2],x2)-Math.max(cell[0],x1))
        * Math.max(0,Math.min(cell[3],y2)-Math.max(cell[1],y1)) / (width*height);
    }
  }
  return cells;
}

export function layoutFocus(model, kind, item) {
  const nets = [], instances = [], bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const include = (x1,y1,x2,y2) => {
    bounds[0]=Math.min(bounds[0],x1); bounds[1]=Math.min(bounds[1],y1);
    bounds[2]=Math.max(bounds[2],x2); bounds[3]=Math.max(bounds[3],y2);
  };
  const name = value => typeof value === 'string' ? normalizeLayoutName(value) : '';
  const netNames = kind==='net' ? [item] : kind==='path' ? item.nets || [] : [item.net];
  const instanceNames = kind==='instance' ? [item] : kind==='path' ? item.instances || [] : [item.instance];
  for (const id of new Set(netNames.map(name).filter(Boolean))) {
    const net=model.netIndex.get(id);
    if (net) nets.push(net[1]);
  }
  for (const id of new Set(instanceNames.map(name).filter(Boolean))) {
    const instance=model.instanceIndex.get(id);
    if (instance) instances.push(instance.slice(1,5));
  }
  let marker = null;
  if (kind==='marker' && Number.isFinite(item.x) && Number.isFinite(item.y)) {
    const box = item.bounds ?? [item.x,item.y,item.x,item.y];
    marker=box.map(value=>value*model.units);
    include(...marker);
  } else {
    for (const parts of nets) for (const [,boxes] of parts) {
      for (let i=0;i<boxes.length;i+=4) include(boxes[i],boxes[i+1],boxes[i+2],boxes[i+3]);
    }
    instances.forEach(box=>include(...box));
  }
  if (!bounds.every(Number.isFinite)) return null;
  return {kind,bounds,nets,instances,marker,label:kind==='marker' ? item.rule
    : kind==='path' ? `${item.startpoint} → ${item.endpoint}` : item,
  partial:kind==='path' && (!nets.length || nets.length < new Set(netNames.map(name).filter(Boolean)).size ||
    instances.length < new Set(instanceNames.map(name).filter(Boolean)).size)};
}

/** Remote verdicts can precede the actual database by several minutes. */
export function layoutSelection(run, selected) {
  const {stageViews=[],layoutProvider,layoutCheckpoint}=run?.engineering || {};
  const odb=run?.artifacts?.odb;
  const finalReady=!!odb?.path && odb.local!==false;
  const adapter=layoutProvider==='adapter';
  const fallback=adapter || (!finalReady && !layoutCheckpoint);
  const stageView=selected || (fallback && stageViews.at(-1));
  const available=adapter ? stageView?.format==='chipgo-v1' :
    finalReady || !!layoutCheckpoint || !!stageView || (!odb && !!run?.engineering?.layoutAvailable);
  return {finalReady,stageView,available};
}
