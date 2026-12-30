import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkpointPlan,
  validateImplementationPatch,
} from '../../runner/implementation-changes.mjs';

const base = {PDK:'nangate45'};
const buses = n => Array.from({length:n}, (_, i)=>'data[' + i + ']');

test('global-route headroom aliases share checkpoint boundaries and locks without changing the percentage', () => {
  for (const kind of ['CAP','SLEW']) {
    const canonical='GRT_'+kind+'_MARGIN_PCT';
    const legacy='GRT_DESIGN_REPAIR_MAX_'+kind+'_PCT';
    for (const [key,other] of [[canonical,legacy],[legacy,canonical]]) {
      const changes={[key]:25};
      const plan=validateImplementationPatch(base,changes);
      assert.equal(plan.firstUse[key],'global_route');
      assert.equal(plan.latestAllowed,'cts');
      assert.equal(changes[key],25);
      assert.throws(()=>validateImplementationPatch(base,changes,{locks:{[other]:10}}), /FROZEN_TASK_PARAMETER/);
      assert.throws(()=>validateImplementationPatch({...base,[other]:25},changes), /only one spelling/);
      assert.throws(()=>validateImplementationPatch(base,{...changes,[other]:75}), /only one spelling/);
      for (const value of [0,99]) validateImplementationPatch(base,{[key]:value});
      for (const value of [-1,100,25.5,'25'])
        assert.throws(()=>validateImplementationPatch(base,{[key]:value}), /INVALID_IMPLEMENTATION_VALUE/);
    }
  }
});

test('antenna wildcards select separate CTS source classes including dedicated macro tie nets', () => {
  const keys=['ANTENNA_BUFFER_PORTS','ANTENNA_BUFFER_MACRO_OUTPUTS','ANTENNA_BUFFER_MACRO_TIES'];
  const changes=Object.fromEntries(keys.map(key=>[key,['*']]));
  const plan=validateImplementationPatch(base,changes);
  assert.equal(plan.latestAllowed,'placement');
  for (const key of keys) assert.equal(plan.firstUse[key],'cts_build');
  const pin='block[0]/instance/data[2]';
  const patch=pins=>({ANTENNA_BUFFER_MACRO_TIES:pins});
  assert.equal(validateImplementationPatch(base,patch([pin])).earliestStage,'cts');
  for (const invalid of [[],['*',pin],[pin,pin],['data[2]'],['instance/out;puts']])
    assert.throws(()=>validateImplementationPatch(base,patch(invalid)), /INVALID_IMPLEMENTATION_VALUE/);
  for (const PDK of ['sky130hd','gf180'])
    assert.throws(()=>validateImplementationPatch({PDK},patch(['*'])), /INVALID_IMPLEMENTATION_VALUE/);
  assert.throws(()=>validateImplementationPatch({...base,ADDITIONAL_DONT_USE_CELLS:['BUF_X4']},patch(['*'])), /BUF_X4/);
});

test('cell DRC remaps preserve CTS unless an earlier change invalidates it', () => {
  const pair={from:'INV_X4',to:'INV_X2'};
  const patch=rows=>({DRC_CELL_REPLACEMENTS:rows});
  const changes=patch([pair]);
  assert.equal(validateImplementationPatch(base,changes).latestAllowed,'cts');
  assert.equal(validateImplementationPatch(base,{...changes,ANTENNA_BUFFER_MACRO_TIES:['*']}).latestAllowed,'placement');
  for(const rows of [[],[pair,pair],[{...pair,to:'BUF_X2'}],[{...pair,to:pair.from}],
    [pair,{from:'INV_X2',to:'INV_X1'}],[{...pair,to:'INV_X2; puts'}]])
    assert.throws(()=>validateImplementationPatch(base,patch(rows)),/INVALID_IMPLEMENTATION_VALUE/);
  for(const invalid of [{...base,ADDITIONAL_DONT_USE_CELLS:[pair.to]},{PDK:'sky130hd'},{PDK:'gf180'}])
    assert.throws(()=>validateImplementationPatch(invalid,changes),/INVALID_IMPLEMENTATION_VALUE/);
});

test('large source and driver lists retain their full content with a fixed outline', () => {
  const ports=['clk',...buses(512)];
  const macros=buses(320).map(pin=>'block[0]/instance/'+pin);
  const drivers=Array.from({length:128}, (_, i)=>({instance:'gate_'+i,from:'BUF_X1',to:'BUF_X2'}));
  const changes={ANTENNA_BUFFER_PORTS:ports,ANTENNA_BUFFER_MACRO_OUTPUTS:macros,ELECTRICAL_UPSIZE:drivers};
  const locks = {DIE_AREA:[0,0,400,400], CORE_AREA:[1,1,399,399]};
  const plan=validateImplementationPatch({...base,...locks}, changes, {locks});
  assert.equal(plan.earliestStage, 'cts');
  assert.equal(plan.latestAllowed,'placement');
  assert.deepEqual(plan.implementation,Object.keys(changes).sort());
  assert.deepEqual([ports.length,macros.length,drivers.length],[513,320,128]);
  assert.equal(validateImplementationPatch(base,{ANTENNA_BUFFER_PORTS:['*'],ANTENNA_BUFFER_MACRO_OUTPUTS:['*']}).earliestStage,'cts');
  assert.equal(validateImplementationPatch(base,{ELECTRICAL_UPSIZE:drivers}).latestAllowed,'cts');
  for(const bad of [
    {ANTENNA_BUFFER_PORTS:['clk','clk']}, {ANTENNA_BUFFER_PORTS:['*','en']},
    {ANTENNA_BUFFER_MACRO_OUTPUTS:['output']}, {ANTENNA_BUFFER_MACRO_OUTPUTS:['instance/out;puts']},
    {ELECTRICAL_UPSIZE:[...drivers,drivers[0]]},
  ]) assert.throws(()=>validateImplementationPatch(base,bad), /INVALID_IMPLEMENTATION_VALUE/);
  for(const PDK of ['sky130hd','gf180'])
    assert.throws(()=>validateImplementationPatch({PDK},changes), /INVALID_IMPLEMENTATION_VALUE/);
  assert.throws(()=>validateImplementationPatch({...base,ADDITIONAL_DONT_USE_CELLS:['BUF_X4']},changes), /BUF_X4/);
});

test('implementation settings respect platform layers, stage boundaries and explicit locks', () => {
  const patch={MAX_ROUTING_LAYER:'metal6',MACRO_ROWS_HALO_X:8,MACRO_ROWS_HALO_Y:12,
    RTLMP_MIN_CHANNEL_SIZE:[8,10],ABC_AREA:1,GPL_PLACE_IOS:1,SLEW_MARGIN:50,CAP_MARGIN:60};
  const {firstUse,earliestStage}=validateImplementationPatch(base,patch);
  assert.equal(earliestStage,'synthesis');
  assert.deepEqual(firstUse, {
    MAX_ROUTING_LAYER:'floorplan_init',MACRO_ROWS_HALO_X:'tapcell',MACRO_ROWS_HALO_Y:'tapcell',
    RTLMP_MIN_CHANNEL_SIZE:'macro_place',ABC_AREA:'yosys',GPL_PLACE_IOS:'global_place_skip_io',
    SLEW_MARGIN:'resize',CAP_MARGIN:'resize',
  });
  for (const width of [8,'8 12',[8,12]])
    assert.equal(validateImplementationPatch(base,{RTLMP_MIN_CHANNEL_SIZE:width}).latestAllowed,'floorplan_init');
  assert.equal(checkpointPlan(['PLACE_DENSITY'],{ADDITIONAL_LEFS:['dir::cell.lef']}).firstUse.PLACE_DENSITY,'macro_place');
  assert.equal(validateImplementationPatch({PDK:'sky130hd'},{MAX_ROUTING_LAYER:'met5'}).earliestStage,'floorplan');
  assert.throws(()=>validateImplementationPatch(base, {PLACE_DENSITY:.5}, {locks:{PLACE_DENSITY:.4}}),/FROZEN/);
  for(const bad of [
    {MAX_ROUTING_LAYER:'met5'}, {MAX_ROUTING_LAYER:'metal6\ninclude bad.mk'},
    {RTLMP_MIN_CHANNEL_SIZE:[8]}, {RTLMP_MIN_CHANNEL_SIZE:'8; expr 1'}, {RTLMP_MIN_CHANNEL_SIZE:Infinity},
    {SLEW_MARGIN:61}, {CAP_MARGIN:NaN}, {ABC_AREA:.4}, {GPL_PLACE_IOS:2},
  ]) assert.throws(()=>validateImplementationPatch(base,bad), /INVALID_IMPLEMENTATION_VALUE/);
});

test('clock buffers use real drive variants and residual isolation resumes before CTS', () => {
  const swap = (from,to) => validateImplementationPatch(base,{
    ELECTRICAL_UPSIZE:[{instance:'clock/b',from,to}],
  });
  assert.equal(swap('CLKBUF_X1','CLKBUF_X2').latestAllowed,'cts');
  assert.equal(swap('CLKBUF_X2','CLKBUF_X3').latestAllowed,'cts');
  assert.throws(()=>swap('CLKBUF_X2','CLKBUF_X4'),/INVALID_IMPLEMENTATION_VALUE/);
  const change = {ANTENNA_BUFFER_INSET_UM:0};
  assert.throws(()=>validateImplementationPatch(base,change),/requires port/);
  assert.equal(validateImplementationPatch({...base,ANTENNA_BUFFER_PORTS:['*']},change).latestAllowed,'placement');
});

test('clock load control rebuilds CTS and respects physical locks',()=>{
  for(const [key,value] of [['CTS_CLUSTER_SIZE',8],['CTS_CLUSTER_DIAMETER',20]]){
    assert.equal(validateImplementationPatch(base,{[key]:value}).latestAllowed,'placement');
    assert.throws(()=>validateImplementationPatch(base,{[key]:0}),/INVALID_IMPLEMENTATION_VALUE/);
    assert.throws(()=>validateImplementationPatch(base,{[key]:value},{locks:{[key]:value+1}}),/FROZEN_TASK_PARAMETER/);
  }
  assert.throws(()=>validateImplementationPatch(base,{CTS_CLUSTER_SIZE:4.5}),/INVALID_IMPLEMENTATION_VALUE/);
});
