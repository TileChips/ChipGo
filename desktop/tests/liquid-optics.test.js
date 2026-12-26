const {test}=require('node:test');const assert=require('node:assert/strict');
test('lens displaces only the edge band, preserves neutral center and bounds the texture',async()=>{
  const {displacementPixels}=await import('../../plugins/dsh/workbench/src/liquid-optics.mjs');
  const map=displacementPixels(300,100,24,10),pixel=(x,y)=>[...map.pixels.slice((y*map.width+x)*4,(y*map.width+x)*4+4)];
  assert.deepEqual(pixel(150,50),[128,128,128,255]);
  assert(pixel(5,50)[0]>200);assert(pixel(294,50)[0]<60);
  assert(pixel(150,5)[1]>200);assert(pixel(150,94)[1]<60);
  const large=displacementPixels(1920,1000,24);assert(large.width<=384&&large.height<=384);
});
test('material preview contract admits only bounded presentation inputs',()=>{
  const {validate}=require('../../plugins/dsh/agent/src/desktop-contract.cjs');
  validate('material-preview',{surface:'header',state:'hover',x:.3,y:.4});
  validate('material-preview',{surface:'calibration',refraction:false});
  for(const args of [{surface:'body'},{surface:'header',selector:'button'},{surface:'header',x:2},{surface:'header',script:'x'}])assert.throws(()=>validate('material-preview',args));
});
test('GPU-free PNG encoding preserves every normal-map pixel',async()=>{
  const {displacementPixels,encodeDisplacementPNG}=await import('../../plugins/dsh/workbench/src/liquid-optics.mjs');
  const map=displacementPixels(120,60,12,6),png=Buffer.from(await (await encodeDisplacementPNG(map)).arrayBuffer());
  assert.deepEqual([...png.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  assert.equal(png.readUInt32BE(16),map.width);assert.equal(png.readUInt32BE(20),map.height);
  const chunks=[];for(let at=8;at<png.length;){const length=png.readUInt32BE(at);if(png.toString('ascii',at+4,at+8)==='IDAT')chunks.push(png.subarray(at+8,at+8+length));at+=12+length;}
  const raw=require('node:zlib').inflateSync(Buffer.concat(chunks)),stride=map.width*4;
  for(let y=0;y<map.height;y++){assert.equal(raw[y*(stride+1)],0);assert.deepEqual(raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)),Buffer.from(map.pixels.subarray(y*stride,(y+1)*stride)));}
});
