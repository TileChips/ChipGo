// Signed-distance edge lens, inspired by shuding/liquid-glass and
// rdev/liquid-glass-react. See THIRD_PARTY_LIQUID_GLASS.md for attribution.
// This is a normal/displacement texture, never a screenshot of application data.
const neutralPixel=new Uint32Array(Uint8Array.of(128,128,128,255).buffer)[0];
export function* displacementSlices(width,height,radius,band=10) {
  const ratio=Math.min(1,384/Math.max(width,height));
  const w=Math.max(2,Math.round(width*ratio)),h=Math.max(2,Math.round(height*ratio));
  const pixels=new Uint8ClampedArray(w*h*4);
  const r=Math.max(1,Math.min(radius,width/2,height/2)),p=2**1.25;
  // Interiors outside the rounded corners and the refracting band are flat.
  // Fill those pixels in one operation and only evaluate the perimeter.
  new Uint32Array(pixels.buffer).fill(neutralPixel);
  const inset=Math.max(r,band),side=Math.ceil(inset*w/width);
  for(let y=0;y<h;y++){
    const py=(y+.5)*height/h-height/2,qy=Math.abs(py)-(height/2-r);
    const skip=height/2-Math.abs(py)>inset?Math.max(0,w-2*side):0;
    for(let column=0;column<w-skip;column++){
      const x=column<side?column:column+skip;
      const px=(x+.5)*width/w-width/2,qx=Math.abs(px)-(width/2-r);
      let nx=0,ny=0,d;
      if(qx>0&&qy>0){
        const length=(qx**p+qy**p)**(1/p);
        d=r-length;
        const gx=qx**(p-1),gy=qy**(p-1),normal=Math.hypot(gx,gy);
        nx=gx/normal*Math.sign(px);ny=gy/normal*Math.sign(py);
      }else if(qx>qy){d=r-qx;nx=Math.sign(px);}else{d=r-qy;ny=Math.sign(py);}
      if(d<=0||d>=band)continue;
      const lens=Math.sin(Math.PI*d/band);
      const i=(y*w+x)*4;
      pixels[i]=128-Math.round(nx*lens*127);
      pixels[i+1]=128-Math.round(ny*lens*127);
    }
    if(y%2===1)yield;
  }
  return {width:w,height:h,pixels};
}
export function displacementPixels(...args){const slices=displacementSlices(...args);let next;do{next=slices.next();}while(!next.done);return next.value;}

// A small standards-based PNG encoder for normal textures. CompressionStream
// performs DEFLATE asynchronously; no canvas or GPU readback is involved.
const crcTable=Uint32Array.from({length:256},(_,n)=>{
  for(let k=0;k<8;k++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;
});
const pngChunk=(type,data)=>{
  const chunk=new Uint8Array(data.length+12),view=new DataView(chunk.buffer);
  view.setUint32(0,data.length);chunk.set(new TextEncoder().encode(type),4);chunk.set(data,8);
  let crc=0xffffffff;for(let i=4;i<chunk.length-4;i++)crc=crcTable[(crc^chunk[i])&255]^(crc>>>8);
  view.setUint32(chunk.length-4,(crc^0xffffffff)>>>0);return chunk;
};
export async function encodeDisplacementPNG({width,height,pixels}) {
  const stride=width*4,raw=new Uint8Array((stride+1)*height);
  for(let y=0;y<height;y++)raw.set(pixels.subarray(y*stride,(y+1)*stride),y*(stride+1)+1);
  const compressed=new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const header=new Uint8Array(13),view=new DataView(header.buffer);
  view.setUint32(0,width);view.setUint32(4,height);header[8]=8;header[9]=6;
  return new Blob([new Uint8Array([137,80,78,71,13,10,26,10]),pngChunk('IHDR',header),pngChunk('IDAT',compressed),pngChunk('IEND',new Uint8Array())],{type:'image/png'});
}
