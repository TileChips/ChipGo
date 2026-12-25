import fs from 'node:fs';
import path from 'node:path';
import {digest, confined} from './project.mjs';

// Match the actual compilation list plus frozen HDL headers. Config, SDC,
// logs and testbench edits cannot masquerade as a frontend implementation.
export function rtlHashes(admitted) {
  const patterns=(admitted.config.VERILOG_FILES??[]).map(p=>p.slice(5).replaceAll('\\','/'));
  const matches=(name,pattern)=>new RegExp('^'+pattern.split('*').map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(name);
  const result={};
  for(const rel of Object.keys(admitted.source_hashes)) {
    if(patterns.some(p=>matches(rel,p)) || (/\.(svh|vh)$/i.test(rel)&&! /^(verification|_acceptance)\//.test(rel)))
      result[rel]=digest(confined(admitted.dir,rel));
  }
  return result;
}

export function admitRtlRevision(feedback, admitted, identity) {
  if(feedback?.status!=='rtl_revision_required')return null;
  if(feedback.requirement_hash && identity?.requirementHash!==feedback.requirement_hash)
    throw Error('RTL_FEEDBACK_CONTRACT_CHANGED: preserve the frozen requirements and oracle');
  const before=feedback.rtl_hashes??{},after=rtlHashes(admitted);
  const signature=x=>JSON.stringify(Object.values(x).sort());
  if(!Object.keys(before).length || !Object.keys(after).length)
    throw Error('RTL_FEEDBACK_IDENTITY_MISSING: missing frozen RTL identity');
  if(signature(before)===signature(after))
    throw Error('RTL_REVISION_REQUIRED: edit RTL using backend evidence before a new run');
  const record={schema:1,parent_run:feedback.run,parent_attempt:feedback.attempt,
    requirement_hash:identity?.requirementHash,reason:feedback.reason,before,after,
    changed_files:[...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>before[k]!==after[k]),
    evidence:feedback.evidence,revalidation:'required; no previous acceptance transfers'};
  fs.writeFileSync(path.join(admitted.dir,'rtl-revision.json'),JSON.stringify(record,null,2));
  return record;
}
