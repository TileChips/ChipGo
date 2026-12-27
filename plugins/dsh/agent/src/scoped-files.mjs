import {isAnalyst} from './collaboration.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createScope} from '@deepseek-ai/dsh-scope';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {presentEvidence,PRESENT_FILES_DESCRIPTION} from './session-evidence.mjs';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {assertOutsideSource} from '../../../../engine/runner/api/projects.mjs';

const hidden=['present','read','glob','grep','working_directory','job_output','job_list','job_kill','write','edit','apply_patch','bash','pwsh','powershell','shell','exec','run_code'];
const filePathArguments = {read: 'file_path', glob: 'path', grep: 'path'};

function externalAbsolutePath(project, value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
  const relative = path.relative(project.root, value);
  return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
}
export function relativeProjectPath(project,value=''){
  if(typeof value!=='string')throw Error('Expected project path');
  const relative=path.isAbsolute(value)?path.relative(project.root,value):value;
  confined(project.root,relative);return relative;
}
export function fileAliases(session){
  const project=()=>session.projectOrThrow();
  return [
    {name:'present',description:'Present only this session’s project and implementation artifacts.',parameters:{files:{type:'json',required:true,description:PRESENT_FILES_DESCRIPTION}},run:args=>presentEvidence(session,args.files)},
    {name:'working_directory',description:'Return this session’s project/work-copy directory, never the host checkout.',parameters:{},run:()=>({path:project().root,containerPath:'/project'})},
    {name:'read',description:'Read a project file. For EDA run reports use eda_evidence and eda_read(evidence_id). offset/limit are one-based lines.',parameters:{file_path:{type:'string',required:true},offset:{type:'integer'},limit:{type:'integer'}},run:args=>{
      const p=project();
      if(externalAbsolutePath(p,args.file_path))
        throw Error('Path is outside the project. Use eda_evidence and eda_read for run reports.');
      const relative=relativeProjectPath(p,args.file_path),offset=args.offset??1,limit=args.limit??200;
      if(offset<1||limit<1||limit>2000)throw Error('Invalid line range');
      const r=p.read({path:relative,limit:60000}),lines=r.text.split(/\r?\n/);
      return {...r,text:lines.slice(offset-1,offset-1+limit).join('\n'),lineOffset:offset,truncated:r.nextOffset!==null||lines.length>offset-1+limit};
    }},
    {name:'glob',description:'Find files by glob pattern inside this session’s project; caches, credentials and other sessions are excluded.',parameters:{pattern:{type:'string',required:true},path:{type:'string'}},run:args=>{
      const p=project(),start=relativeProjectPath(p,args.path||''),found=[],pending=[start];let visited=0,listingTruncated=false;
      if(args.pattern.length>300||path.isAbsolute(args.pattern)||args.pattern.split(/[\\/]/).includes('..'))throw Error('Invalid project glob');
      while(pending.length && visited<5000 && found.length<200){
        const dir=pending.shift(), listing=p.list({path:dir});
        listingTruncated ||= !!listing.truncated;
        for(const entry of listing.entries){
          if(visited>=5000 || found.length>=200)break;
          visited++;
          const rel=path.join(dir,entry.name);
          if(entry.directory)pending.push(rel);
          else if(path.matchesGlob(path.relative(start||'.',rel).split(path.sep).join('/'),args.pattern))found.push(rel.split(path.sep).join('/'));
        }
      }
      return {files:found,truncated:listingTruncated||pending.length>0||visited>=5000||found.length>=200,scope:'current-project'};
    }},
    {name:'grep',description:'Search literal text in the project. Use project_search for the same scoped search.',parameters:{pattern:{type:'string',required:true},path:{type:'string'}},run:args=>project().search({query:args.pattern,path:relativeProjectPath(project(),args.path||'')})},
  ];
}
export function installScopedFiles(ctx,store){
  if(typeof ctx.on!=='function')return;
  store.fileAliasAgents=new WeakSet();
  ctx.on('agent/created',({agent})=>{
    if(isAnalyst(agent)||store.fileAliasAgents.has(agent))return;
    const session=store.forExec({agent}),scope=createScope(ctx,agent);
    const benchmark=()=>{
      try{
        const task=session.task();
        if(task?.requirementsStatus==='confirmed'){
          // A missing or stale digest does not grant access to additional host files.
          return task.definition?.benchmark?.kind==='local-snapshot';
        }
        const root = session.projectOrThrow().root;
        return ['chipgo-evaluation-input.json','chipmind-evaluation-input.json'].some(name =>
          !!fs.lstatSync(path.join(root,name),{throwIfNoEntry:false}));
      }
      catch{return true;}
    };
    // DSH mounts its file tools in an ancestor of the agent, outside the global view.
    const inheritedTools = new Map(hidden.map(name => [name, ctx.tools.get(name, agent)]));
    const deny=hidden.filter(name=>name!=='run_code' && inheritedTools.get(name));
    if(deny.length)scope.ctx.tools.restrict({deny});
    for (const {run, ...definition} of fileAliases(session)) {
      const argument = Object.hasOwn(filePathArguments, definition.name) ? filePathArguments[definition.name] : null;
      const nativeReader = argument && inheritedTools.get(definition.name);
      scope.ctx.tools.register(defineTool({
        ...definition,
        description: nativeReader && !benchmark() ? definition.description +
          ' Full access permits explicit external paths except the protected ChipGO source tree.' : definition.description,
        isConcurrencySafe: true,
        output: {schema:{type:'json'}, render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
        execute: async (args, exec) => {
          if (nativeReader && !benchmark() && externalAbsolutePath(session.projectOrThrow(), args[argument]) &&
              ctx.get('permissionPresets')?.current(exec.agent.session) === 'danger-full-access') {
            assertOutsideSource(args[argument], store.protectedRoots);
            return nativeReader.execute(args, exec);
          }
          return run(args);
        },
      }));
    }
    store.fileAliasAgents.add(agent);
    // Both host reload and agent disposal own cleanup; the scope disposer is idempotent.
    agent.ctx?.effect?.(()=>()=>scope.dispose());
  });
}
