import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkpointPlan,
  validateImplementationPatch,
} from '../../runner/implementation-changes.mjs';

const base = {PDK:'nangate45'};
const buses = n => Array.from({length:n}, (_, i)=>'data[' + i + ']');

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
