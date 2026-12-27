const {readFileWithin} = require('../../engine/runner/file-bytes.cjs');
const {exclusion} = require('../../engine/runner/input-policy.cjs');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
class SkillLibrary{
  constructor(root){this.root=path.resolve(root);fs.mkdirSync(this.root,{recursive:true});}
  installBundled(folder,{restore=false}={}){
    const receipt=path.join(this.root,'bundled.json');let installed={};try{installed=JSON.parse(fs.readFileSync(receipt));}catch{}
    for(const e of fs.readdirSync(folder,{withFileTypes:true}).filter(e=>e.isDirectory())){
      const source=path.join(folder,e.name),version=hash(fs.readFileSync(path.join(source,'SKILL.md'))),prior=installed[e.name],exists=prior&&this.list().some(s=>s.id===prior.id);
      if(prior&&!exists&&!restore)continue; // Respect a user's deliberate removal across restarts/upgrades.
      if(prior?.version===version&&exists)continue;
      const skill=this.import(source);installed[e.name]={id:skill.id,version};if(exists&&prior.id!==skill.id)this.remove(prior.id);
    }
    const temp=receipt+'.tmp';fs.writeFileSync(temp,JSON.stringify(installed));fs.renameSync(temp,receipt);return this.list();
  }
  list(){return fs.readdirSync(this.root).filter(n=>/^skill-[a-f0-9-]+$/.test(n)).flatMap(id=>{try{const m=JSON.parse(fs.readFileSync(path.join(this.root,id,'manifest.json')));return [{id,name:m.name,description:m.description,files:m.files,imported:m.imported}];}catch{return [];}});}
  import(folder){
    folder=fs.realpathSync(folder);let bytes=0;const files=Object.create(null);
    let count=0;
    const walk=(dir,rel='')=>{
      for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
        const name=path.posix.join(rel,entry.name),file=path.join(dir,entry.name);
        if(entry.isSymbolicLink())throw Error('Skills cannot contain symlinks');
        if(exclusion(entry.name))throw Error('Remove credentials and dependency directories from the skill: '+name);
        if(entry.isDirectory()){walk(file,name);continue;}
        if(!entry.isFile())throw Error('Skill contains a non-regular file');
        if(count>=200)throw Error('Skill limit is 8 MB and 200 files');
        const content=readFileWithin(file,8*1024*1024-bytes);
        if(!content)throw Error('Skill limit is 8 MB and 200 files');
        bytes+=content.length;
        files[name]=content;
        count++;
      }
    };
    walk(folder);
    if(!files['SKILL.md'])throw Error('The folder must contain SKILL.md');const text=files['SKILL.md'].toString('utf8');if(text.includes('\0')||files['SKILL.md'].length>60000)throw Error('SKILL.md must be text up to 60 KB');
    const name=(text.match(/^name:\s*["']?([^\r\n"']+)/m)?.[1]||path.basename(folder)).slice(0,100),description=(text.match(/^description:\s*["']?([^\r\n"']+)/m)?.[1]||'User-imported skill').slice(0,500);
    const hashes=Object.fromEntries(Object.entries(files).map(([r,b])=>[r,hash(b)]));const same=this.list().find(s=>JSON.stringify(s.files)===JSON.stringify(hashes));if(same)return same;
    const id='skill-'+crypto.randomUUID(),dir=path.join(this.root,id);fs.mkdirSync(dir);
    try{for(const [r,b]of Object.entries(files)){const p=path.join(dir,'content',r);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,b);}const m={id,name,description,files:hashes,imported:new Date().toISOString()};fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(m));return m;}catch(e){fs.rmSync(dir,{recursive:true,force:true});throw e;}
  }
  read(id,file='SKILL.md'){
    const s=this.list().find(s=>s.id===id);if(!s||!Object.hasOwn(s.files,file))throw Error('Skill or resource missing');const root=path.join(this.root,id,'content'),p=path.resolve(root,file);if(!p.startsWith(root+path.sep)||path.isAbsolute(file))throw Error('Invalid skill resource path');for(let part=p;part!==root;part=path.dirname(part))if(fs.lstatSync(part).isSymbolicLink())throw Error('Skill resources cannot traverse symlinks');const b=fs.readFileSync(p);if(hash(b)!==s.files[file])throw Error('Skill modified externally. Import it again.');if(b.length>60000||b.includes(0))throw Error('Resource cannot be read as text');return {id,name:s.name,file,sha256:s.files[file],text:b.toString('utf8'),resources:Object.keys(s.files)};
  }
  remove(id){if(!this.list().some(s=>s.id===id))throw Error('Skill not found');fs.rmSync(path.join(this.root,id),{recursive:true,force:true});}
}
module.exports={SkillLibrary};
