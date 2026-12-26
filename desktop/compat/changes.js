const {exclusion} = require('../../engine/runner/input-policy.cjs');
// Read-only comparisons of actual saved images. Never substitute today's text
// for a historical after-image unless its recorded hash matches.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),C=require('./core');
function textAt(file,expected){
  if(fs.statSync(file).size>256000)throw Error('Diff too large to preview. The complete file is on disk.');
  const bytes=fs.readFileSync(file);if(crypto.createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('File hash differs from the change record');
  if(bytes.includes(0))throw Error('Cannot display a text diff for a binary file');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}
function comparison(record,records,sessionRoot){
  const result={id:record.id,path:record.path,at:record.at,created:record.created,beforeText:null,afterText:null,available:false,provenance:null};
  const saved=file=>C.within(sessionRoot,path.relative(sessionRoot,file));
  try{result.beforeText=record.created?'':textAt(saved(record.backup),record.before_sha256);}catch(e){result.error='Previous contents unavailable: '+e.message;return result;}
  try{
    if(record.deleted){result.afterText='';result.provenance='deleted';}
    else if(record.after&&fs.existsSync(record.after)){result.afterText=textAt(saved(record.after),record.after_sha256);result.provenance='snapshot';}
    else{
      const index=records.findIndex(c=>c.id===record.id),next=records.slice(index+1).find(c=>c.path===record.path&&c.projectFolder===record.projectFolder&&c.before_sha256===record.after_sha256&&c.backup);
      if(next){result.afterText=textAt(saved(next.backup),record.after_sha256);result.provenance='next-before';}
      else{
        if(typeof record.path!=='string'||record.path.split(/[\\/]/).some(p=>exclusion(p)))throw Error('Credential paths are restricted');
        result.afterText=textAt(C.within(record.projectFolder,record.path),record.after_sha256);result.provenance='current-file';
      }
    }
    result.available=true;
  }catch(e){result.error='Cannot reconstruct the saved change: '+e.message;}
  return result;
}
module.exports={comparison};
