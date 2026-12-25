// The key and the canvas sample the same ramp. A density is not a violation.
export const heatRamps = {
  density: ['#183654','#235e88','#3387a5','#55babc','#b2e5cb','#fff8ca'],
  congestion: ['#263e60','#416e91','#8aa9b6','#e4c58a','#f18e48','#db4947'],
};

const heatColors = Object.fromEntries(Object.entries(heatRamps).map(([name, stops]) => {
  const rgb = stops.map(hex => hex.slice(1).match(/../g).map(value => parseInt(value,16)));
  return [name, Array.from({length:256}, (_,i) => {
    const x = i / 255 * (stops.length - 1);
    const lo = Math.min(stops.length - 2, Math.floor(x));
    const channels = rgb[lo].map((a,c) => Math.round(a + (rgb[lo+1][c]-a) * (x-lo)));
    return 'rgba(' + channels.join(',') + ',0.84)';
  })];
}));

import {intersectsLayout,layoutScale,showsLayoutDetails,visibleLayoutBounds} from './layout-view.mjs';

export const COLORS = ['#62a8f2','#f5ad54','#48cbb0','#ef86c5','#c8baff','#a2d176','#f38d78','#67d7e8'];

function boxesToPath(path, boxes) {
  for (let i=0;i<boxes.length;i+=4) {
    path.rect(boxes[i],boxes[i+1],boxes[i+2]-boxes[i],boxes[i+3]-boxes[i+1]);
  }
}

const staticPaths=new WeakMap();
export function layoutGeometry(model) {
  let base=staticPaths.get(model.instances);
  if (!base) {
    const [left,bottom,right,top]=model.die;
    const groups=new Map();
    for (const [,x1,y1,x2,y2] of model.instances) {
      const key=Math.floor(32*(x1-left)/(right-left))+32*Math.floor(32*(y1-bottom)/(top-bottom));
      if (!groups.has(key)) groups.set(key,{bounds:[x1,y1,x2,y2],path:new Path2D()});
      const {bounds,path}=groups.get(key);
      bounds[0]=Math.min(bounds[0],x1);bounds[1]=Math.min(bounds[1],y1);
      bounds[2]=Math.max(bounds[2],x2);bounds[3]=Math.max(bounds[3],y2);
      path.rect(x1,y1,x2-x1,y2-y1);
    }
    const lodPaths=model.layers.map(()=>new Path2D());
    for (const [layer,boxes] of model.lod || []) boxesToPath(lodPaths[layer],boxes);
    const instanceOverview=model.instances.length>20000 ? new Path2D() : null;
    if (instanceOverview) for (const {bounds} of groups.values()) boxesToPath(instanceOverview,bounds);
    base={instances:[...groups.values()],instanceOverview,lodPaths};
    staticPaths.set(model.instances,base);
  }
  const layerPaths=model.layers.map(()=>new Path2D());
  for (const [,parts] of model.nets) for (const [layer,boxes] of parts) boxesToPath(layerPaths[layer],boxes);
  return {...base,layerPaths};
}

export function layoutHighlight({model, hidden, focus}) {
  if (!focus) return null;
  const groups=[];
  let count=0;
  function add(boxes) {
    count+=boxes.length/4;
    for (let start=0;start<boxes.length;start+=4096) {
      const bounds=[Infinity,Infinity,-Infinity,-Infinity],path=new Path2D();
      for (let i=start;i<Math.min(start+4096,boxes.length);i+=4) {
        bounds[0]=Math.min(bounds[0],boxes[i]);bounds[1]=Math.min(bounds[1],boxes[i+1]);
        bounds[2]=Math.max(bounds[2],boxes[i+2]);bounds[3]=Math.max(bounds[3],boxes[i+3]);
        path.rect(boxes[i],boxes[i+1],boxes[i+2]-boxes[i],boxes[i+3]-boxes[i+1]);
      }
      groups.push({path,bounds});
    }
  }
  for (const parts of focus.nets) for (const [layer,boxes] of parts) {
    if (!hidden.includes(model.layers[layer])) add(boxes);
  }
  if (!hidden.includes('instances')) focus.instances.forEach(add);
  return {groups,count};
}

export function drawLayout(canvas, {model, hidden, heatmap, focus, markers, overlayOnly}, geometry, highlighted, size, view) {
  const ctx = canvas.getContext('2d');
  if (!ctx || size.width <= 0 || size.height <= 0) return;
  const pixelRatio = Math.min(2,window.devicePixelRatio || 1);
  const width=Math.ceil(size.width*pixelRatio),height=Math.ceil(size.height*pixelRatio);
  if (canvas.width!==width) canvas.width=width;
  if (canvas.height!==height) canvas.height=height;
  ctx.setTransform(1,0,0,1,0,0);
  ctx.clearRect(0,0,width,height);
  ctx.globalAlpha=1;
  const [x1,y1,x2,y2] = model.die;
  const scale = layoutScale(model.die,size)*view.zoom;
  ctx.scale(pixelRatio,pixelRatio);
  ctx.translate(size.width/2+view.x,size.height/2+view.y);
  ctx.scale(scale,-scale);
  ctx.translate(-(x1+x2)/2,-(y1+y2)/2);
  if (!overlayOnly) {
    ctx.strokeStyle='#576674';
    ctx.lineWidth=1/scale;
    ctx.strokeRect(x1,y1,x2-x1,y2-y1);
    ctx.globalAlpha=focus || heatmap!=='none' ? 0.2 : 0.54;
    const detailed=showsLayoutDetails(view.zoom,scale*model.units);
    if (!hidden.includes('instances')) {
      ctx.fillStyle='#64748b';
      if (geometry.instanceOverview && scale*model.units<4) {
        ctx.globalAlpha*=0.3;
        ctx.fill(geometry.instanceOverview);
      } else {
        const bounds=visibleLayoutBounds(model.die,size,view);
        for (const group of geometry.instances) if (intersectsLayout(group.bounds,bounds)) ctx.fill(group.path);
      }
    }
    if (!detailed || (!model.nets.length && !model.exactViewport)) geometry.lodPaths.forEach((path,index)=>{
      if (hidden.includes(model.layers[index])) return;
      ctx.globalAlpha=focus || heatmap!=='none' ? 0.03 : 0.10;
      ctx.fillStyle=COLORS[index%COLORS.length];
      ctx.fill(path);
    });
    if (detailed || !model.lod) {
      ctx.globalAlpha=focus || heatmap!=='none' ? 0.22 : 0.78;
      geometry.layerPaths.forEach((path,index)=>{
        if (hidden.includes(model.layers[index])) return;
        ctx.fillStyle=COLORS[index%COLORS.length];
        ctx.fill(path);
      });
    }
  }
  ctx.globalAlpha=1;
  const heatMax = heatmap==='congestion' && model.overflowMax || 1;
  for (const [left,bottom,right,top,value] of model[heatmap] || []) {
    const ratio=Math.min(1,Math.max(0,value/heatMax));
    ctx.fillStyle = heatColors[heatmap][Math.round(255 * ratio)];
    ctx.fillRect(left,bottom,right-left,top-bottom);
  }
  if (!hidden.includes('markers')) {
    const radius=3/scale;
    ctx.fillStyle='#ff7b86';
    for (const marker of markers) if (Number.isFinite(marker.x) && Number.isFinite(marker.y)) {
      ctx.beginPath();
      ctx.arc(marker.x*model.units,marker.y*model.units,radius,0,Math.PI*2);
      ctx.fill();
    }
  }
  if (highlighted) {
    ctx.strokeStyle='#fff28b'; ctx.fillStyle='#fff28b';
    const bounds=visibleLayoutBounds(model.die,size,view);
    // A screen-space outline on every PDN via obscures the whole die at fit zoom.
    ctx.lineWidth=highlighted.count>4096 ? Math.min(1.5/scale,0.15*model.units) : 1.5/scale;
    for (const group of highlighted.groups) if (intersectsLayout(bounds,group.bounds)) {
      ctx.fill(group.path);
      ctx.stroke(group.path);
    }
  }
  if (focus?.marker) {
    const [left,bottom,right,top]=focus.marker, cx=(left+right)/2, cy=(bottom+top)/2;
    const radius=8/scale;
    ctx.strokeStyle='#ff7b86'; ctx.lineWidth=2/scale;
    ctx.strokeRect(cx-Math.max(radius,(right-left)/2),cy-Math.max(radius,(top-bottom)/2),
      Math.max(radius*2,right-left),Math.max(radius*2,top-bottom));
    ctx.beginPath();
    ctx.moveTo(cx-radius/2,cy); ctx.lineTo(cx+radius/2,cy);
    ctx.moveTo(cx,cy-radius/2); ctx.lineTo(cx,cy+radius/2); ctx.stroke();
  }
}
