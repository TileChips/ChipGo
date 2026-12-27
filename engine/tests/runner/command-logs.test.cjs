const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
test('command evidence survives turn changes, accepts returned IDs and stays in this session',async()=>{
 const {resolveCommandLog}=await import('../../runner/command-logs.mjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-evidence-'));
 try {
  const old=path.join(root,'turn-1'),now=path.join(root,'turn-2');fs.mkdirSync(old);fs.mkdirSync(now);
  const name='command-12345678-abcd.log', file=path.join(old,name);fs.writeFileSync(file,'rc=1');
  assert.equal(resolveCommandLog(now,name),fs.realpathSync(file));
  assert.equal(resolveCommandLog(now,'12345678-abcd.log'),fs.realpathSync(file));
  assert.throws(()=>resolveCommandLog(now,'../turn-1/'+name),/Use command:command-ID/);
  assert.throws(()=>resolveCommandLog(now,'deadbeef.log'),/missing in this session/);
  fs.writeFileSync(path.join(now,name),'different');assert.throws(()=>resolveCommandLog(now,name),/Ambiguous/);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('legacy runner imports preserve report IDs, plans and command log resolution', async () => {
  const legacy = await import('@chipgo/runner/evidence');
  const results = await import('@chipgo/runner/results');
  const planning = await import('@chipgo/runner/planning');
  assert.equal(legacy.commandEvidence, results.resolveCommandLog);
  assert.equal(legacy.singleImplementationEvidence, results.implementationResults);
  assert.equal(legacy.implementationPlan, planning.implementationPlan);
  assert.equal(results.implementationPlan, undefined);
  assert.equal(planning.reportIndex, undefined);
  assert.deepEqual(legacy.evidenceReference('test.log'), {
    evidenceId: 'ev1-' + Buffer.from('[null,"test.log"]').toString('base64url'),
    path: 'test.log',
  });
});
