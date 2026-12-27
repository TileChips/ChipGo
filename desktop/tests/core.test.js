const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const C=require('../compat/core');
test('classic evidence selects attempt 100 over 99',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-attempt-order-'));
  try {for(const n of [99,100]){const dir=path.join(root,'attempt-'+n);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'verdict.json'),JSON.stringify({passed:n===99}));}
    assert.equal(C.detail(root).verdict.passed,false);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('atomic save retries a transient Windows replacement lock without losing the old snapshot',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-save-')),p=path.join(root,'studio.json'),rename=fs.renameSync;C.atomic(p,{old:true});let attempts=0;
  try{fs.renameSync=(a,b)=>{if(b===p&&attempts++<2){assert.deepEqual(JSON.parse(fs.readFileSync(p)),{old:true});throw Object.assign(Error('locked'),{code:'EPERM'});}return rename(a,b);};C.atomic(p,{new:true});assert.equal(attempts,3);assert.deepEqual(JSON.parse(fs.readFileSync(p)),{new:true});assert.deepEqual(fs.readdirSync(root),['studio.json']);}finally{fs.renameSync=rename;fs.rmSync(root,{recursive:true});}
});
test('atomic save retains the old snapshot and cleans its temporary file on a permanent failure',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-save-')),p=path.join(root,'studio.json'),rename=fs.renameSync;C.atomic(p,{old:true});
  try{fs.renameSync=()=>{throw Object.assign(Error('disk failure'),{code:'EIO'});};assert.throws(()=>C.atomic(p,{new:true}),/disk failure/);assert.deepEqual(JSON.parse(fs.readFileSync(p)),{old:true});assert.deepEqual(fs.readdirSync(root),['studio.json']);}finally{fs.renameSync=rename;fs.rmSync(root,{recursive:true});}
});
test('path confinement rejects traversal and absolute paths',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-test-'));fs.writeFileSync(path.join(root,'a.log'),'ok');assert.equal(C.readFile(root,'a.log').text,'ok');assert.throws(()=>C.readFile(root,'../secret.env'));assert.throws(()=>C.readFile(root,path.resolve(root,'a.log')));assert.throws(()=>C.readFile(root,'missing.log'));fs.rmSync(root,{recursive:true});});
test('provider validation enforces HTTPS and separates credentials',()=>{assert.throws(()=>C.validateProvider({endpoint:'http://api.example.com/chat/completions',model:'x'}));assert.throws(()=>C.validateProvider({endpoint:'https://key:secret@example.com/chat/completions',model:'x'}));assert.throws(()=>C.validateProvider({endpoint:'https://example.com/chat/completions?k=secret',model:'x'}));assert.equal(C.validateProvider({endpoint:'https://api.deepseek.com/chat/completions',model:'deepseek-flash'}).model,'deepseek-flash');});
test('nonfinite report tokens stay nonnumeric without corrupting quoted text',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-json-'));const p=path.join(root,'metrics.json');fs.writeFileSync(p,'{"slack":Infinity,"negative":-Infinity,"nan":NaN,"label":"Infinity NaN"}');const d=C.json(p);assert.equal(d.slack,'Infinity');assert.equal(d.negative,'-Infinity');assert.equal(d.nan,'NaN');assert.equal(d.label,'Infinity NaN');fs.rmSync(root,{recursive:true});});
test('run budgets accept arbitrary project work but reject invalid bounds',()=>{const s={attempts:2,timeout:1800};assert.deepEqual(C.validateBudget(s),s);for(const bad of [{timeout:99999},{attempts:1.5}])assert.throws(()=>C.validateBudget({...s,...bad}));assert.deepEqual(C.validateBudget({...s,maxCalls:1}),s);assert.equal(C.comparison,undefined);});

test('legacy evidence applies the same electrical acceptance rule as the Agent', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-legacy-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'attempt-01'));
  fs.writeFileSync(path.join(dir,'attempt-01','verdict.json'),JSON.stringify({
    acceptance_schema:2,result_status:'PASS',passed:true,electrical_pass:false,
  }));
  assert.equal(C.brief(dir).state, 'failed');
});
