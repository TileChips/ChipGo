import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {inventory,digestFile} from './inputs.mjs';
import environment from '../dsh-shell/environment-command.cjs';
export const toolEnvironment = environment.toolEnvironment;
export const environmentCommand = environment.environmentCommand;

export function wsl(distro,args){return new Promise((resolve,reject)=>{const bounded=['python3','-c',`import subprocess,sys,os,signal
p=subprocess.Popen(sys.argv[1:],start_new_session=True)
try:r=p.wait(timeout=85)
except subprocess.TimeoutExpired:
 os.killpg(p.pid,signal.SIGKILL);p.wait(timeout=3);r=124
sys.exit(r)`,...args];const command=environmentCommand(bounded,distro);const p=spawn(command.executable,command.args,{env:toolEnvironment(),windowsHide:true});let out='',err='';const timer=setTimeout(()=>{p.kill();reject(Error('WSL input transfer exceeded 90 seconds. Check distribution status.'));},90000);p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('error',e=>{clearTimeout(timer);reject(e);});p.on('close',c=>{clearTimeout(timer);c?reject(Error('WSL input transfer failed: '+err.slice(-2000))):resolve(out.trim());});});}
export async function linuxPath(p,distro){return process.platform === 'win32' ? wsl(distro,['wslpath','-a','-u',p.replaceAll('\\','/')]) : path.resolve(p);}
// Never assume wslpath proves that a Windows path is readable in WSL. In
// particular stale 9p mounts may expose an empty directory on the system drive.
export async function stageDirectory(root,spec,previous=null){
  if(previous&&previous.root===root&&fs.existsSync(previous.dir)){
    // Hash every input and staged output. Reuse bytes, never trust mtimes or
    // silently skip changed RTL, constraints, tests or binary stimuli.
    const input=inventory(root),existing=inventory(previous.dir),old=new Map(existing.files.map(f=>[f.path,digestFile(f.absolute)])),hashes=Object.create(null);
    // VirtioFS can retain deleted directory entries in the guest. Use a new,
    // verified mount whenever input content changes on a managed Mac.
    if (process.platform==='darwin' && process.env.CHIPGO_LIMA_HOME &&
        (old.size!==input.files.length || input.files.some(f=>old.get(f.path)!==digestFile(f.absolute)))) {
      const fresh=await stageDirectory(root,spec);
      previous.dispose();
      return fresh;
    }
    for(const f of input.files){const h=digestFile(f.absolute);hashes[f.path]=h;if(old.get(f.path)!==h){const to=path.join(previous.dir,f.path);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(f.absolute,to);if(digestFile(to)!==h||digestFile(f.absolute)!==h)throw Error('Input changed during copy: '+f.path);}}
    for(const f of existing.files)if(!Object.hasOwn(hashes,f.path))fs.unlinkSync(f.absolute);
    previous.hashes=hashes;previous.coverage=input.coverage;previous.reused=true;return previous;
  }
  const base=path.join(spec.workspace,'desktop/eda/.runtime/transport'),dir=path.join(base,crypto.randomUUID());
  fs.mkdirSync(dir,{recursive:true});
  try{
    const input=inventory(root),hashes=Object.create(null);
    for(const f of input.files){hashes[f.path]=digestFile(f.absolute);const to=path.join(dir,f.path);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(f.absolute,to);if(digestFile(to)!==hashes[f.path]||digestFile(f.absolute)!==hashes[f.path])throw Error('Input changed during copy: '+f.path);}
    const manifest=path.join(base,path.basename(dir)+'.json');fs.writeFileSync(manifest,JSON.stringify(hashes));
    let linux;
    try{linux=await linuxPath(dir,spec.provider.distro);await wsl(spec.provider.distro,['python3','-c','import sys,json,pathlib,hashlib\nr=pathlib.Path(sys.argv[1]);m=json.load(open(sys.argv[2]))\nfor p,h in m.items():\n assert hashlib.sha256((r/p).read_bytes()).hexdigest()==h, "WSL input hash mismatch: "+p',linux,await linuxPath(manifest,spec.provider.distro)]);}finally{fs.rmSync(manifest,{force:true});}
    return {dir,linux,hashes,root,coverage:input.coverage,dispose(){fs.rmSync(dir,{recursive:true,force:true});}};
  }catch(e){fs.rmSync(dir,{recursive:true,force:true});throw e;}
}
export function syncDirectory(stage){
  const output=inventory(stage.dir),current=inventory(stage.root),now=Object.fromEntries(current.files.map(f=>[f.path,digestFile(f.absolute)]));
  if(JSON.stringify(Object.entries(now).sort())!==JSON.stringify(Object.entries(stage.hashes).sort()))throw Error('Concurrent edits detected during execution. Outputs retained without overwriting the work copy.');
  // Detect unsupported file/directory replacements before touching any input.
  for(const f of output.files){const target=path.join(stage.root,f.path);if(fs.existsSync(target)&&!fs.statSync(target).isFile())throw Error('Command replaced a directory with a file. Resolve the retained output manually: '+f.path);for(let p=path.dirname(target);p!==stage.root;p=path.dirname(p))if(fs.existsSync(p)&&!fs.statSync(p).isDirectory())throw Error('Command replaced a file with a directory. Resolve the retained output manually: '+f.path);}
  const after=new Set(output.files.map(f=>f.path));
  const outputHashes=Object.create(null);
  for(const f of output.files){const target=path.join(stage.root,f.path),h=digestFile(f.absolute);outputHashes[f.path]=h;if(now[f.path]!==h){fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(f.absolute,target);if(digestFile(target)!==h)throw Error('Output synchronization check failed: '+f.path);}}
  for(const rel of Object.keys(stage.hashes))if(!after.has(rel))fs.rmSync(path.join(stage.root,rel));
  stage.hashes=outputHashes;
}
