import {engineDirectory} from './engine-directory.cjs';
// Project work is confined to the chosen folder; attachments are immutable copies.
import {unifiedLock} from './backends.cjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {toolEnvironment,linuxPath,stageDirectory,syncDirectory,environmentCommand} from './transport.mjs';
export {linuxPath};
import {capture,recordCommandChanges} from './command-changes.mjs';
import {exclusion, digestFile as digest} from './inputs.mjs';
import {readFileWithin} from './file-bytes.cjs';
import {protectedRtl} from '@chipgo/core/policy/execution-policy';
import {commandOutcome, commandTail} from './command-outcome.mjs';
import {costConfig} from '@chipgo/core/policy/cost-budget';
export {digest};
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_BYTES = 512000 - 1;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const hashBytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function blocked(name){return exclusion(name)!==null;}
function stripWslHostDiagnostics(buffer){
  // External commands may mix a Windows launcher's UTF-16 diagnostic prefix
  // with UTF-8 stderr. Keep the tool's own error in its original encoding.
  if(Buffer.isBuffer(buffer)){
    const prefix=Buffer.from('wsl:','utf16le');
    while(buffer.subarray(0,prefix.length).equals(prefix)){
      let end=-1;
      for(let i=prefix.length;i+1<buffer.length;i+=2)if(buffer[i]===10&&buffer[i+1]===0){end=i+2;break;}
      if(end<0)return null;
      buffer=buffer.subarray(end);
    }
  }
  const raw=Buffer.isBuffer(buffer)?buffer.toString('utf8'):String(buffer||'');
  const decoded=raw.includes('\0')&&/^w\0s\0l\0:/i.test(raw)
    ? Buffer.from(Buffer.isBuffer(buffer)?buffer:raw,'binary').toString('utf16le')
    : raw;
  const lines=decoded.split(/\r?\n/).filter(line=>!/^wsl:\s*/i.test(line));
  const text=lines.join('\n');
  return text ? Buffer.from(text+(decoded.endsWith('\n')?'\n':''),'utf8') : null;
}
export function confined(root,relative,create=false){
  const supplied=path.resolve(root);
  root=fs.realpathSync(root);
  if(typeof relative!=='string'||relative.includes('\0'))throw Error('Invalid project path');
  if(path.isAbsolute(relative)){
    if(relative.split(/[\\/]/).includes('..'))throw Error('Path outside the project or ambiguous parent traversal');
    const fromRoot=path.relative(root,relative);
    relative=fromRoot==='..'||fromRoot.startsWith('..'+path.sep)||path.isAbsolute(fromRoot)
      ? path.relative(supplied,relative) : fromRoot;
    if(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))throw Error('Path outside the project');
  }
  if(relative.split(/[\\/]/).some(blocked))throw Error('Invalid path or restricted credential or dependency directory');
  const target=path.resolve(root,relative),inside=p=>p===root||p.startsWith(root+path.sep);
  if(!inside(target))throw Error('Path outside the project');
  for(let part=target;part!==root;part=path.dirname(part)){try{if(fs.lstatSync(part).isSymbolicLink())throw Error('Project paths cannot traverse symlinks');}catch(e){if(e.code!=='ENOENT')throw e;}}
  let parent=target;while(create&&!fs.existsSync(parent))parent=path.dirname(parent);
  const real = fs.realpathSync.native(parent);
  if (!inside(real) || path.relative(root,real).split(path.sep).some(blocked)) throw Error('Project boundary or credential directory violation');
  return target;
}
// Index only character boundaries and the full digest. Pages retain the
// same JS character offsets as a small read, including split UTF-8 sequences.
function largeTextPage(file,offset,limit,cache){
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile())throw Error('Select a regular file');
    const version=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');
    const stamp=version(stat);
    let index=cache.get(file);
    const buffer=Buffer.allocUnsafe(128*1024);
    if(!index || index.stamp!==stamp){
      const decoder=new StringDecoder('utf8'), hash=crypto.createHash('sha256');
      const points=[];
      let characters=0;
      for(let pos=0;pos<stat.size;){
        const count=fs.readSync(fd,buffer,0,Math.min(buffer.length,stat.size-pos),pos);
        if(!count)throw Error('File changed during read');
        const chunk=buffer.subarray(0,count);
        if(chunk.includes(0))throw Error('Binary file. Use attachment_info or a project command to parse it.');
        points.push([characters,pos-(decoder.lastNeed ? decoder.lastTotal-decoder.lastNeed : 0)]);
        hash.update(chunk);
        characters+=decoder.write(chunk).length;
        pos+=count;
      }
      characters+=decoder.end().length;
      index={stamp,points,characters,sha256:hash.digest('hex')};
    }
    const [character,byte]=index.points.findLast(([at])=>at<=offset)??[0,0];
    const decoder=new StringDecoder('utf8');
    let text='',position=byte;
    while(position<stat.size && character+text.length<offset+limit){
      const count=fs.readSync(fd,buffer,0,Math.min(buffer.length,stat.size-position),position);
      if(!count)throw Error('File changed during read');
      text+=decoder.write(buffer.subarray(0,count));
      position+=count;
    }
    if(position===stat.size)text+=decoder.end();
    if(stamp!==version(fs.fstatSync(fd)))throw Error('File changed during read');
    cache.set(file,index);
    if(cache.size>8)cache.delete(cache.keys().next().value);
    return {text:text.slice(offset-character,offset-character+limit),offset,
      nextOffset:offset+limit<index.characters?offset+limit:null,totalCharacters:index.characters,
      bytes:stat.size,sha256:index.sha256};
  }finally{fs.closeSync(fd);}
}

export class ProjectTools{
  textIndexes=new Map();
  constructor(spec,notify=()=>{}){this.spec=spec;this.root=fs.realpathSync(spec.projectFolder);this.notify=notify;this.running=new Set();this.staged=null;this.disposed=false;this.queue=Promise.resolve();this.failedCommands=new Map();this.readHashes=new Map();}
  list({path:relative=''}){const p=confined(this.root,relative);const all=fs.readdirSync(p,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()&&!blocked(e.name));return {path:relative,entries:all.slice(0,500).map(e=>({name:e.name,directory:e.isDirectory()})),truncated:all.length>500};}
  read({path:relative,offset=0,limit=16000}){const p=confined(this.root,relative);const result=this.readText(p,{path:relative},offset,limit);if(offset===0 && result.nextOffset===null)this.readHashes.set(p,result.sha256);return result;}
  readText(p,meta,offset=0,limit=16000){
    if (!Number.isSafeInteger(offset) || offset<0 || !Number.isInteger(limit) || limit<1 || limit>60000) throw Error('Invalid read range');
    const bytes = readFileWithin(p, MAX_TEXT_BYTES);
    if (!bytes) return {...meta,...largeTextPage(p,offset,limit,this.textIndexes)};
    if (bytes.subarray(0,8192).includes(0)) throw Error('Binary file. Use attachment_info or a project command to parse it.');
    const text = bytes.toString('utf8');
    return {...meta, text:text.slice(offset,offset+limit), offset, nextOffset:offset+limit<text.length?offset+limit:null,
      totalCharacters:text.length, bytes:bytes.length, sha256:hashBytes(bytes)};
  }
  attachment({id, offset=0, limit=16000, info=false}) {
    const attachment = (this.spec.attachments || []).find(item=>item.id===id);
    if (!attachment) throw Error('Attachment not found');
    const file = confined(this.spec.attachmentRoot,attachment.stored);
    const meta = {id, name:attachment.name, bytes:attachment.bytes, sha256:attachment.sha256,
      readOnlyPath:file, containerPath:'/attachments/'+attachment.stored};
    const result = info ? meta : this.readText(file,meta,offset,limit);
    if ((info ? digest(file) : result.sha256) !== attachment.sha256) throw Error('Attachment hash changed');
    return result;
  }
  async parseAttachment({id,offset=0}){
    if(!Number.isInteger(offset)||offset<0)throw Error('Invalid parsing offset');
    const a=this.attachment({id,info:true});if(!this.spec.taskDir)throw Error('Parsing attachments requires an isolated workspace');
    const script=fs.readFileSync(new URL('./parsers/attachment.py',import.meta.url),'utf8');
    const result=await this.run({program:'python3',args:['-I','-c',script,a.containerPath,path.extname(a.name),String(offset)],timeout:120});
    if(result.returncode!==0)throw Error('Attachment parsing failed: '+result.tail);
    return {...JSON.parse(result.tail),sha256:a.sha256,commandId:result.id};
  }
  search({query, path:relative='', filenames=false}) {
    if (typeof query!=='string' || !query || query.length>300) throw Error('Search text must contain 1–300 characters');
    const start = confined(this.root, relative);
    const results = [];
    const needle = query.toLowerCase();
    let visited = 0, truncated = false;
    const searchFile = file => {
      const rel = path.relative(this.root,file).split(path.sep).join('/');
      if (filenames) {
        if (rel.toLowerCase().includes(needle)) results.push({path:rel});
        return;
      }
      const bytes = readFileWithin(file, MAX_SEARCH_BYTES);
      if (!bytes || bytes.subarray(0,8192).includes(0)) return;
      const lines = bytes.toString('utf8').split(/\r?\n/);
      for (const [index,line] of lines.entries()) {
        if (!line.includes(query)) continue;
        if (results.length === 100) { truncated = true; return; }
        results.push({path:rel, line:index+1, text:line.slice(0,500)});
      }
    };
    const walk = dir => {
      for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
        if (entry.isSymbolicLink() || blocked(entry.name)) continue;
        if (visited >= 5000 || results.length >= 100) { truncated = true; return; }
        visited++;
        const file = path.join(dir,entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) searchFile(file);
        if (truncated) return;
      }
    };
    const stat = fs.statSync(start);
    if (stat.isDirectory()) walk(start);
    else if (stat.isFile()) { visited = 1; searchFile(start); }
    return {results, truncated, visited};
  }
  write({path:relative,text,expected_sha256,reviewOf}){
    if(!this.spec.allowEda)throw Error('Analysis mode cannot edit files');if(typeof text!=='string'||Buffer.byteLength(text)>MAX_WRITE_BYTES)throw Error('Each write must be under 2 MB');
    const p=confined(this.root,relative,true);if(p===this.root)throw Error('Select a file');const exists=fs.existsSync(p);if(exists&&!fs.statSync(p).isFile())throw Error('Target must be a regular file');
    if(this.spec.taskDir){const task=JSON.parse(fs.readFileSync(path.join(this.spec.taskDir,'task.json'),'utf8'));const key=protectedRtl(task,this.spec.taskDir).find(r=>path.resolve(this.root,r).toLowerCase()===p.toLowerCase());if(key&&crypto.createHash('sha256').update(text).digest('hex')!==(task.workSourceHashes ?? task.sourceHashes)[key])throw Error(key.startsWith('tests/power/')?'POWER_WORKLOAD_FROZEN: original benchmark required':'RTL_EDIT_FORBIDDEN: physical-only task; original RTL required');}
    const before=exists?digest(p):null;if(exists&&(expected_sha256??this.readHashes.get(p))!==before)throw Error('File unread or changed. Refresh with project_read: '+relative+'。 / File unread or expected_sha256 changed; read it again before editing.');
    if(!exists&&expected_sha256)throw Error('Target deleted. Inspect the project again.');
    const id=crypto.randomUUID(),backup=path.join(this.spec.traceDir,'changes',id+'.before');fs.mkdirSync(path.dirname(backup),{recursive:true});if(exists)fs.copyFileSync(p,backup);
    const after=path.join(this.spec.traceDir,'changes',id+'.after');fs.writeFileSync(after,text);
    fs.mkdirSync(path.dirname(p),{recursive:true});const tmp=p+'.eda-'+id+'.tmp';fs.writeFileSync(tmp,text);fs.renameSync(tmp,p);
    this.readHashes.set(p,digest(p));
    const record={id,path:relative,projectFolder:this.root,before_sha256:before,after_sha256:digest(p),created:!exists,at:new Date().toISOString(),backup:exists?backup:null,after,...(reviewOf?{source:'file-review',reviewOf}:{})};fs.appendFileSync(path.join(this.spec.traceDir,'changes.jsonl'),JSON.stringify(record)+'\n');this.notify('studio.change',record);return record;
  }
  edit({path:relative, old_text, new_text, expected_sha256}) {
    if (!this.spec.allowEda) throw Error('Analysis mode cannot edit files');
    if (typeof old_text!=='string' || !old_text || typeof new_text!=='string') throw Error('Provide the original and replacement text');
    const file = confined(this.root, relative);
    // A single replacement can only produce a writable file within this bound.
    const limit = MAX_WRITE_BYTES + Buffer.byteLength(old_text) - Buffer.byteLength(new_text);
    const bytes = readFileWithin(file, limit);
    if (!bytes) throw Error('Edited file exceeds the 2 MB write limit');
    const text = bytes.toString('utf8');
    const index = text.indexOf(old_text);
    if (index < 0 || text.indexOf(old_text,index+old_text.length) >= 0) throw Error('The original text must match exactly once');
    const expected = expected_sha256 ?? this.readHashes.get(file);
    if (expected !== hashBytes(bytes)) throw Error('File unread or changed');
    return this.write({path:relative,text:text.slice(0,index)+new_text+text.slice(index+old_text.length),expected_sha256:expected});
  }
  run(args){const next=this.queue.then(()=>{if(this.disposed)throw Error('Task stopped');return this.runOne(args);});this.queue=next.catch(()=>{});return next;}
  async runOne({program,args=[],platform='linux',timeout=120,retry_reason='',expected_failure=null,costPhase='implementation'}){
    if(expected_failure && (!Array.isArray(expected_failure.exit_codes)||!expected_failure.exit_codes.every(Number.isInteger)||typeof expected_failure.marker!=='string'||!expected_failure.marker.trim()))throw Error('expected_failure requires exit_codes and a complete diagnostic marker line');
    if(!this.spec.allowEda)throw Error('Analysis mode cannot execute commands');if(typeof program!=='string'||!program.trim()||program.length>500||!Array.isArray(args)||args.length>80||args.some(x=>typeof x!=='string'||x.includes('\0')||x.length>16000))throw Error('Invalid command arguments');if(!Number.isInteger(timeout)||timeout<1||timeout>14400)throw Error('Command timeout must be 1–14400 seconds');
    const shellScript=['bash','sh'].includes(program)&&args.includes('-c')?args[args.indexOf('-c')+1]:null;if(shellScript&&!shellScript.includes('\n')&&/\\n(?:export |mkdir |cat |from |import )/.test(shellScript))throw Error('Script contains literal \\n instead of newlines. Save with project_write and execute with project_run. Do not repeat the broken heredoc.');
    // Previously recorded calls used the Windows launcher name for Linux execution.
    if(platform==='wsl')platform='linux';
    if(!['linux','windows'].includes(platform))throw Error('Invalid execution platform');
    const totalStarted=Date.now(),id=crypto.randomUUID(),log=path.join(this.spec.traceDir,'command-'+id+'.log');
    this.notify('studio.command',{id,program,args,platform,phase:'preparing',message:'Validating inputs and preparing isolated execution'});
    const snapshots=path.join(this.spec.traceDir,'changes','command-snapshots'),before=capture(this.root,snapshots);
    const fingerprint=crypto.createHash('sha256').update(JSON.stringify({program,args,platform,timeout,inputs:Object.entries(before).map(([p,v])=>[p,v.sha256]).sort()})).digest('hex');const previous=this.failedCommands.get(fingerprint);if(previous&&!retry_reason?.trim())return {...previous,reusedFailure:true,instruction:'These inputs, command and timeout already failed. Read the logs and change the implementation or resources. For a repaired external environment, document the evidence in retry_reason before retrying.'};
    let exe=program,argv=args,containerName=null,staged=null;const mounts=[];
    try{
    if(this.spec.taskDir){
      if(platform==='windows')throw Error('Isolated tasks support container commands only. Windows host programs are unavailable.');
      if(this.staged&&this.staged.root!==this.root){this.staged.dispose();this.staged=null;}
      staged=await stageDirectory(this.root,this.spec,this.staged);this.staged=staged;const cwd=staged.linux;containerName='eda-command-'+id;
      const task=JSON.parse(fs.readFileSync(path.join(this.spec.taskDir,'task.json'),'utf8'));
      const flow=task.definition?.flowDigest ? (await import('./flow-profiles.mjs')).confirmedFlow(this.spec.taskDir,task) : null;
      const pins=flow?.toolchain?.lock ?? unifiedLock(JSON.parse(fs.readFileSync(path.join(engineDirectory(this.spec.workspace), 'orfs-lock.json'),'utf8')));
      const attachmentMount=[];if(this.spec.attachments?.length){for(const a of this.spec.attachments)this.attachment({id:a.id,info:true});const a=await stageDirectory(this.spec.attachmentRoot,this.spec);mounts.push(a);attachmentMount.push('-v',a.linux+':/attachments:ro');}
      for(const rel of protectedRtl(task,this.spec.taskDir)){
        const file=confined(this.root,rel);if(digest(file)!==(task.workSourceHashes ?? task.sourceHashes)[rel])throw Error('RTL_EDIT_FORBIDDEN: restore frozen RTL before executing: '+rel);
        attachmentMount.push('-v',cwd+'/'+rel+':/project/'+rel+':ro');
      }
      const parserRoot=this.spec.parserRoot||process.env.EDA_STUDIO_PARSER_ROOT||path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../desktop/.runtime/parser-deps');if(this.spec.attachments?.length&&fs.existsSync(parserRoot)){const a=await stageDirectory(parserRoot,this.spec);mounts.push(a);attachmentMount.push('-v',a.linux+':/parsers:ro');}
      const environmentScript=fs.readFileSync(path.join(engineDirectory(this.spec.workspace), 'tool_environment.py'),'utf8');
      const runner=await linuxPath(path.join(engineDirectory(this.spec.workspace), 'resource_runner.py'),this.spec.provider.distro);
      exe='python3';argv=[runner,'--name',containerName,'--network','none','--read-only','--cap-drop=ALL','--security-opt','no-new-privileges','--pids-limit','256','--ulimit','core=0:0','--tmpfs','/tmp:rw,nosuid,size=256m','-v',cwd+':/project:rw',...attachmentMount,'-w','/project','--entrypoint','python3',pins.image,'-c',environmentScript,program,...args];
      if(flow?.toolchain){
        argv=(await import('./orfs-profiles.mjs')).orfsCommandArgs(flow,[exe,...argv]).slice(1);
        exe='env';
      }
      if(this.spec.accountTaskCost){
        const budget=costConfig(this.spec.taskDir,task);
        budget.directory=await linuxPath(budget.directory,this.spec.provider.distro);
        argv=['CHIPGO_TASK_COST='+JSON.stringify(budget),'CHIPGO_COST_PHASE='+costPhase,
          'CHIPGO_COMMAND_TIMEOUT='+timeout,exe,...argv];
        exe='env';
      }
    }
    if(platform==='linux'&&!this.spec.taskDir){const cwd=await linuxPath(this.root,this.spec.provider.distro,{container:true});exe='python3';argv=['-c',`import subprocess,os,sys,json,signal\ns=json.loads(sys.argv[1]);print('EDA_COMMAND_PID='+str(os.getpid()),flush=True)\np=subprocess.Popen(s['argv'],cwd=s['cwd'],start_new_session=True)\ndef stop(*_):\n try:os.killpg(p.pid,signal.SIGKILL)\n except ProcessLookupError:pass\n sys.exit(130)\nsignal.signal(signal.SIGTERM,stop)\ntry:r=p.wait(timeout=s['timeout'])\nexcept subprocess.TimeoutExpired:\n os.killpg(p.pid,signal.SIGKILL);r=124\nsys.exit(r)`,JSON.stringify({argv:[program,...args],cwd,timeout})];}
    }catch(e){staged?.dispose();this.staged=null;for(const m of mounts)m.dispose();throw e;}
    if(this.disposed){staged?.dispose();this.staged=null;for(const m of mounts)m.dispose();throw Error('Task stopped');}
    const command = platform === 'linux'
      ? environmentCommand([exe,...argv],this.spec.provider.distro,process.platform,process.env,
        this.spec.taskDir ? {} : {isolated:true,project:this.root})
      : {executable:exe, args:argv};
    const env = toolEnvironment();
    if (this.disposed) {
      for (const mount of mounts) mount.dispose();
      throw Error('Task stopped');
    }
    const preparationSeconds = (Date.now()-totalStarted)/1000;
    const started = Date.now();
    return new Promise(resolve => {
      let output = '',
        resourceEvidence = null,
        stateEvidence = null,
        pid = null,
        timedOut = false,
        limited = false,
        bytes = 0,
        done = false;
      const p = spawn(command.executable, command.args, {
        cwd: this.root,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const record = {
        p,
        platform,
        containerName,
        get pid() {
          return pid;
        },
      };
      this.running.add(record);
      const activeFile = path.join(this.spec.traceDir, 'command-' + id + '-running.json');
      const savePid = () =>
        fs.writeFileSync(
          activeFile,
          JSON.stringify({ platform, pid, windowsPid: p.pid, containerName, distro: this.spec.provider.distro }),
        );
      savePid();
      this.notify('studio.command', { id, program, args, platform, phase: 'running', preparationSeconds });
      // A marker can straddle chunks. Scan only new output, and keep the
      // human-readable tail separate from the bounded line parser.
      const partial = { stdout: '', stderr: '' };
      const data = (b, stream = 'stdout') => {
        if (limited) return;
        bytes += b.length;
        if (bytes > 16 * 1024 * 1024) {
          limited = true;
          this.kill(record);
          return;
        }
        fs.appendFileSync(log, b);
        const chunk = b.toString();
        output = (output + chunk).slice(-24000);
        const lines = (partial[stream] + chunk).split('\n');
        partial[stream] = lines.pop().slice(-24000);
        for (const line of lines) {
          if (!line.startsWith('EDA_')) continue;
          if (!pid && /^EDA_COMMAND_PID=\d+\r?$/.test(line)) {
            pid = Number(line.slice('EDA_COMMAND_PID='.length));
            savePid();
          }
          try {
            if (line.startsWith('EDA_RESOURCES=')) resourceEvidence = JSON.parse(line.slice('EDA_RESOURCES='.length));
            if (line.startsWith('EDA_CONTAINER_STATE='))
              stateEvidence = JSON.parse(line.slice('EDA_CONTAINER_STATE='.length));
          } catch {
            /* Preserve malformed markers in the log. */
          }
        }
      };
      p.stdout.on('data', data);
      p.stderr.on('data', (b) => {
        const clean = stripWslHostDiagnostics(b);
        if (clean) data(clean, 'stderr');
      });
      const timer = setTimeout(
        () => {
          timedOut = true;
          this.kill(record);
        },
        (timeout + 10) * 1000,
      );
      const end = (code, error = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.running.delete(record);
        if (fs.existsSync(activeFile)) fs.unlinkSync(activeFile);
        const result = {
          id,
          program,
          args,
          platform,
          resources: resourceEvidence,
          containerState: stateEvidence,
          returncode: limited ? 125 : timedOut ? 124 : code,
          seconds: (Date.now() - started) / 1000,
          preparationSeconds,
          transportReused: !!staged?.reused,
          log: path.basename(log),
          tail: commandTail(output),
          error: limited ? 'Stopped after 16 MB of output. Reduce logging or fix the loop.' : error,
        };
        try {
          this.notify('studio.command', {
            id,
            program,
            args,
            platform,
            phase: 'auditing',
            message: 'Auditing command file changes',
          });
          if (staged) syncDirectory(staged);
          const after = capture(this.root, snapshots);
          result.auditCoverage = { before: before.coverage, after: after.coverage };
          result.changes = recordCommandChanges(this.root, this.spec.traceDir, id, before, after, this.notify).map(
            (r) => ({ id: r.id, path: r.path, deleted: r.deleted }),
          );
          result.changeTracking = 'complete-within-declared-scope';
        } catch (e) {
          result.changeTracking = 'failed';
          result.recoverableOutput = staged?.dir || null;
          result.error = (result.error || '') + ' File change audit failed: ' + e.message;
          result.returncode = 126;
        }
        if (result.changeTracking === 'failed') this.staged = null;
        for (const m of mounts) m.dispose();
        if (this.disposed && result.changeTracking !== 'failed') {
          staged?.dispose();
          this.staged = null;
        }
        result.outcome = {
          ...commandOutcome(output, result.returncode, expected_failure),
          timedOut,
          oomKilled: Object.hasOwn(stateEvidence || {}, 'OOMObserved')
            ? stateEvidence.OOMObserved
            : (stateEvidence?.OOMKilled ?? null),
        };
        result.totalSeconds = (Date.now() - totalStarted) / 1000;
        result.inputFingerprint = fingerprint;
        result.retryReason = retry_reason || null;
        if (
          !result.outcome.commandSucceeded &&
          !result.outcome.diagnosticCompleted &&
          result.changes?.length === 0 &&
          result.changeTracking !== 'failed'
        )
          this.failedCommands.set(fingerprint, result);
        fs.writeFileSync(path.join(this.spec.traceDir, 'command-' + id + '.json'), JSON.stringify(result));
        resolve(result);
      };
      p.once('error', (e) => end(-1, e.message));
      p.once('close', (code) => end(code));
    });
  }
  kill(record){
    if(record.containerName || (record.platform==='linux' && record.pid)) {
      const argv=record.containerName?['docker','rm','-f',record.containerName]:['kill','-TERM',String(record.pid)];
      const command=environmentCommand(argv,this.spec.provider.distro);
      const child=spawn(command.executable,command.args,{env:toolEnvironment(),windowsHide:true,stdio:'ignore'});
      child.on('error',()=>{try{record.p.kill('SIGTERM');}catch{}});
    } else if(record.p.pid) {
      if(process.platform==='win32') spawn('taskkill.exe',['/PID',String(record.p.pid),'/T','/F'],{env:toolEnvironment(),windowsHide:true,stdio:'ignore'}).on('error',()=>{});
      else {try{record.p.kill('SIGTERM');}catch{}}
    }
  }
  dispose(){this.disposed=true;for(const r of this.running)this.kill(r);if(!this.running.size){this.staged?.dispose();this.staged=null;}}
}
