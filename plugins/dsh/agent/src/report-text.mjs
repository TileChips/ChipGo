import fs from 'node:fs';

export const TEXT_EVIDENCE = /\.(json|jsonl|log|console|rep|sp|rpt|sdc|txt|md|v|sv|vh|tcl|def|lef|il|rtlil|lyrdb|mk|c|cpp|py)$/i;

// JSON starts with its verdict/summary; logs default to their recent tail.
// Explicit byte offsets permit reading every report without a host shell.
export function reportText(file,{offset,limit=18000}={}){
  if(!Number.isInteger(limit)||limit<1||limit>60000||offset!==undefined&&(!Number.isSafeInteger(offset)||offset<0))throw Error('Report range: offset >= 0 bytes, limit 1–60000');
  const stat=fs.statSync(file);if(!stat.isFile())throw Error('Select a report file');
  const start=Math.min(stat.size,offset??(/\.json$/i.test(file)?0:Math.max(0,stat.size-limit)));
  const available=Math.min(limit+3,stat.size-start),fd=fs.openSync(file,'r');
  try{
    const buffer=Buffer.alloc(available);fs.readSync(fd,buffer,0,available,start);
    let end=Math.min(limit,available);
    // Include the rest of a UTF-8 character so nextOffset never splits it.
    while(end<available&&(buffer[end]&0xc0)===0x80)end++;
    return {text:buffer.subarray(0,end).toString('utf8'),bytes:stat.size,offset:start,offsetUnit:'bytes',nextOffset:start+end<stat.size?start+end:null,truncated:start>0||start+end<stat.size};
  }
  finally{fs.closeSync(fd);}
}
