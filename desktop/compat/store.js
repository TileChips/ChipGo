const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');
// Project/session metadata is separate from immutable EDA run evidence.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const C=require('./core');
const ID=/^[a-zA-Z0-9_-]{1,80}$/;
const {exclusion} = require('../../engine/runner/input-policy.cjs');
const {readFileWithin} = require('../../engine/runner/file-bytes.cjs');
const stamp=()=>new Date().toISOString();
function title(value){if(typeof value!=='string'||!value.trim()||value.length>100)throw Error('Name must contain 1–100 characters');return value.trim();}
class StudioStore {
  constructor(root){this.root=root;this.file=path.join(root,'studio.json');this.data=C.json(this.file,{schema:1,projects:[],sessions:[]});}
  save(){C.atomic(this.file,this.data);}
  project(id){const p=this.data.projects.find(p=>p.id===id&&!p.deletedAt);if(!p)throw Error('Project not found');return p;}
  session(id){if(!ID.test(id))throw Error('Invalid session ID');const s=this.data.sessions.find(s=>s.id===id&&!s.deletedAt);if(!s)throw Error('Session not found');return s;}
  sessionDir(id){this.session(id);const p=path.join(this.root,'sessions',id);fs.mkdirSync(p,{recursive:true});return p;}
  snapshot(){return {projects:this.data.projects.filter(p=>!p.deletedAt),sessions:this.data.sessions.filter(s=>!s.deletedAt).sort((a,b)=>b.updated.localeCompare(a.updated))};}
  projectForFolder(folder){const resolved=fs.realpathSync(folder);return this.data.projects.find(p=>p.folder.toLowerCase()===resolved.toLowerCase());}
  addProject(folder,name){const resolved=fs.realpathSync(folder);if(!fs.statSync(resolved).isDirectory())throw Error('Select a folder');const existing=this.projectForFolder(resolved);if(existing){if(existing.deletedAt)this.reopenProject(existing.id);existing.hidden=false;this.save();return existing;}const p={id:'p-'+crypto.randomUUID(),name:title(name||path.basename(resolved)),folder:resolved,created:stamp(),hidden:false};this.data.projects.push(p);this.save();return p;}
  mutate(operation){const before=structuredClone(this.data);try{const result=operation();this.save();return result;}catch(e){this.data=before;throw e;}}
  deleteSession(id){const s=this.session(id);return this.mutate(()=>{s.deletedAt=stamp();delete s.deletedWithProject;return {id};});}
  deleteProject(id,deleteSessions=false){const p=this.project(id);return this.mutate(()=>{p.deletedAt=stamp();for(const s of this.data.sessions.filter(s=>s.projectId===id&&!s.deletedAt)){if(deleteSessions){s.deletedAt=p.deletedAt;s.deletedWithProject=id;}else{s.projectId=null;s.removedProjectId=id;s.localFolder=p.folder;}}return {id};});}
  deleted(){return {projects:this.data.projects.filter(p=>p.deletedAt),sessions:this.data.sessions.filter(s=>s.deletedAt)};}
  restoreSession(id){if(!ID.test(id))throw Error('Invalid session ID');const s=this.data.sessions.find(s=>s.id===id&&s.deletedAt);if(!s)throw Error('Deleted conversation not found');return this.mutate(()=>{delete s.deletedAt;delete s.deletedWithProject;if(s.projectId&&!this.data.projects.some(p=>p.id===s.projectId&&!p.deletedAt)){s.removedProjectId=s.projectId;s.localFolder=this.data.projects.find(p=>p.id===s.projectId)?.folder;s.projectId=null;}s.updated=stamp();return s;});}
  restoreProject(id){const p=this.data.projects.find(p=>p.id===id&&p.deletedAt);if(!p)throw Error('Deleted project not found');return this.mutate(()=>{delete p.deletedAt;p.hidden=false;for(const s of this.data.sessions){if(s.deletedWithProject===id){delete s.deletedAt;delete s.deletedWithProject;s.updated=stamp();}if(s.removedProjectId===id&&!s.projectId&&!s.deletedAt){s.projectId=id;delete s.removedProjectId;delete s.localFolder;}}return p;});}
  // Re-adding a folder reopens a soft-deleted project, but deliberately keeps
  // the conversations the user chose to delete together with it deleted. Only
  // conversations that were merely detached (removedProjectId) are reattached.
  reopenProject(id){const p=this.data.projects.find(p=>p.id===id&&p.deletedAt);if(!p)throw Error('Deleted project not found');return this.mutate(()=>{delete p.deletedAt;p.hidden=false;for(const s of this.data.sessions){if(s.deletedWithProject===id)continue;if(s.removedProjectId===id&&!s.projectId&&!s.deletedAt){s.projectId=id;delete s.removedProjectId;delete s.localFolder;}}return p;});}
  updateProject(id,patch){const p=this.project(id);if(patch.name!==undefined)p.name=title(patch.name);if(patch.hidden!==undefined)p.hidden=!!patch.hidden;this.save();return p;}
  createSession(projectId,options={}){if(projectId)this.project(projectId);const s={id:'s-'+crypto.randomUUID(),projectId:projectId||null,title:title(options.title||'New conversation'),created:stamp(),updated:stamp(),archived:false,pinned:false,runIds:[]};this.data.sessions.push(s);this.save();return s;}
  updateSession(id,patch){const s=this.session(id);if(patch.access!==undefined){if(!['read-only','confirm','workspace','workspace-write','full-access','auto-review'].includes(patch.access))throw Error('Invalid access level');s.access=patch.access;}if(patch.skillId!==undefined){if(patch.skillId!==null&&!/^skill-[a-f0-9-]+$/.test(patch.skillId))throw Error('Invalid skill ID');s.skillId=patch.skillId;}if(patch.title!==undefined){s.title=title(patch.title);s.titleSource='manual';s.titleRevision=(s.titleRevision||0)+1;}if(patch.projectId!==undefined){if(patch.projectId)this.project(patch.projectId);s.projectId=patch.projectId||null;delete s.removedProjectId;delete s.localFolder;}for(const k of ['pinned','archived'])if(patch[k]!==undefined)s[k]=!!patch[k];s.updated=stamp();this.save();return s;}
  attachRun(id,runId){if(!C.TAG.test(runId))throw Error('Invalid run tag');const s=this.session(id);if(!s.runIds.includes(runId))s.runIds.push(runId);s.updated=stamp();this.save();return s;}
  messages(id){return C.json(path.join(this.sessionDir(id),'messages.json'),[]);}
  appendMessage(id,message){const messages=this.messages(id);messages.push({...message,at:message.at||stamp()});C.atomic(path.join(this.sessionDir(id),'messages.json'),messages);const s=this.session(id);s.updated=stamp();if(messages.length===1&&message.role==='user'&&s.title==='New conversation'&&s.titleSource!=='manual'){s.title=message.content.replace(/\s+/g,' ').slice(0,48)||s.title;s.titleSource='pending';}this.save();}
  saveDraft(id,value){if(typeof value!=='string'||value.length>12000)throw Error('Draft too long');C.atomic(path.join(this.sessionDir(id),'draft.json'),{text:value});}
  draft(id){return C.json(path.join(this.sessionDir(id),'draft.json'),{text:''}).text;}
  attachments(id){return C.json(path.join(this.sessionDir(id),'attachments.json'),[]);}
  addSnapshot(id,{name,data,reference}){
    if(this.session(id).archived)throw Error('Restore the conversation first');
    const items=this.attachments(id);if(data.length>25*1024*1024)throw Error('Conversation snapshot exceeds 25 MB. Select a smaller conversation.');if(items.filter(a=>a.pending).length>=24)throw Error('Attach up to 24 files at a time');
    const uid=crypto.randomUUID(),stored=uid+'.json',base=path.join(this.sessionDir(id),'attachments');fs.mkdirSync(base,{recursive:true});fs.writeFileSync(path.join(base,stored),data);
    items.push({id:uid,name,stored,source:path.join(base,stored),sha256:C.sha(path.join(base,stored)),bytes:data.length,pending:true,reference,at:stamp()});C.atomic(path.join(this.sessionDir(id),'attachments.json'),items);return items;
  }
  addAttachments(id,paths){
    const s=this.session(id);if(s.archived)throw Error('Restore the conversation first');
    const items=this.attachments(id),base=path.join(this.sessionDir(id),'attachments');fs.mkdirSync(base,{recursive:true});
    if(items.filter(a=>a.pending).length+paths.length>24)throw Error('Attach up to 24 files at a time');
    const maxBytes=25*1024*1024;
    const selected=paths.map(source=>{
      const real=fs.realpathSync.native(source);
      const name=path.basename(source);
      if (exclusion(name) || [path.resolve(source),real].some(candidate =>
          candidate.split(path.sep).some(part=>exclusion(part)==='credentials'))) {
        throw Error('Credential files cannot be attached');
      }
      const stat=fs.statSync(real);
      if (!stat.isFile() || stat.size>maxBytes) throw Error('Choose a regular file up to 25 MB');
      return {source,real,name};
    });
    const created=[];
    try {
      for (const {source,real,name} of selected) {
        const bytes=readFileWithin(real,maxBytes);
        if (!bytes) throw Error('Choose a regular file up to 25 MB');
        const hash=crypto.createHash('sha256').update(bytes).digest('hex');
        const existing=items.find(item=>item.sha256===hash && item.name===name);
        if (existing) { existing.pending=true; continue; }
        const uid=crypto.randomUUID(),stored=uid+path.extname(name),target=path.join(base,stored);
        const fd=fs.openSync(target,'wx',0o600);
        created.push(target);
        try { fs.writeFileSync(fd,bytes); } finally { fs.closeSync(fd); }
        if (C.sha(target)!==hash) throw Error('Attachment copy failed verification');
        items.push({id:uid,name,stored,source,sha256:hash,bytes:bytes.length,pending:true,at:stamp()});
      }
      C.atomic(path.join(this.sessionDir(id),'attachments.json'),items);
      return items;
    } catch(error) {
      for (const target of created) fs.rmSync(target,{force:true});
      throw error;
    }
  }
  pendingAttachments(id,ids){const items=this.attachments(id);if(!Array.isArray(ids)||ids.some(v=>!items.some(a=>a.id===v)))throw Error('Attachment not found');for(const a of items)a.pending=ids.includes(a.id);C.atomic(path.join(this.sessionDir(id),'attachments.json'),items);return items;}
  consumeAttachments(id){const items=this.attachments(id);for(const a of items){if(a.pending)a.used=true;a.pending=false;}C.atomic(path.join(this.sessionDir(id),'attachments.json'),items);}
  fork(id){const suffix=' · Fork';const source=this.session(id);const s=this.createSession(source.projectId,{title:source.title.slice(0,100-suffix.length)+suffix,benchmark:source.benchmark});s.parentId=id;s.access=source.access||'workspace';s.skillId=source.skillId||null;s.runIds=[...source.runIds];if(source.localFolder){s.localFolder=source.localFolder;s.removedProjectId=source.removedProjectId;}C.atomic(path.join(this.sessionDir(s.id),'messages.json'),this.messages(id));s.inheritedMessages=this.messages(id).length;const sourceFiles=path.join(this.sessionDir(id),'attachments');if(fs.existsSync(sourceFiles))fs.cpSync(sourceFiles,path.join(this.sessionDir(s.id),'attachments'),{recursive:true});C.atomic(path.join(this.sessionDir(s.id),'attachments.json'),this.attachments(id).map(a=>({...a,pending:false})));const trace=path.join(this.sessionDir(id),'trajectory.jsonl');if(fs.existsSync(trace))fs.copyFileSync(trace,path.join(this.sessionDir(s.id),'trajectory.jsonl'));const oldTask=path.join(this.sessionDir(id),'task'),newTask=path.join(this.sessionDir(s.id),'task');if(fs.existsSync(path.join(oldTask,'task.json'))){fs.cpSync(oldTask,newTask,{recursive:true});const rebase=v=>typeof v==='string'&&v.startsWith(oldTask+path.sep)?newTask+v.slice(oldTask.length):Array.isArray(v)?v.map(rebase):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,rebase(x)])):v;const walk=p=>{for(const e of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,e.name);if(e.isDirectory()){if(e.name==='versions')walk(f);else if(/^v\d+$/.test(e.name))walk(f);}else if(['task.json','definition.json'].includes(e.name))C.atomic(f,rebase(C.json(f)));}};walk(newTask);s.workFolder=C.json(path.join(newTask,'task.json')).workFolder;}this.save();return s;}
  importRuns(projectId,runs,explicit=false){let count=0;if(this.data.historyPurgedAt&&!explicit)return 0;for(const run of runs){if(this.data.sessions.some(s=>s.runIds.includes(run.id)))continue;const s=this.createSession(projectId,{title:run.title,benchmark:run.benchmark});s.runIds=[run.id];s.imported=true;s.archived=run.archived;s.created=run.created;s.updated=run.created;const oldChat=C.json(path.join(this.project(projectId).folder,`${EDA_RUNTIME_RELATIVE}/runs`,run.id,'desktop-chat.json'),[]);if(oldChat.length)C.atomic(path.join(this.sessionDir(s.id),'messages.json'),oldChat);const trace=path.join(this.project(projectId).folder,`${EDA_RUNTIME_RELATIVE}/runs`,run.id,'harness-trajectory.jsonl');if(fs.existsSync(trace))fs.copyFileSync(trace,path.join(this.sessionDir(s.id),'trajectory.jsonl'));count++;}this.save();return count;}
}
module.exports={StudioStore,ID};
