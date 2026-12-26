const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
test('command evidence survives turn changes, accepts returned IDs and stays in this session',async()=>{
 const {commandEvidence}=await import('../../engine/runner/evidence.mjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-evidence-'));
 try {
  const old=path.join(root,'turn-1'),now=path.join(root,'turn-2');fs.mkdirSync(old);fs.mkdirSync(now);
  const name='command-12345678-abcd.log', file=path.join(old,name);fs.writeFileSync(file,'rc=1');
  assert.equal(commandEvidence(now,name),fs.realpathSync(file));
  assert.equal(commandEvidence(now,'12345678-abcd.log'),fs.realpathSync(file));
  assert.throws(()=>commandEvidence(now,'../turn-1/'+name),/Use command:command-ID/);
  assert.throws(()=>commandEvidence(now,'deadbeef.log'),/missing in this session/);
  fs.writeFileSync(path.join(now,name),'different');assert.throws(()=>commandEvidence(now,name),/Ambiguous/);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
