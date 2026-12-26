import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {exclusion} from './input-policy.cjs';
export {exclusion};

export function inventory(root){
  const files=[],excluded=[];let bytes=0;
  const walk=(dir,rel='')=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
    const r=path.posix.join(rel,e.name),p=path.join(dir,e.name),reason=exclusion(e.name);
    if(reason){excluded.push({path:r,kind:e.isDirectory()?'directory':'file',reason});continue;}
    if(e.isSymbolicLink())throw Error(`Symlink at ${r} prevents a complete snapshot. Choose the real directory.`);
    if(e.isDirectory()){walk(p,r);continue;}
    if(!e.isFile())throw Error(`Unsupported input type: ${r}`);
    const size=fs.statSync(p).size;
    if(size>64*1024*1024||(bytes+=size)>256*1024*1024||files.length>=10000)throw Error(`Input limit exceeded at ${r} (64 MB/file, 256 MB/task or 10000 files). Select a smaller scope. No files were truncated.`);
    files.push({path:r,absolute:p,bytes:size});
  }};walk(root);
  return {files,coverage:{policy:'all-regular-files-v2',scope:'Regular files including binaries, excluding credentials, dependencies and runtime caches',files:files.length,bytes,excluded,completeWithinScope:true}};
}
export function digestFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error('Expected a regular file');
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
    let remaining = stat.size;
    while (remaining > 0) {
      const read = fs.readSync(fd, chunk, 0, Math.min(remaining, chunk.length), null);
      if (!read) break;
      hash.update(chunk.subarray(0, read));
      remaining -= read;
    }
    if (remaining || fs.fstatSync(fd).size !== stat.size) throw Error('File changed while hashing');
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
