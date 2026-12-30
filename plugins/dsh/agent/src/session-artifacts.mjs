import fs from 'node:fs';
import path from 'node:path';
import {confined,digest} from '../../../../engine/runner/api/projects.mjs';
import {flowStages} from '../../../../engine/runner/api/execution.mjs';
import {readJson} from './state.mjs';
import {currentRun,engineRunDir,readRun} from './runs.mjs';
import {reportText,TEXT_REPORT} from './report-text.mjs';
import {artifactReference} from '../../../../engine/runner/api/results.mjs';
export {artifactReference};

export function artifactRoots(session) {
  const roots=[{root:session.dir,scope:'session'}];
  try{roots.push({root:session.projectOrThrow().root,scope:'project'});}catch{}
  const tags=new Map((readJson(session.sessionFile,{})?.boundTags||[]).map(tag=>[tag,null]));
  const dir = session.runsDir;
  if (dir && fs.existsSync(dir)) {
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      if(!e.isDirectory())continue;
      const run=readJson(path.join(dir,e.name,'run.json'),{});
      if(run.tag)tags.set(run.tag,run.runId ?? e.name);
    }
  }
  for(const [tag,runId] of tags)roots.push({root:engineRunDir(session.workspace,tag),scope:'run',tag,runId});
  return roots.filter(r=>r.root&&fs.existsSync(r.root));
}

const invalidEvidenceId = () => Error('Invalid evidence ID. Use the exact run-relative path from eda_evidence, such as stageReceipt.evidence.path, or copy the complete evidenceId.');

export function decodeArtifactId(id) {
    if (typeof id!=='string' || !/^ev1-[A-Za-z0-9_-]{1,4096}$/.test(id)) throw invalidEvidenceId();
    let decoded;
    try { decoded=JSON.parse(Buffer.from(id.slice(4),'base64url').toString('utf8')); }
    catch { throw invalidEvidenceId(); }
    if (!Array.isArray(decoded) || decoded.length!==2 || typeof decoded[1]!=='string' || path.isAbsolute(decoded[1]) || path.win32.isAbsolute(decoded[1]) ||
        decoded[1].split(/[\\/]/).includes('..') ||
        (decoded[0]!==null && !/^[A-Za-z0-9_-]{1,60}$/.test(decoded[0])))
      throw invalidEvidenceId();
    return decoded;
}

export function resolveSessionArtifact(session, reference, {projectFirst=false,run,evidenceId}={}) {
  if (evidenceId !== undefined || reference?.startsWith?.('ev1-')) {
    if (run || evidenceId!==undefined && reference!==undefined)
      throw Error('Use an evidence ID on its own, or supply run and path');
    const id=evidenceId ?? reference;
    const decoded=decodeArtifactId(id);
    const [tag,relative]=decoded;
    const operationResult=/^operations\/op-[a-f0-9]{64}\/result\.json$/.test(relative);
    const audit=/^(?:trace\/(?:trajectory|evaluation-events)\.jsonl|runs\/run-[\w-]+\/evaluation-events\.jsonl)$/.test(relative);
    const root=tag ? artifactRoots(session).find(row=>row.tag===tag)?.root :
      operationResult || audit || /^(?:trace\/verified-reports|admissions)\//.test(relative) ? session.dir : null;
    if (!root) throw Error('EVIDENCE_NOT_FOUND: evidence is unavailable in this session');
    let file;
    try{file=confined(root,relative);}catch(error){
      if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;
    }
    if (!file || !fs.existsSync(file)) throw Object.assign(Error('EVIDENCE_NOT_FOUND: '+relative),{tag,evidencePath:relative});
    return {file,scope:tag?'run':operationResult?'operation-result':audit?'session-evaluation':relative.startsWith('admissions/')?'session-admission':'session-verified-report',
      ...artifactReference(relative,tag)};
  }
  if(typeof reference!=='string' || !reference)throw Error('Provide path or evidence_id');
  const selected=run ? readRun(session,run) : null;
  const tag=selected?.run.tag;
  const roots=selected ? [{root:engineRunDir(session.workspace,tag),scope:'run'}] : artifactRoots(session);
  const candidates=[];
  const add=(root,ref,scope,ownedTag)=>{try{const file=confined(root,ref);if(fs.existsSync(file)){
    const relative=ref.replaceAll('\\','/');
    const classification=scope==='session'?(relative.startsWith('admissions/')?'session-admission':relative.startsWith('trace/verified-reports/')?'session-verified-report':scope):scope;
    candidates.push({file,scope:classification,path:relative,...(ownedTag||classification==='session-admission'||classification==='session-verified-report'?artifactReference(relative,ownedTag):{})});
  }}catch{}};
  if(path.isAbsolute(reference)){
    for(const r of roots){const rel=path.relative(r.root,reference);if(rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel))add(r.root,rel,r.scope,r.tag??tag);}
  }else{
    const active=selected ?? currentRun(session),job=active?.run?.tag?engineRunDir(session.workspace,active.run.tag):null;
    if(projectFirst){const p=roots.find(r=>r.scope==='project');if(p)add(p.root,reference,p.scope);}
    if(!selected && /^(?:trace|admissions)[/\\]/.test(reference))add(session.dir,reference,'session');
    if(job&&fs.existsSync(job)){
      add(job,reference,'run',active.run.tag);
      const n=readJson(path.join(job,'status.json'),{}).attempt;
      if(Number.isInteger(n))add(job,`attempt-${String(n).padStart(2,'0')}/`+reference,'attempt',active.run.tag);
    }
    if(!candidates.length){const p=roots.find(r=>r.scope==='project');if(p)add(p.root,reference,p.scope);}
  }
  if(!candidates.length)throw Error('EVIDENCE_NOT_FOUND: '+reference+'; use eda_inspect or project_list');
  return {...candidates[0],...(selected ? {runId:selected.runId,tag} : {})};
}

export function readSessionArtifact(session,args) {
  const {file,scope,path:reference,...identity}=resolveSessionArtifact(session,args.path,{run:args.run,evidenceId:args.evidence_id});
  const stat=fs.statSync(file);
  if(stat.isDirectory())return {...identity,path:file,scope,directory:true,entries:fs.readdirSync(file,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()).slice(0,200).map(e=>({name:e.name,path:path.join(file,e.name),directory:e.isDirectory()}))};
  const isText=TEXT_REPORT.test(file);
  const location=scope==='session-verified-report' ? {path:path.basename(file)} : {path:reference,absolutePath:file};
  const metadata={...identity,...location,scope,bytes:stat.size,sha256:digest(file),binary:!isText};
  const live=identity.tag && /^attempt-(\d+)\/ssh-live\.log$/.exec(reference);
  if (live) {
    // The bridge prefixes the rolling tail with its source filename. It is
    // local to the client and never an immutable report in the remote run.
    const source=reportText(file,{offset:0,limit:128}).text.split('\n',1)[0];
    const stage=flowStages.find(key=>source===key+'.log');
    delete metadata.evidenceId;
    Object.assign(metadata,{transient:true,reviewEligible:false,
      instruction:'Do not cite ssh-live.log in eda_review.evidence_refs. Call eda_evidence for the stage under review and cite stageReceipt.evidence.path.',
      next_action:{name:'eda_evidence',arguments:{run:identity.tag,attempt:Number(live[1]),stage}}});
  }
  if(args.mode==='metadata')return metadata;
  if(args.mode==='bytes'){
    if(stat.size>4*1024*1024)throw Error('Artifact too large for inline bytes; use metadata');
    return {...metadata,data:fs.readFileSync(file).toString('base64')};
  }
  if(!isText)return {...metadata,binary:true,next_actions:['eda_artifact(mode=metadata or bytes)']};
  return {...metadata,...reportText(file,args)};
}

export const PRESENT_FILES_DESCRIPTION='Array of owned file paths, ev1 IDs or {evidenceId,description} objects. A matching path from an evidence receipt is accepted.';
export function presentArtifacts(session,files) {
  if(!Array.isArray(files)||!files.length||files.length>30)throw Error('Provide 1–30 owned files');
  return {files:files.map((value,index)=>{
    const item=typeof value==='string'?{path:value}:value;
    const id=item?.evidenceId??item?.evidence_id;
    if(!item || typeof item.path!=='string' && typeof id!=='string')
      throw Error('PRESENT_FILES_INVALID at '+index+': '+PRESENT_FILES_DESCRIPTION);
    const source=id!=null ? resolveSessionArtifact(session,undefined,{evidenceId:id}) :
      resolveSessionArtifact(session,item.path,{projectFirst:true,run:item.run});
    const {file,scope,evidenceId,tag}=source;
    if(id!=null && item.path!=null && ![id,source.path,file,path.basename(file)].includes(item.path))
      throw Error('Presented path does not match the evidence ID');
    if(id!=null && item.run!=null && item.run!==tag && readRun(session,item.run).run.tag!==tag)
      throw Error('Presented run does not match the evidence ID');
    const stat=fs.statSync(file);
    if(!stat.isFile())throw Error('Select a file');
    const sha256=digest(file);
    if(item.sha256!=null && item.sha256!==sha256)throw Error('Presented evidence changed');
    // Internal paths are neither stable user links nor project files.
    const name=path.basename(file);
    const description=typeof item.description==='string' && !item.description.includes(file) &&
      !/trace[\\/]verified-reports[\\/]/.test(item.description) ? item.description : name;
    return {path:evidenceId?name:file,description:description||name,scope,
      ...(evidenceId?{evidenceId}:{}),bytes:stat.size,sha256};
  }),scope:'current-session-owned-evidence'};
}
