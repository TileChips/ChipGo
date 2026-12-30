const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
test('an uncompressed geometry page above 16 MiB reaches the viewer through bounded IPC reads',async t=>{
  const {readLayoutSlice}=require('../src/layout-bytes.cjs');
  const {readLayoutJson}=await import('../../plugins/dsh/workbench/src/layout-chunks.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'layout-page-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const folder=path.join(root,'layout-data-'+'a'.repeat(24));
  fs.mkdirSync(folder);
  const file=path.join(folder,'instances-0.json');
  const expected=[['last_cell',1,2,3,4,false]];
  fs.writeFileSync(file,' '.repeat(17*1024**2)+JSON.stringify(expected));
  let reads=0;
  const rows=await readLayoutJson(async offset=>{
    const result=await readLayoutSlice(file,offset);
    assert.ok(result.data.byteLength<=1024**2);
    reads++;
    return result;
  });
  assert.deepEqual(rows,expected);
  assert.ok(reads>16);
});
test('the layout camera and object lookup agree after zoom and pan',async()=>{
 const {layoutCoordinates,layoutHitIndex,searchLayoutNames}=await import('../../plugins/dsh/workbench/src/layout-view.mjs');
 const model={die:[0,0,200,100],layers:['metal2'],instances:[['wrapper/core',95,40,110,55]],
  nets:[['wrapper/\\data_net',[[0,[50,48,120,52]]]]],netNames:['wrapper/\\data_net'],instanceNames:['wrapper/core']};
 const size={width:400,height:200},view={zoom:2,x:14,y:-10};
 const point=layoutCoordinates(model.die,size,view,214,90);
 assert.deepEqual(point,[100,50]);
 const hit=layoutHitIndex(model);
 assert.equal(hit(...point,4,[]).kind,'net');
 assert.equal(hit(...point,4,['metal2']).kind,'instance');
 assert.deepEqual(searchLayoutNames(model,'net:dtn'),[{kind:'net',name:'wrapper/\\data_net'}]);
 assert.deepEqual(searchLayoutNames(model,'inst:core'),[{kind:'instance',name:'wrapper/core'}]);
});

test('layout viewer reports a stale desktop bridge and preserves real viewer errors',async()=>{
 const {layoutWindow}=await import('../../plugins/dsh/workbench/src/bridge.js');
 const {setEdaTranslator}=await import('../../plugins/dsh/workbench/src/i18n.js');
 const original=global.window;
 try {
  global.window={__EDA_DESKTOP__:{}};
  await assert.rejects(layoutWindow('open',{}),/重新打开源码测试版/);

  window.__EDA_DESKTOP__.layoutWindow=async()=>{
   throw Error("Error invoking remote method 'eda-desktop:layout-window': Error: No handler registered for 'eda-desktop:layout-window'");
  };
  await assert.rejects(layoutWindow('open',{}),/重新打开源码测试版/);
  setEdaTranslator(key=>key==='__lang'?'en':key);
  await assert.rejects(layoutWindow('open',{}),/Reopen the source test build/);

  window.__EDA_DESKTOP__.layoutWindow=async()=>{throw Error('Invalid PNG');};
  await assert.rejects(layoutWindow('open',{}),/Invalid PNG/);
 } finally {
  setEdaTranslator(null);
  if(original===undefined)delete global.window;
  else global.window=original;
 }
});

test('paged routing keeps all fragments of a supply, filters viewport crossings and shares concurrent reads',async()=>{
  const {layoutPages,netGeometry,visiblePages,visibleRows}=await import('../../plugins/dsh/workbench/src/layout-chunks.mjs');
  const rows=[
    [['VDD',[[0,[0,49,1000,51]]]],['clk',[[2,[400,400,410,410]]]]],
    [['VDD',[[1,[48,0,52,1000]]]],['VSS',[[1,[100,0,102,1000]]]]],
  ];
  const reads=[];
  const model={die:[0,0,1000,1000],chunks:[{bounds:[0,49,1000,410],shapes:2},{bounds:[48,0,102,1000],shapes:2}],
    pages:layoutPages(async i=>{reads.push(i);return rows[i];}),chunkIndex:new Map([['VDD',[0,1]],['VSS',1]]),netIndex:new Map()};
  const [all,ground]=await Promise.all([netGeometry(model,['VDD']),netGeometry(model,['VSS'])]);
  assert.deepEqual(reads,[0,1]);
  assert.deepEqual(all.get('VDD')[1],[...rows[0][0][1],...rows[1][0][1]]);
  assert.deepEqual([...ground.keys()],['VSS']);
  const viewport=[49,49,51,51];
  assert.deepEqual(visiblePages(model,viewport),[0,1]);
  assert.deepEqual(visibleRows(rows[0],viewport),[rows[0][0]]);
  assert.deepEqual(visibleRows(rows[1],viewport),[rows[1][0]]);
  let visited=false;
  await model.pages([0],()=>{visited=true;},()=>false);
  assert.equal(visited,false);
});

test('layout failures preserve stage and bounded diagnostics even after a success line',()=>{
  const {layoutOutcome}=require('../src/ipc/files.cjs');
  const result=layoutOutcome({ok:true},{signal:'SIGTERM',killed:true},'x'.repeat(1800)+' token=secret','read-odb');
  assert.equal(result.ok,false);
  assert.equal(result.phase,'read-odb');
  assert.equal(result.signal,'SIGTERM');
  assert.ok(result.error.length<=1200);
  assert.doesNotMatch(result.error,/secret/);
  assert.equal(layoutOutcome({ok:false,error:'missing checkpoint'},null,'','launch').error,'missing checkpoint');
  assert.equal(layoutOutcome({ok:true},null,'','export').ok,true);
});

test('remote checkpoint failures log the affected attempt without swallowing the error',async()=>{
  const {registerEnvironment}=require('../src/ipc/environment.cjs');
  const handlers=new Map(),logs=[];
  registerEnvironment({handle:(id,fn)=>handlers.set(id,fn),log:line=>logs.push(line),
    apiDiscoveryFile:()=>null,uiText:(_zh,en)=>en});
  const request={action:'checkpoint-view',runId:'run-fixture',sessionId:'session-fixture',attempt:'attempt-03',stage:'route'};
  await assert.rejects(handlers.get('eda-desktop:ssh-evidence')(null,request));
  assert.match(logs[0],/render-layout ssh ok=false.*attempt-03.*route.*error/);
});
