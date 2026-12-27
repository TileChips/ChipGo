import {EDA_RUNTIME_RELATIVE} from './runtime-paths.cjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {inventory,digestFile} from './inputs.mjs';
import docker from './docker-command.cjs';
import environment from './environment-command.cjs';
export const toolEnvironment = environment.toolEnvironment;
export const environmentCommand = environment.environmentCommand;

async function verifyTransfer(distro, directory, manifest) {
  const script = `import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
with open(sys.argv[2], encoding='utf8') as f:
    expected = json.load(f)
for name, digest in expected.items():
    with (root / name).open('rb') as f:
        h = hashlib.sha256()
        for chunk in iter(lambda: f.read(1048576), b''):
            h.update(chunk)
        if h.hexdigest() != digest:
            sys.exit('Container input hash mismatch: ' + name)`;
  const python = process.env.CHIPGO_EDA_IMAGE ? 'python3' : environment.nativePython();
  const transferPath = process.env.CHIPGO_EDA_IMAGE ? docker.containerPath : file => file;
  const command = environmentCommand([
    python, '-I', '-c', script, transferPath(directory), transferPath(manifest),
  ], distro);
  try {
    await promisify(execFile)(command.executable,command.args,{
      env:toolEnvironment(), windowsHide:true, timeout:90000, maxBuffer:65536,
    });
  } catch (error) {
    throw Error(error.killed ? 'Input transfer exceeded 90 seconds. Check the runtime.'
      : 'Input transfer failed: ' + (error.stderr || error.message).slice(-2000));
  }
}

// Registered Linux adapters and project shells always receive container paths.
// In single-image mode the ORFS supervisor receives native host paths.
export async function linuxPath(p, _distro, {container = false} = {}) {
  return process.env.CHIPGO_EDA_IMAGE && !container ? p : docker.containerPath(p);
}
export async function stageDirectory(root,spec,previous=null){
  if(previous&&previous.root===root&&fs.existsSync(previous.dir)){
    // Hash every input and staged output. Reuse bytes, never trust mtimes or
    // silently skip changed RTL, constraints, tests or binary stimuli.
    const input=inventory(root),existing=inventory(previous.dir),old=new Map(existing.files.map(f=>[f.path,digestFile(f.absolute)])),hashes=Object.create(null);
    // VirtioFS can retain deleted directory entries in the guest. Use a new,
    // verified mount whenever input content changes on a managed Mac.
    if (process.platform==='darwin' && process.env.CHIPGO_EDA_IMAGE &&
        (old.size!==input.files.length || input.files.some(f=>old.get(f.path)!==digestFile(f.absolute)))) {
      const fresh=await stageDirectory(root,spec);
      previous.dispose();
      return fresh;
    }
    for(const f of input.files){const h=digestFile(f.absolute);hashes[f.path]=h;if(old.get(f.path)!==h){const to=path.join(previous.dir,f.path);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(f.absolute,to);if(digestFile(to)!==h||digestFile(f.absolute)!==h)throw Error('Input changed during copy: '+f.path);}}
    for(const f of existing.files)if(!Object.hasOwn(hashes,f.path))fs.unlinkSync(f.absolute);
    previous.hashes=hashes;previous.coverage=input.coverage;previous.reused=true;return previous;
  }
  const base=path.join(spec.workspace,`${EDA_RUNTIME_RELATIVE}/transport`),dir=path.join(base,crypto.randomUUID());
  fs.mkdirSync(dir,{recursive:true});
  try{
    const input=inventory(root),hashes=Object.create(null);
    for(const f of input.files){hashes[f.path]=digestFile(f.absolute);const to=path.join(dir,f.path);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(f.absolute,to);if(digestFile(to)!==hashes[f.path]||digestFile(f.absolute)!==hashes[f.path])throw Error('Input changed during copy: '+f.path);}
    const linux = await linuxPath(dir,spec.provider.distro,{container:spec.container});
    if (!spec.verifyInEngine) {
      const manifest = path.join(base,path.basename(dir)+'.json');
      try {
        fs.writeFileSync(manifest,JSON.stringify(hashes));
        await verifyTransfer(spec.provider.distro,dir,manifest);
      } finally {
        fs.rmSync(manifest,{force:true});
      }
    }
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
