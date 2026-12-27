const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const reader=require('../../shared/file-document.cjs');

test('indexes a large physical log, reads its final lines and searches beyond the former size limit', async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-reader-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const file=path.join(folder,'openroad.log');
  const line='Ordinary placement iteration '.padEnd(127,'_')+'\n';
  const block=line.repeat(8192);
  const fd=fs.openSync(file,'w');
  try{
    for(let i=0;i<105;i++)fs.writeSync(fd,block);
    fs.writeSync(fd,'Warning [Synth 8-327] route issue\r\nERROR: end-of-log');
  }finally{fs.closeSync(fd);}
  const count=105*8192, meta=await reader.readFileDocument(file,{mode:'document'});
  assert.equal(meta.total,count+2);
  assert.equal(meta.truncated,false);
  assert.deepEqual(meta.groups,[{id:'Synth 8-327',line:count+1,severity:'warning',count:1}]);
  const tail=await reader.readFileDocument(file,{mode:'lines',offset:count,limit:4});
  assert.deepEqual(tail.rows.map(row=>[row.line,row.text]),[[count+1,'Warning [Synth 8-327] route issue'],[count+2,'ERROR: end-of-log']]);
  const matches=await reader.readFileDocument(file,{mode:'search',query:'end-of-[a-z]+',regex:true,caseSensitive:true,wholeWord:true});
  assert.equal(matches.occurrences,1);
  assert.deepEqual(matches.marks,[{line:count+2,count:1,index:0,positions:[[7,10]]}]);
  fs.appendFileSync(file,'\nUpdated tail');
  assert.notEqual((await reader.readFileDocument(file,{mode:'watch'})).revision,meta.revision);
  assert.equal((await reader.readFileDocument(file,{mode:'document'})).total,count+3);
});

test('review applies only a selected hunk to a work copy and detects later changes',async t=>{
  const {reviewProjectFile}=await import('../src/file-review.mjs');
  const {ProjectTools,digest}=await import('../../../../engine/runner/project.mjs');
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-review-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const traceDir=path.join(folder,'trace'),work=path.join(folder,'work'),source=path.join(folder,'origin'),taskDir=path.join(folder,'task');
  for(const dir of [traceDir,work,source,taskDir])fs.mkdirSync(dir);
  const original='module top;\nwire a;\nwire shared;\nwire b;\nendmodule\n';
  const changed='module top;\nlogic a;\nwire shared;\nlogic b;\nendmodule\n';
  const file='rtl.sv',target=path.join(work,file),sourceFile=path.join(source,file);
  fs.writeFileSync(target,original);fs.writeFileSync(sourceFile,original);
  fs.writeFileSync(path.join(taskDir,'task.json'),JSON.stringify({sourceFolder:source,workFolder:work}));
  const project=new ProjectTools({projectFolder:work,traceDir,taskDir,allowEda:true});
  const session={traceDir,task:()=>({sourceFolder:source,workFolder:work}),projectOrThrow:()=>project,withLock:fn=>fn()};
  const record=project.write({path:file,text:changed,expected_sha256:digest(target)});
  const review=()=>reviewProjectFile(session,{file,absolutePath:sourceFile});
  const inspect=review();
  assert.equal(inspect.changeId,record.id);
  assert.equal(inspect.hunks.length,2);
  assert.equal(reviewProjectFile(session,{file,absolutePath:path.join(folder,file)}).status,'unavailable');
  if(process.platform!=='win32'){
    const alias=path.join(folder,'alias');
    fs.symlinkSync(work,alias,'dir');
    const linked={...session,task:()=>({...session.task(),workFolder:alias})};
    assert.equal(reviewProjectFile(linked,{file,absolutePath:path.join(alias,file)}).changeId,record.id);
    assert.equal(reviewProjectFile(session,{file,absolutePath:path.join(alias,file)}).status,'unavailable');
  }
  assert.equal(reviewProjectFile(session,{file,absolutePath:sourceFile,operation:'reject',changeId:record.id,hunkId:1}).decision,'reject');
  assert.equal(reviewProjectFile(session,{file,absolutePath:target,operation:'accept',changeId:record.id,hunkId:2}).decision,'accept');
  assert.deepEqual(review().hunks.map(hunk=>hunk.decision),['reject','accept']);
  assert.equal(fs.readFileSync(target,'utf8'),'module top;\nwire a;\nwire shared;\nlogic b;\nendmodule\n');
  assert.equal(fs.readFileSync(sourceFile,'utf8'),original);
  fs.appendFileSync(target,'// newer edit\n');
  assert.equal(review().code,'file-changed');
  assert.throws(()=>reviewProjectFile(session,{file,absolutePath:sourceFile,operation:'reject',changeId:record.id,hunkId:2}),/already has a decision/);
});
