
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ProjectTools,confined} from '../../runner/project.mjs';

function fixture(t) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'project-page-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'root');
  fs.mkdirSync(root);
  return {root,tools:new ProjectTools({projectFolder:root})};
}

test('absolute project inputs normalize within the project, never through a sibling, dependency or link',t=>{
  const {root,tools}=fixture(t);
  const child=path.join(root,'inputs');
  fs.mkdirSync(child);
  assert.equal(confined(root,root),root);
  assert.equal(confined(root,child),confined(root,'inputs'));
  assert.equal(tools.list({path:root}).entries[0].name,'inputs');
  assert.throws(()=>confined(root,root+'2',true),/outside/);
  assert.throws(()=>confined(root,path.join(root,'node_modules','dep'),true),/restricted/);
  fs.symlinkSync(path.dirname(root),path.join(root,'link'),'junction');
  assert.throws(()=>confined(root,path.join(root,'link','out'),true),/symlink/);
});

test('large UTF-8 text has bounded indexed pages, stable digest, invalidation and binary checks',t=>{
  const {root,tools}=fixture(t);
  const file=path.join(root,'input.txt');
  const text='x'.repeat(128*1024-1)+'界'+'a'.repeat(8*1024*1024)+'末尾';
  fs.writeFileSync(file,text);
  for(const offset of [0,128*1024-1,128*1024,8*1024*1024,text.length-2,text.length+1]){
    const page=tools.read({path:file,offset,limit:9});
    assert.equal(page.text,text.slice(offset,offset+9));
    assert.equal(page.nextOffset,offset+9<text.length?offset+9:null);
    assert.equal(page.totalCharacters,text.length);
    assert.equal(page.sha256,createHash('sha256').update(text).digest('hex'));
  }
  assert.throws(()=>tools.read({path:file,limit:60001}),/range/);
  fs.appendFileSync(file,'!');
  assert.equal(tools.read({path:file,offset:text.length}).text,'!');
  fs.appendFileSync(file,Buffer.from([0]));
  assert.throws(()=>tools.read({path:file}),/Binary/);
});
