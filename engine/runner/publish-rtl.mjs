import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {confined,digest} from './project.mjs';

// Replace only files previously published by this task and still at the last
// published hash. Existing user files and user edits remain conflicts.
export function publishNewRtl(task, design, admitted, ledger = {}) {
  const project=fs.realpathSync(task.sourceFolder), work=fs.realpathSync(task.workFolder);
  const configBase=design.config ? path.relative(work,path.dirname(confined(work,design.config))) : '';
  const managed = ledger.project === project ? {...ledger.hashes} : {};
  const published=[], updated=[], conflicts=[];
  for (const [relative,hash] of Object.entries(admitted.source_hashes)) {
    if (!/\.(?:v|sv|vh|svh)$/i.test(relative)) continue;
    const local=path.posix.join(configBase.replaceAll('\\','/'),relative);
    if (local===design.testbench?.replaceAll('\\','/') || local==='..'||local.startsWith('../')) continue;
    const target=path.join(project,local);
    let temporary;
    try {
      let folder=project;
      for (const segment of path.posix.dirname(local).split('/').filter(s=>s!=='.')) {
        folder=path.join(folder,segment);
        try {fs.mkdirSync(folder);} catch(error) {if(error.code!=='EEXIST')throw error;}
        if (fs.lstatSync(folder).isSymbolicLink() || fs.realpathSync(folder)!==folder) throw Error('Linked project directory');
      }
      const existing = fs.lstatSync(target, {throwIfNoEntry:false});
      if (existing) {
        const current = existing.isFile() ? digest(target) : null;
        if (current === hash) continue;
        if (!current || managed[local] !== current) {
          conflicts.push({path:local,reason:'existing-project-input'});
          continue;
        }
      } else if (task.sourceHashes?.[local] || managed[local]) {
        conflicts.push({path:local,reason:'removed-project-input'});
        continue;
      }
      const source=confined(admitted.dir,relative);
      temporary=path.join(folder,'.rtl-'+crypto.randomUUID()+'.tmp');
      fs.copyFileSync(source,temporary,fs.constants.COPYFILE_EXCL);
      if (digest(temporary)!==hash) throw Error('Admitted RTL hash changed');
      if (existing) {
        const latest = fs.lstatSync(target, {throwIfNoEntry:false});
        if (!latest?.isFile() || digest(target) !== managed[local]) {
          conflicts.push({path:local,reason:'project-input-changed'});
          continue;
        }
        fs.renameSync(temporary,target);
        updated.push(local);
      } else {
        fs.linkSync(temporary,target);
        published.push(local);
      }
      managed[local] = hash;
    } catch(error) {
      conflicts.push({path:local,reason:error.code??error.message});
    } finally {
      if(temporary) fs.rmSync(temporary,{force:true});
    }
  }
  return {published,updated,conflicts,ledger:{project,hashes:managed}};
}
