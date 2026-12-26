import {normalizeLayoutName} from './layout-view.mjs';

export async function readLayoutJson(readSlice, gzip=false, expectedHash=null) {
  let offset = 0;
  const stream = new ReadableStream({async pull(controller) {
    const slice = await readSlice(offset);
    if (expectedHash && offset + slice.data.byteLength > 40*1024*1024) throw Error('Layout view too large');
    controller.enqueue(slice.data);
    if (slice.nextOffset == null) controller.close();
    else offset = slice.nextOffset;
  }});
  if (expectedHash) {
    const bytes=await new Response(stream).arrayBuffer();
    const digest=await crypto.subtle.digest('SHA-256',bytes);
    if (Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')!==expectedHash) throw Error('Layout view hash mismatch');
    const source=new Blob([bytes]).stream();
    return new Response(gzip ? source.pipeThrough(new DecompressionStream('gzip')) : source).json();
  }
  return new Response(gzip ? stream.pipeThrough(new DecompressionStream('gzip')) : stream).json();
}

export async function loadLayoutRows(count, read) {
  const rows = [];
  for (let start=0; start<count; start+=4) {
    const pages = await Promise.all(Array.from({length:Math.min(4,count-start)}, (_,i)=>read(start+i)));
    for (const page of pages) for (const row of page) rows.push(row);
  }
  return rows;
}

/** Read bounded spatial pages lazily. In-flight reads are shared by lookup and navigation. */
export function layoutPages(read) {
  const cache=new Map(), pending=new Map();
  async function get(index) {
    if (cache.has(index)) {
      const rows=cache.get(index);
      cache.delete(index);
      cache.set(index,rows);
      return rows;
    }
    if (!pending.has(index)) {
      const job=Promise.resolve().then(()=>read(index)).then(rows=>{
        if (!Array.isArray(rows)) throw Error('Invalid OpenDB geometry page');
        cache.set(index,rows);
        if (cache.size>48) cache.delete(cache.keys().next().value);
        return rows;
      }).finally(()=>pending.delete(index));
      pending.set(index,job);
    }
    return pending.get(index);
  }
  return async function visit(indexes,consume,active=()=>true) {
    for (let i=0;i<indexes.length && active();i+=4) {
      const rows=await Promise.all(indexes.slice(i,i+4).map(get));
      if (!active()) return;
      for (const page of rows) consume(page);
    }
  };
}

export function visiblePages(model,bounds) {
  const indexes=[];
  let shapes=0;
  for (const [index,{bounds:box,shapes:count}] of model.chunks.entries()) {
    const w=Math.min(box[2],bounds[2])-Math.max(box[0],bounds[0]);
    const h=Math.min(box[3],bounds[3])-Math.max(box[1],bounds[1]);
    if (w<0 || h<0) continue;
    indexes.push(index);
    shapes+=(count || 0)*Math.min(1,(w+1)*(h+1)/((box[2]-box[0]+1)*(box[3]-box[1]+1)));
  }
  // Dense areas use the layer overview until individual wires can be resolved.
  return shapes>80000 && bounds[2]-bounds[0]>(model.die[2]-model.die[0])/32 ? null : indexes;
}

export function visibleRows(page,[left,bottom,right,top]) {
  const result=[];
  for (const [name,parts] of page) {
    const visible=[];
    for (const [layer,boxes] of parts) {
      const clipped=[];
      for (let i=0;i<boxes.length;i+=4) {
        if (boxes[i]<=right && boxes[i+2]>=left && boxes[i+1]<=top && boxes[i+3]>=bottom)
          clipped.push(boxes[i],boxes[i+1],boxes[i+2],boxes[i+3]);
      }
      if (clipped.length) visible.push([layer,clipped]);
    }
    if (visible.length) result.push([name,visible]);
  }
  return result;
}

export async function netGeometry(model,names,active) {
  const wanted=new Set(names);
  const netIndex=new Map();
  for (const key of wanted) if (model.netIndex.has(key)) {
    const [name,parts]=model.netIndex.get(key);
    netIndex.set(key,[name,[...parts]]);
  }
  const indexes=new Set();
  for (const name of wanted) {
    const ids=model.chunkIndex.get(name);
    for (const id of Array.isArray(ids) ? ids : [ids]) if (Number.isInteger(id)) indexes.add(id);
  }
  await model.pages([...indexes],page=>{
    for (const [name,parts] of page) {
      const key=normalizeLayoutName(name);
      if (!wanted.has(key)) continue;
      if (!netIndex.has(key)) netIndex.set(key,[name,[]]);
      for (const part of parts) netIndex.get(key)[1].push(part);
    }
  },active);
  return netIndex;
}
