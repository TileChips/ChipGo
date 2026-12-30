
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSpecReader} from '../src/workbench-cache.mjs';
import {layoutSelection} from '../src/layout-view.mjs';

test('background project refresh coalesces, expires, separates sessions and honors manual scans',async()=>{
  let clock=0,reads=0;
  const read=createSpecReader(async()=>({ok:true,version:++reads}),{now:()=>clock,successTtl:10000});
  const poll=key=>read(key,{background:true});
  await Promise.all([poll('a'),poll('a')]);
  for(clock=1000;clock<10000;clock+=1000)assert.equal((await poll('a')).version,1);
  assert.equal((await poll('a')).version,2);
  assert.equal((await poll('b')).version,3);
  assert.equal((await read('a')).version,4);
  read.invalidate('a');
  assert.equal((await poll('a')).version,5);
});

test('remote verdict before ODB uses a checkpoint until the local database arrives',()=>{
  const view={stage:'route',cached:true};
  const run={artifacts:{odb:{path:'final.odb',local:false}},engineering:{stageViews:[]}};
  assert.equal(layoutSelection(run).available,false);
  run.engineering.stageViews.push(view);
  assert.equal(layoutSelection(run).stageView,view);
  assert.equal(layoutSelection(run).finalReady,false);
  run.artifacts.odb.local=true;
  assert.equal(layoutSelection(run).finalReady,true);
  assert.ok(!layoutSelection(run).stageView);
  assert.equal(layoutSelection(run,view).stageView,view);
});
