const fs=require('node:fs');
function page(file,{cursor=null,before=null,maxBytes=524288,limit=500}={}){
  if(!fs.existsSync(file))return {events:[],cursor:0,begin:0,moreBefore:false,moreAfter:false};
  for(const v of [cursor,before])if(v!==null&&(!Number.isSafeInteger(v)||v<0))throw Error('Invalid trajectory cursor');
  const size=fs.statSync(file).size,reset=cursor!==null&&cursor>size,end=before===null?size:Math.min(before,size),fd=fs.openSync(file,'r'),cap=16*1024*1024;
  const read=(pos,n)=>{const b=Buffer.alloc(n);return b.subarray(0,fs.readSync(fd,b,0,n,pos));};
  try{
    let start=cursor===null||reset?Math.max(0,end-maxBytes):Math.min(cursor,end);
    if((cursor===null||reset)&&start>0){let pos=start,found=false;while(pos>0){const at=Math.max(0,pos-65536),b=read(at,pos-at),nl=b.lastIndexOf(10);if(nl>=0){start=at+nl+1;found=true;break;}pos=at;if(start-pos>cap)throw Error('A trajectory event exceeds 16 MiB');}if(!found)start=0;}
    const tail=cursor===null||reset;let bytes=read(start,Math.min(end-start,tail?maxBytes+cap:maxBytes)),offset=0;let begin=start;const events=[],positions=[];
    while(offset<bytes.length&&(tail||events.length<limit)){let nl=bytes.indexOf(10,offset);if(nl<0){if(bytes.length===end-start)break;bytes=read(start,Math.min(end-start,offset+cap));nl=bytes.indexOf(10,offset);if(nl<0){if(bytes.length<end-start)throw Error('A trajectory event exceeds 16 MiB');break;}}const line=bytes.subarray(offset,nl).toString('utf8');if(line.trim()){try{events.push(JSON.parse(line));positions.push(start+offset);}catch{/* A partially written or corrupted line must not make the whole trajectory unreadable: skip it and keep the byte cursor advancing. */}}offset=nl+1;if(!tail&&offset>=maxBytes)break;}
    if(tail&&events.length>limit){const skip=events.length-limit;begin=positions[skip];events.splice(0,skip);}
    const moreAfter=start+offset<end&&(bytes.indexOf(10,offset)>=0||start+bytes.length<end);
    return {events,cursor:start+offset,begin,moreBefore:begin>0,moreAfter,reset};
  }finally{fs.closeSync(fd);}
}
module.exports={page};
