import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {powerWorkloadRequired} from '../src/services/run-admission.mjs';
import {prepareProposal} from '../src/services/task-proposal.mjs';
import {taskSource} from '../../../../engine/runner/api/tasks.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-signoff-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const task = {workFolder:root, sourceFolder:root, sourceHashes:{}};
  const put = (name, content) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    const bytes = typeof content === 'string' ? content : JSON.stringify(content);
    fs.writeFileSync(file, bytes);
    return task.sourceHashes[name] = createHash('sha256').update(bytes).digest('hex');
  };
  const config = {
    DESIGN_NAME:'fixture', CLOCK_PORT:'clk', CLOCK_PERIOD:10,
    VERILOG_FILES:['dir::rtl/input.v'], PNR_SDC_FILE:'dir::constraints/pnr.sdc',
  };
  put('chipgo-evaluation-input.json', {
    design:{config:'orfs.json'}, top:config.DESIGN_NAME, verification_policy:'physical-signoff',
    config_sha256:put('orfs.json',config),
    rtl_sha256:{'rtl/input.v':put('rtl/input.v','// source')},
    sdc_sha256:{'constraints/pnr.sdc':put('constraints/pnr.sdc','# clock')},
  });
  const propose = changes => prepareProposal({
    task, session:{dir:root}, workspace:root,
    definition:{functionalSpec:'Preserve the original interface.', period:10, ...changes},
  });
  return {root,task,put,propose};
}

test('physical ORFS input without activity retains its native vectorless path across attempts', t => {
  const {root,task,put} = fixture(t);
  const args = {task,physical:true,design:{config:'orfs.json'}};
  assert.equal(powerWorkloadRequired(args),false);
  const previousPowerInput = path.join(root, 'prior');
  fs.mkdirSync(previousPowerInput);
  assert.equal(powerWorkloadRequired({...args,previousPowerInput}),false);
  fs.writeFileSync(path.join(previousPowerInput,'power-policy.json'),'{}');
  assert.equal(powerWorkloadRequired({...args,previousPowerInput}),true);
  assert.equal(powerWorkloadRequired({...args,physical:false}),true);
  assert.equal(powerWorkloadRequired({...args,design:{config:'other.json'}}),true);
  assert.equal(powerWorkloadRequired({...args,task:{...task,definition:{execution:{require_power_workload:true}}}}),true);
  for (const optimization of [{mode:'pareto'},{mode:'power'},{mode:'area',max_power_pct:0},{mode:'weighted',weights:{power:1}}]) {
    assert.equal(powerWorkloadRequired({...args,task:{...task,definition:{optimization}}}),true);
  }
  put('tests/power/workload.json','{}');
  assert.equal(powerWorkloadRequired(args),true);
  fs.rmSync(path.join(root,'tests'),{recursive:true});
  assert.equal(powerWorkloadRequired(args),true, 'deleting a frozen workload cannot weaken admission');
});

test('only matching physical evaluation inputs supply fixed defaults and snapshot provenance', async t => {
  const {task,put,propose} = fixture(t);
  const {definition} = await propose({});
  assert.equal(definition.sdcPolicy,'fixed');
  assert.equal(definition.execution.mode,'physical-only');
  assert.equal(definition.benchmark.sha256,taskSource(task).sha256);
  const explicit = (await propose({sdcPolicy:'adaptive',execution:{mode:'rtl-and-physical'}})).definition;
  assert.equal(explicit.sdcPolicy,'adaptive');
  assert.equal(explicit.execution.mode,'rtl-and-physical');
  assert.match((await propose({functionalSpec:undefined})).definition.functionalSpec,/frozen RTL/);
  fs.writeFileSync(path.join(task.workFolder,'constraints/pnr.sdc'),'# locally edited constraint');
  assert.equal((await propose({})).definition.benchmark,undefined);
  put('constraints/pnr.sdc','# independent clock');
  const changed = (await propose({})).definition;
  assert.equal(changed.benchmark,undefined);
  assert.equal(changed.execution.mode,'rtl-and-physical');
});

test('misplaced SSH and resource fields point to the correct tool before any probe', async t => {
  const {propose} = fixture(t);
  await assert.rejects(propose({execution:{mode:'ssh'}}), /execution_target/);
  await assert.rejects(propose({execution:{require_power_workload:'false'}}), /boolean/);
  await assert.rejects(propose({execution:{timeout:600}}), /eda_begin/);
  await assert.rejects(propose({execution:{max_attempts:0}}), /max_attempts must be an integer/);
  await assert.rejects(propose({execution:{constructor:1}}), /require_power_workload/);
  await assert.rejects(propose({limits:{minimum_memory_mib:8192}}), /eda_begin/);
});
