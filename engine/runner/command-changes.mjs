import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
import {inventory} from './inputs.mjs';
export function capture(root,store){
 const scan=inventory(root),map={};fs.mkdirSync(store,{recursive:true});
 for(const f of scan.files){const data=fs.readFileSync(f.absolute),digest=sha(data),saved=path.join(store,digest);if(!fs.existsSync(saved))fs.writeFileSync(saved,data);map[f.path]={sha256:digest,snapshot:saved};}
 Object.defineProperty(map,'coverage',{value:scan.coverage});return map;
}
export function recordCommandChanges(root,traceDir,commandId,before,after,notify=()=>{}){
  const records=[];for(const file of new Set([...Object.keys(before),...Object.keys(after)])){const b=before[file],a=after[file];if(b?.sha256===a?.sha256)continue;const record={id:crypto.randomUUID(),path:file,projectFolder:root,before_sha256:b?.sha256||null,after_sha256:a?.sha256||null,created:!b,deleted:!a,backup:b?.snapshot||null,after:a?.snapshot||null,commandId,source:'command',at:new Date().toISOString()};fs.appendFileSync(path.join(traceDir,'changes.jsonl'),JSON.stringify(record)+'\n');notify('studio.change',record);records.push(record);}return records;
}
