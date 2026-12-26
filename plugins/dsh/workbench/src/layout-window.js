import {fitLayout, focusLayout, layoutScale, maxLayoutZoom, panLayout, showsLayoutDetails, visibleLayoutBounds, zoomLayout} from './layout-view.mjs';
import {readLayoutJson,loadLayoutRows,layoutPages,visiblePages,visibleRows} from './layout-chunks.mjs';
import {drawLayout, layoutGeometry, layoutHighlight} from './layout-drawing.mjs';

const viewport = document.querySelector('#viewport');
const image = document.querySelector('#preview');
const canvas = document.querySelector('#geometry');
const scale = document.querySelector('#scale');
const error = document.querySelector('#error');
const title = document.querySelector('#title');
const fit = document.querySelector('#fit');
const plus = document.querySelector('#zoom-in');
const minus = document.querySelector('#zoom-out');
const ruler = document.querySelector('#ruler');
const detailStatus = document.querySelector('#detail-status');

let view = fitLayout();
let inspection, geometry, highlight, drag, imageUrl, frame, loadedChunks, detailTimer, detailFailed;

function size() {
  return {width:viewport.clientWidth, height:viewport.clientHeight};
}

let detailRequest=0, lastBounds=null;
async function loadDetails(current,bounds,request) {
  const active=()=>inspection===current && detailRequest===request;
  const nets=[];
  try {
    const indexes=visiblePages(current.model,bounds);
    await loadedChunks(indexes || [],page=>{
      for (const row of visibleRows(page,bounds)) nets.push(row);
    },active);
    if (!active()) return;
    current.model.nets=nets;
    current.model.exactViewport=!!indexes;
    geometry=layoutGeometry(current.model);
    detailFailed=false;
  } catch {
    if (!active()) return;
    detailFailed=true;
  }
  repaint();
}

function repaint() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    const dimensions = size();
    const limit=maxLayoutZoom(inspection?.model,dimensions);
    view=zoomLayout(view,view.zoom,undefined,limit);
    scale.textContent = `${Math.round(view.zoom * 100)}%`;
    plus.disabled=view.zoom>=limit;
    if (inspection) {
      drawLayout(canvas, inspection, geometry, highlight, dimensions, view);
      const {model}=inspection;
      const pixelsPerMicron=layoutScale(model.die,dimensions)*model.units*view.zoom;
      ruler.textContent=pixelsPerMicron>=100
        ? `${Number((1000/pixelsPerMicron).toPrecision(3))} nm/px`
        : `${Number((1/pixelsPerMicron).toPrecision(3))} μm/px`;
      ruler.hidden=!(pixelsPerMicron>0);
      const zh=document.documentElement.lang==='zh-CN';
      detailStatus.hidden=!detailFailed&&!model.truncated;
      detailStatus.textContent=detailFailed
        ? zh?'部分走线读取失败。':'Some routes could not be loaded.'
        : zh?'此版图的部分走线未导出。':'Some routes were not exported for this layout.';
      const bounds=visibleLayoutBounds(model.die,dimensions,view);
      const key=bounds.join(',');
      if (key!==lastBounds) {
        lastBounds=key;
        const request=++detailRequest;
        clearTimeout(detailTimer);
        if(model.chunks?.length && showsLayoutDetails(view.zoom,pixelsPerMicron)) {
          const current=inspection;
          detailTimer=setTimeout(()=>void loadDetails(current,bounds,request),100);
        }
      }
    } else if (image.naturalHeight) {
      image.style.width = `${Math.min(dimensions.width, dimensions.height * image.naturalWidth / image.naturalHeight)}px`;
      image.style.transform = `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    }
  });
}

function command(action) {
  const limit=maxLayoutZoom(inspection?.model,size());
  if (action === 'fit') view = fitLayout();
  else view = zoomLayout(view, action==='zoom-max' ? limit : view.zoom*(action==='zoom-in'?1.25:0.8),undefined,limit);
  repaint();
}

window.layoutViewer.onPreview(({locale, context, dark, inspection: model, bytes, sourceRevision, hasGeometryFile}) => {
  const zh = locale === 'zh';
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.documentElement.toggleAttribute('data-dark', dark);
  title.textContent = zh ? '版图' : 'Layout';
  const label = document.getElementById('context');
  label.textContent = label.title = context || '';
  fit.textContent = zh ? '适合窗口' : 'Fit to window';
  plus.ariaLabel = zh ? '放大版图' : 'Zoom in';
  minus.ariaLabel = zh ? '缩小版图' : 'Zoom out';
  viewport.ariaLabel = zh ? '版图视图' : 'Layout view';
  image.alt = zh ? 'GDS 版图预览' : 'GDS layout preview';
  error.textContent = zh ? '无法读取版图预览' : 'The layout preview could not be read';
  error.hidden = true;

  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = null;
  image.removeAttribute('src');
  image.hidden = true;
  canvas.hidden = true;
  inspection = model ? {...model,sourceRevision} : null;
  clearTimeout(detailTimer);
  lastBounds=null;
  detailRequest++;
  async function readGeometry(index) {
    return readLayoutJson(offset=>window.layoutViewer.readChunk(sourceRevision,index,offset),!Number.isSafeInteger(model.model.instancePages));
  }
  loadedChunks=layoutPages(readGeometry);
  detailFailed=false;
  ruler.hidden=detailStatus.hidden=true;
  view = fitLayout();
  if (inspection) {
    geometry = layoutGeometry(inspection.model);
    highlight = layoutHighlight(inspection);
    if (inspection.focus) view = focusLayout(inspection.model.die, inspection.focus.bounds, size(),maxLayoutZoom(inspection.model,size()));
    canvas.hidden = false;
    if (hasGeometryFile) {
      const current=inspection;
      void readGeometry(-1).then(async summary=>{
        if (Number.isSafeInteger(summary.instancePages)) summary.instances=await loadLayoutRows(summary.instancePages,i=>readGeometry(-2-i));
        if (inspection!==current) return;
        if (!Array.isArray(summary.instances)) throw Error('Invalid layout instance data');
        current.model.instances=summary.instances;
        geometry=layoutGeometry(current.model);
        repaint();
      }).catch(()=>{
        if (inspection===current) {
          error.hidden=false;
        }
      });
    }
  } else {
    geometry = highlight = null;
    imageUrl = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
    image.src = imageUrl;
  }
  repaint();
});

image.addEventListener('load', () => { image.hidden = false; repaint(); });
image.addEventListener('error', () => { error.hidden = false; });
window.layoutViewer.onCommand(command);
new ResizeObserver(repaint).observe(viewport);
minus.addEventListener('click', () => command('zoom-out'));
plus.addEventListener('click', () => command('zoom-in'));
fit.addEventListener('click', () => command('fit'));
viewport.addEventListener('dblclick', () => command('fit'));
viewport.addEventListener('wheel', event => {
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
  view = zoomLayout(view, view.zoom * Math.exp(-0.002 * delta),
    {x:event.clientX - rect.left - rect.width / 2, y:event.clientY - rect.top - rect.height / 2},maxLayoutZoom(inspection?.model,size()));
  repaint();
}, {passive:false});
viewport.addEventListener('pointerdown', event => {
  if (event.button !== 0 && event.button !== 1) return;
  event.preventDefault();
  viewport.focus();
  viewport.setPointerCapture(event.pointerId);
  drag = {id:event.pointerId, x:event.clientX, y:event.clientY};
  viewport.classList.add('is-dragging');
});
viewport.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  view = panLayout(view, event.clientX - drag.x, event.clientY - drag.y);
  drag.x = event.clientX;
  drag.y = event.clientY;
  repaint();
});
viewport.addEventListener('lostpointercapture', () => {
  drag = null;
  viewport.classList.remove('is-dragging');
});
viewport.addEventListener('keydown', event => {
  const delta = {ArrowLeft:[40,0], ArrowRight:[-40,0], ArrowUp:[0,40], ArrowDown:[0,-40]}[event.key];
  const action = {'+':'zoom-in', '=':'zoom-in', '-':'zoom-out', '0':'fit'}[event.key];
  if (!delta && !action) return;
  event.preventDefault();
  if (action) command(action);
  else {
    view = panLayout(view, ...delta);
    repaint();
  }
});
