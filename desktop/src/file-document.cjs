const fs = require('node:fs');
const {Worker, isMainThread, parentPort, workerData} = require('node:worker_threads');
const {makeFileMatcher,fileSeverity} = require('./file-text.cjs');

const MAX_BYTES = 512 * 1024 * 1024;
const MAX_LINE = 8192;
const STRIDE = 256;
const MAX_MARKS = 12000;
const CACHE_SIZE = 12;
const cache = new Map();
const pendingSearches = new Map();
const decode=(parts,length)=>(parts.length===1?parts[0]:Buffer.concat(parts,length)).toString('utf8').replace(/\r$|\x1b\[[0-?]*[ -/]*[@-~]|\0/g,'');

async function* readLines(file,start,end) {
  if(start>=end)return;
  const stream=fs.createReadStream(file,{start,end:end-1,highWaterMark:256*1024});
  let byte=start, offset=start, parts=[], length=0;
  for await (const buffer of stream) {
    let from=0;
    while(from<buffer.length) {
      const newline=buffer.indexOf(10,from);
      const stop=newline<0?buffer.length:newline;
      const count=Math.min(stop-from,MAX_LINE-length);
      if(count>0){parts.push(buffer.subarray(from,from+count));length+=count;}
      if(newline<0)break;
      yield {offset,end:byte+newline+1,text:decode(parts,length),long:byte+newline-offset>MAX_LINE};
      offset=byte+newline+1;parts=[];length=0;from=newline+1;
    }
    byte+=buffer.length;
  }
  if(offset<byte)yield {offset,end:byte,text:decode(parts,length),long:byte-offset>MAX_LINE,partial:true};
}

async function boundaryBytes(file,end) {
  const fd=await fs.promises.open(file,'r');
  try{
    const bytes=Buffer.alloc(Math.min(64,end));
    await fd.read(bytes,0,bytes.length,end-bytes.length);
    return bytes;
  }finally{await fd.close();}
}

async function indexFile(file, size, previous=null) {
  const cap=Math.min(size,MAX_BYTES);
  const offsets=previous?.offsets.slice()??[],diagnostics=previous?.diagnostics.slice()??[];
  const problems={error:0,warning:0,...previous?.problems};
  const symbols=[],paths=previous?.paths.slice()??[],folds=[],blocks=[];
  const groups=new Map((previous?.groups??[]).map(group=>[`${group.severity}:${group.id}`,{...group}]));
  const rtl=/\.(?:v|vh|sv|svh)$/i.test(file);
  const timing=/\.(?:rpt|txt|log)$/i.test(file);
  let total=previous?.total??0,pendingPath=previous?.pendingPath?{...previous.pendingPath}:null;
  let lastByte=previous?.cap??0,comment=false,partial=false,longLines=previous?.longLines??0;
  for await(const row of readLines(file,lastByte,cap)) {
    if(total%STRIDE===0)offsets.push(row.offset);
    const line=++total, {text}=row;
    lastByte=row.end;
    partial=!!row.partial;
    if(row.long)longLines++;
    if(rtl) {
      const code=text.replace(/\/\/.*|\/\*.*?\*\//g,'');
      if(comment){comment=!code.includes('*/');continue;}
      if(code.includes('/*'))comment=true;
      const module=code.match(/^\s*module\s+(?:(?:automatic|static)\s+)?([\w$]+)/)?.[1];
      const block=code.match(/^\s*(always(?:_(?:ff|comb|latch))?)\b/)?.[1];
      if((module||block)&&symbols.length<MAX_MARKS)symbols.push({name:module||block,line,kind:module?'module':'block'});
      const instance=code.match(/^\s*([\w$]+)\s+(?:#\s*\([^;]*\)\s*)?([\w$]+)\s*\(/);
      if(instance&&symbols.length<MAX_MARKS&&!/^(?:module|if|else|for|while|function|task|assert|cover|return)$/.test(instance[1]))
        symbols.push({name:instance[2],line,kind:'instance',type:instance[1]});
      if(blocks.length<250)for(const token of code.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\b(?:module|endmodule|begin|end)\b/g)){
        if(token[0]==='module'||token[0]==='begin'){blocks.push({line,kind:token[0]});continue;}
        if(token[0]==='endmodule'||token[0]==='end'){
          const start=blocks.pop();
          if(start&&start.line<line&&folds.length<MAX_MARKS)folds.push({line:start.line,end:line});
        }
      }
    } else {
      const severity=fileSeverity(text);
      if(severity!=='info'){
        problems[severity]++;
        if(diagnostics.length<MAX_MARKS)diagnostics.push({line,severity});
        const id=text.match(/\[([a-z][\w -]*?\s+\d+-\d+|[A-Z]{2,}-\d+)\]/i)?.[1];
        if(id){
          const key=`${severity}:${id}`,group=groups.get(key);
          if(group)group.count++;
          else if(groups.size<1000)groups.set(key,{id,line,severity,count:1});
        }
      }
      if(timing&&paths.length<2000){
        const start=text.match(/^\s*Startpoint:\s+(\S+)/i)?.[1];
        if(start)pendingPath={line,start};
        if(!pendingPath)continue;
        const endpoint=text.match(/^\s*Endpoint:\s+(\S+)/i)?.[1];
        if(endpoint)pendingPath.endpoint=endpoint;
        const result=text.match(/\bslack\s*\(\s*(MET|VIOLATED)\s*\)\s*([-+]?\d*\.?\d+(?:e[-+]?\d+)?)/i)
          ?? text.match(/([-+]?\d*\.?\d+(?:e[-+]?\d+)?)\s+slack\s*\(\s*(MET|VIOLATED)\s*\)/i)?.map((value,index,all)=>index===1?all[2]:index===2?all[1]:value);
        if(result&&pendingPath.endpoint){
          paths.push({...pendingPath,end:line,status:result[1].toUpperCase(),slack:Number(result[2])});
          pendingPath=null;
        }
      }
    }
  }
  folds.sort((a,b)=>a.line-b.line||b.end-a.end);
  return {cap,offsets,total,diagnostics,problems,symbols,folds,paths,groups:[...groups.values()],pendingPath,partial,longLines,
    boundary:!partial&&/\.(?:log|out|err)$/i.test(file)?await boundaryBytes(file,cap):null};
}

async function revisionOf(file) {
  const stat=await fs.promises.stat(file);
  const revision=`${stat.size}:${stat.mtimeMs}:${stat.ino}`;
  return {stat,revision};
}

async function indexFor(file) {
  const {stat,revision}=await revisionOf(file);
  const stored=cache.get(file);
  if(stored?.revision===revision)return stored.promise;
  const promise=(async()=>{
    let previous=null;
    // Follow-mode logs grow by appending; check the previous end before extending the index.
    if(stored?.ino===stat.ino&&stored.size<stat.size&&stored.size<MAX_BYTES&&/\.(?:log|out|err)$/i.test(file)){
      const old=await stored.promise.catch(()=>null);
      if(old?.boundary&&(await boundaryBytes(file,old.cap)).equals(old.boundary))previous=old;
    }
    const index=await indexFile(file,stat.size,previous);
    return {...index,revision,modifiedAt:stat.mtimeMs,truncated:stat.size>MAX_BYTES};
  })();
  cache.delete(file);
  cache.set(file,{revision,ino:stat.ino,size:stat.size,promise});
  if(cache.size>CACHE_SIZE)cache.delete(cache.keys().next().value);
  promise.catch(()=>{if(cache.get(file)?.promise===promise)cache.delete(file);});
  return promise;
}

async function scanMatches(file,index,options) {
  const matcher=makeFileMatcher(options);
  const anchor=typeof options.anchor==='string'?options.anchor.slice(0,500):'';
  const severity=['error','warning'].includes(options.severity)?options.severity:'all';
  const offset=Number.isSafeInteger(options.offset)?Math.max(0,options.offset):0;
  const limit=Math.min(400,Math.max(1,Number.isInteger(options.limit)?options.limit:180));
  let line=0,total=0,anchorLine=null,occurrences=0;
  const marks=[],rows=[];
  let target=null,positionBudget=48000;
  for await(const {text} of readLines(file,0,index.cap)){
    line++;
    if(anchor&&text.includes(anchor))anchorLine=line;
    if(severity!=='all'&&fileSeverity(text)!==severity)continue;
    if(matcher)matcher.lastIndex=0;
    const matches=matcher?[...text.matchAll(matcher)]:[];
    if(matcher&&!matches.length||!matcher&&severity==='all')continue;
    const count=matches.length||1,index=occurrences;
    occurrences+=count;
    if(marks.length<MAX_MARKS){
      const positions=options.regex?matches.slice(0,Math.min(256,positionBudget)).map(item=>[item.index,item[0].length]):undefined;
      positionBudget-=positions?.length??0;
      marks.push({line,count,index,...(positions?.length?{positions}:{})});
    }
    if(options.targetOccurrence>=index&&options.targetOccurrence<occurrences){
      const within=options.targetOccurrence-index;
      const current=matches[within];
      target={line,index:options.targetOccurrence,within,rowIndex:total,
        ...(current?{positions:[[current.index,current[0].length]]}:{})};
    }
    if(total>=offset&&rows.length<limit)rows.push({line,text,severity:fileSeverity(text)});
    total++;
  }
  return {marks,rows,total,occurrences,anchorLine,offset,target,marksLimited:total>marks.length};
}

function searchInWorker(file,index,options) {
  const key=JSON.stringify([file,options]);
  const existing=pendingSearches.get(key);
  if(existing)return existing.promise;
  if(pendingSearches.size>=6)pendingSearches.values().next().value.cancel();
  let active;
  const promise=new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{file,cap:index.cap,options}});
    const clear=()=>{
      clearTimeout(timer);
      if(pendingSearches.get(key)?.worker===worker)pendingSearches.delete(key);
      void worker.terminate();
    };
    const fail=error=>{clear();reject(error);};
    const timer=setTimeout(()=>fail(Error('Search exceeded its time limit')),15000);
    active={worker,cancel:()=>fail(Error('Search superseded'))};
    worker.once('message',message=>{clear();if(message.error)reject(Error(message.error));else resolve(message.result);});
    worker.once('error',fail);
  });
  if(active)pendingSearches.set(key,{...active,promise});
  return promise;
}

async function readFileDocument(file,options) {
  if(options.mode==='watch')return {revision:(await revisionOf(file)).revision};
  const index=await indexFor(file);
  if(options.mode==='search')return searchInWorker(file,index,{
    query:typeof options.query==='string'?options.query.slice(0,500):'',
    anchor:typeof options.anchor==='string'?options.anchor.slice(0,500):'',
    severity:options.severity,caseSensitive:options.caseSensitive===true,regex:options.regex===true,
    wholeWord:options.wholeWord===true,offset:options.offset,limit:options.limit,
    targetOccurrence:Number.isSafeInteger(options.targetOccurrence)?options.targetOccurrence:undefined,
  });
  if(options.mode==='document')return {
    total:index.total,revision:index.revision,truncated:index.truncated,longLines:index.longLines,
    diagnostics:index.diagnostics,problems:index.problems,modifiedAt:index.modifiedAt,
    paths:index.paths,groups:index.groups,symbols:index.symbols,folds:index.folds,
  };
  const offset=Number.isSafeInteger(options.offset)?Math.max(0,options.offset):0;
  const limit=Math.min(400,Math.max(1,Number.isInteger(options.limit)?options.limit:180));
  const block=Math.floor(offset/STRIDE),rows=[];
  if(offset<index.total){
    let line=block*STRIDE;
    for await(const {text} of readLines(file,index.offsets[block],index.cap)){
      if(++line<=offset)continue;
      rows.push({line,text,severity:fileSeverity(text)});
      if(rows.length>=limit)break;
    }
  }
  return {rows,offset,total:index.total,revision:index.revision,truncated:index.truncated};
}

if(!isMainThread&&workerData?.file) {
  scanMatches(workerData.file,{cap:workerData.cap},workerData.options).then(
    result=>parentPort.postMessage({result}),error=>parentPort.postMessage({error:error.message}));
}

module.exports={readFileDocument};
