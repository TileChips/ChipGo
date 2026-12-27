import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {diffLines} from 'diff';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {atomicJsonWrite,readJson} from './state.mjs';

const MAX_SNAPSHOT=512*1024;
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const normalize=value=>value.replaceAll('\\','/');
const unavailable=(code='no-change')=>({status:'unavailable',code});

function lastChange(session,project,relative){
  const ledger=path.join(session.traceDir,'changes.jsonl');
  if(!fs.existsSync(ledger))return null;
  const bytes=fs.statSync(ledger).size;
  const fd=fs.openSync(ledger,'r');
  try{
    const start=Math.max(0,bytes-8*1024*1024);
    const buffer=Buffer.alloc(bytes-start);
    const count=fs.readSync(fd,buffer,0,buffer.length,start);
    const lines=buffer.subarray(0,count).toString('utf8').split('\n');
    if(start)lines.shift();
    for(let i=lines.length-1;i>=0;i--){
      let item;
      try{item=JSON.parse(lines[i]);}catch{continue;}
      if(item.source==='file-review'||typeof item.path!=='string'||typeof item.projectFolder!=='string')continue;
      if(normalize(item.path)===relative&&path.resolve(item.projectFolder)===project.root)return item;
    }
    return null;
  } finally {fs.closeSync(fd);}
}

function snapshot(root,file,expected){
  if(typeof file!=='string'||!expected||!fs.existsSync(file))return null;
  const target=fs.realpathSync(file),relative=path.relative(root,target);
  if(!relative||path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))return null;
  if(!fs.statSync(target).isFile()||fs.statSync(target).size>MAX_SNAPSHOT)return null;
  const value=fs.readFileSync(target);
  if(value.includes(0)||sha(value)!==expected)return null;
  try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(value);}catch{return null;}
}

function reviewData(before,after){
  const changes=diffLines(before,after,{timeout:500,maxEditLength:30000});
  if(!changes)return null;
  const hunks=[],pieces=[];
  let oldLine=1,newLine=1,hunk=null;
  for(const item of changes){
    if(!item.added&&!item.removed){
      hunk=null;pieces.push(item.value);oldLine+=item.count;newLine+=item.count;continue;
    }
    if(!hunk){
      hunk={id:hunks.length+1,oldLine,newLine,added:'',removed:'',beforeCount:0,afterCount:0};
      hunks.push(hunk);pieces.push(hunk);
    }
    if(item.added){hunk.added+=item.value;hunk.afterCount+=item.count;newLine+=item.count;}
    else {hunk.removed+=item.value;hunk.beforeCount+=item.count;oldLine+=item.count;}
  }
  return {hunks,pieces};
}

export function reviewProjectFile(session,{file,absolutePath,operation='inspect',changeId,hunkId,includeText=false}){
  if(typeof file!=='string'||file.length>1024||!file||path.isAbsolute(file)||
      /^[a-z]:/i.test(file)||file.split(/[\\/]/).includes('..')||
      !/\.(?:svh?|vh?|sdc|tcl|txt|md|json|ys|py|sh)$/i.test(file))throw Error('Invalid project review path');
  if(!['inspect','accept','reject'].includes(operation))throw Error('Invalid review operation');
  return session.withLock(()=>{
    const task=session.task();
    if(!task?.workFolder)return unavailable();
    const project=session.projectOrThrow(),relative=normalize(file);
    const target=confined(project.root,relative);
    const source=typeof task.sourceFolder==='string'?path.resolve(task.sourceFolder,relative):null;
    // A macOS workspace may have been opened through /var before its root was canonicalized.
    const requested=typeof absolutePath==='string' && path.isAbsolute(absolutePath) ? path.resolve(absolutePath) : null;
    const workAlias=requested===path.resolve(task.workFolder,relative) &&
      fs.realpathSync(task.workFolder)===project.root;
    if(!requested||(!workAlias&&requested!==target&&requested!==source)||
        !fs.existsSync(target)||!fs.statSync(target).isFile()||fs.statSync(target).size>MAX_SNAPSHOT)return unavailable();
    const change=lastChange(session,project,relative);
    if(!change||change.created||change.deleted||!/^[a-f0-9-]{36}$/i.test(change.id??''))return unavailable();
    const root=fs.realpathSync(path.join(session.traceDir,'changes'));
    const before=snapshot(root,change.backup,change.before_sha256),after=snapshot(root,change.after,change.after_sha256);
    if(before===null||after===null)return unavailable('missing-snapshot');
    const review=reviewData(before,after);
    if(!review||!review.hunks.length||review.hunks.length>200)return unavailable('comparison-limit');
    const decisionPath=path.join(root,`${change.id}.review.json`);
    const decisions=readJson(decisionPath)?.decisions??{};
    const materialize=choices=>review.pieces.map(piece=>typeof piece==='string'?piece:choices[piece.id]==='reject'?piece.removed:piece.added).join('');
    const current=fs.readFileSync(target),hash=sha(current),expected=sha(materialize(decisions));
    if(operation!=='inspect'){
      if(changeId!==change.id||!Number.isSafeInteger(hunkId)||!review.hunks.some(hunk=>hunk.id===hunkId))throw Error('Review changed. Reopen the file review.');
      if(decisions[hunkId]&&decisions[hunkId]!==operation)throw Error('This hunk already has a decision');
      const next={...decisions,[hunkId]:operation},value=materialize(next);
      if(hash!==expected&&hash!==sha(value))throw Error('File changed. Reopen the file review.');
      if(operation==='reject'&&hash!==sha(value))project.write({path:relative,text:value,expected_sha256:hash,reviewOf:change.id});
      atomicJsonWrite(decisionPath,{changeId:change.id,decisions:next});
      return {status:'ok',changeId:change.id,hunkId,decision:operation};
    }
    if(hash!==expected)return unavailable('file-changed');
    let shift=0;
    const hunks=review.hunks.map(hunk=>{
      const decision=decisions[hunk.id]??null;
      const currentLine=hunk.newLine+shift;
      if(decision==='reject')shift+=hunk.beforeCount-hunk.afterCount;
      return {...hunk,currentLine,decision};
    });
    return {status:'ok',changeId:change.id,at:change.at,absolutePath:target,
      text:operation==='inspect'&&includeText?current.toString('utf8'):undefined,hunks};
  });
}
