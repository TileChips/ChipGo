import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {resolveDesignPaths} from '../../runner/design-paths.mjs';
import cases from '../../chipgo_engine/tests/fixtures/tcl-preflight.json' with {type:'json'};

test('Tcl admission checks literal commands in the resolved config directory and preserves registered scripts', t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-tcl-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const config=path.join(root,'source','config.json');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(path.join(root,'edit.tcl'),'puts fallback');
  const file=path.join(root,'source','edit.tcl');
  const resolve=(PDK,options)=>resolveDesignPaths(root,config,{PDK,POST_PDN_TCL:'dir::edit.tcl'},options);
  for(const [body,error,pdk] of cases){
    fs.writeFileSync(file,body);
    if(error)assert.throws(()=>resolve(pdk),new RegExp('TCL_PREFLIGHT: POST_PDN_TCL.*'+error),body);
    else assert.equal(resolve(pdk).config.POST_PDN_TCL,'dir::source/edit.tcl',body);
  }
  fs.writeFileSync(file,'dbGet top.name');
  assert.equal(resolve('custom',{registered:true}).files.get('source/edit.tcl'),file);
});
