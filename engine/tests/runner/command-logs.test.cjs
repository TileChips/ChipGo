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

test('report identifiers and command logs belong to results, separate from planning', async () => {
  const results = await import('@chipgo/runner/results');
  const planning = await import('@chipgo/runner/planning');
  assert.equal(typeof results.resolveCommandLog, 'function');
  assert.equal(typeof results.implementationResults, 'function');
  assert.equal(typeof planning.implementationPlan, 'function');
  assert.equal(results.implementationPlan, undefined);
  assert.equal(planning.reportIndex, undefined);
  assert.deepEqual(results.artifactReference('test.log'), {
    evidenceId: 'ev1-' + Buffer.from('[null,"test.log"]').toString('base64url'),
    path: 'test.log',
  });
});

test('command tails keep tool JSON separate from LF and CRLF runner records', async () => {
  const {commandTail} = await import('../../runner/command-outcome.mjs');
  const result = {text: '中文 PDF\nEDA_RESOURCES=inline text'};
  const json = JSON.stringify(result);
  for (const eol of ['\n', '\r\n']) {
    for (const toolEol of ['\n', '\r\n']) {
      const raw = 'launcher' + eol + 'EDA_COMMAND_PID=87' + eol +
        'EDA_RESOURCES={"cpus":2}' + eol + json + toolEol +
        'EDA_CONTAINER_STATE={"exitCode":0}' + eol;
      assert.equal(commandTail(raw), json + toolEol);
      assert.deepEqual(JSON.parse(commandTail(raw)), result);
    }
    const diagnostics = 'note: EDA_RESOURCES=real text' + eol + 'EDA_CONTAINER_STATE=partial';
    assert.equal(commandTail(diagnostics), diagnostics);
  }
});
