// Relocate mutable application metadata only. Never rewrite run evidence or task versions.
const fs=require('node:fs'),path=require('node:path'),C=require('./core');
function relocated(folder,workspace){
 if(typeof folder!=='string')return folder;
 const absolute=path.resolve(folder),old=path.join(workspace,'demo');
 if(absolute!==old&&!absolute.startsWith(old+path.sep))return folder;
 const relative=path.relative(old,absolute),parts=relative.split(path.sep);
 if(parts[0]==='benchmarks')return folder;
 const target=path.join(workspace,'desktop/eda',relative);
 return !fs.existsSync(absolute)&&fs.existsSync(target)?target:folder;
}
function migrateLayout(store,workspace){
 let changed=false;
 const update=(obj,field)=>{const before=obj[field],after=relocated(before,workspace);if(before!==after){obj[field]=after;obj.pathMigrations=[...(obj.pathMigrations||[]),{at:new Date().toISOString(),field,from:before,to:after,release:'0.10.1'}];changed=true;return true;}return false;};
 for(const project of store.data.projects)update(project,'folder');
 for(const session of store.data.sessions){
  update(session,'localFolder');update(session,'workFolder');
  const file=path.join(store.root,'sessions',session.id,'task/task.json'),task=C.json(file);
  if(task&&update(task,'sourceFolder'))C.atomic(file,task);
 }
 if(changed)store.save();return changed;
}
module.exports={relocated,migrateLayout};
