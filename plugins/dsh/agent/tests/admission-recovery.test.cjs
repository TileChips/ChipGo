const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

async function correctionFixture(t) {
  const f = await fixture(t);
  const {createVersion} = await import('../../../../engine/runner/task.mjs');
  const {correctUnexecutedAdmission} = await import('../../../../engine/runner/admission-correction.mjs');
  const vault = path.join(f.root, 'vault');
  const old = createVersion(vault, f.admitted.dir, {
    functionalSpec: 'Original 22-vector function',
    interfaceSpec: 'unchanged ports',
    period: 20,
  });
  old.requirements = {definition: old.definition, acceptance: {testbench: 'original-frozen-hash'}};
  old.requirementHash = 'a'.repeat(64);
  old.confirmation = {sessionId: 'real-task-owner', at: 'original-confirmation'};
  fs.writeFileSync(path.join(vault, 'task.json'), JSON.stringify(old));
  const run = {
    runId: 'run-original',
    live: false,
    status: 'cancelled',
    paths: {requestsDir: path.join(f.root, 'requests')},
    state: {
      status: 'cancelled',
      actions: [{action: 'begin'}],
      engineState: {
        phase: 'input_frozen',
        attempt: 1,
        stage_index: 0,
        failed: false,
        functional_pass: false,
        current_verdict: null,
      },
    },
  };
  const args = {
    expected_version: 1,
    reason: 'Correct a mistaken vector generator before executing any frozen test',
    runs: [run],
    evidence: [{path: 'test/test.py', sha256: 'b'.repeat(64)}],
  };
  return {...f, vault, old, run, args, correct: () => correctUnexecutedAdmission(vault, args)};
}

test('unexecuted admission correction versions the contract while preserving the confirmed definition and old evidence', async (t) => {
  const f = await correctionFixture(t);
  const archived = fs.readFileSync(path.join(f.vault, 'versions/v1/definition.json'));
  const next = f.correct();
  assert.equal(next.version, 2);
  assert.deepEqual(next.definition, f.old.definition);
  assert.equal(next.requirements, null);
  assert.equal(next.changedRequirements, false);
  assert.equal(next.confirmation.at, f.old.confirmation.at);
  assert.equal(next.revision.previousRequirementHash, f.old.requirementHash);
  assert.equal(next.revisionBaseRequirements, undefined);
  assert.deepEqual(fs.readFileSync(path.join(f.vault, 'versions/v1/definition.json')), archived);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(f.vault, 'versions/v2/previous-state.json'))),
    f.old,
  );
});

test('admission correction cannot reset an executed, failed or accepted oracle', async (t) => {
  const f = await correctionFixture(t),
    before = fs.readFileSync(path.join(f.vault, 'task.json'));
  const original = structuredClone(f.run);
  const cases = [
    {...original, live: true},
    {...original, state: {...original.state, actions: [{action: 'begin'}, {action: 'functional'}]}},
    {
      ...original,
      state: {...original.state, engineState: {...original.state.engineState, failed: true}},
    },
    {
      ...original,
      state: {...original.state, engineState: {...original.state.engineState, phase: 'functional'}},
    },
    {
      ...original,
      state: {
        ...original.state,
        engineState: {...original.state.engineState, current_verdict: {passed: true}},
      },
    },
  ];
  for (const run of cases) {
    f.args.runs = [run];
    assert.throws(f.correct, /ADMISSION_ALREADY_EXECUTED/);
  }
  f.args.runs = [original];
  fs.mkdirSync(original.paths.requestsDir);
  fs.writeFileSync(
    path.join(original.paths.requestsDir, 'pending.json'),
    JSON.stringify({action: 'stage'}),
  );
  assert.throws(f.correct, /execution request/);
  assert.deepEqual(fs.readFileSync(path.join(f.vault, 'task.json')), before);
  assert.equal(fs.existsSync(path.join(f.vault, 'versions/v2')), false);
});

test('admission correction rejects stale versions and incomplete maintainer identity', async (t) => {
  const f = await correctionFixture(t);
  f.args.expected_version = 2;
  assert.throws(f.correct, /current confirmed/);
  f.args.expected_version = 1;
  fs.writeFileSync(
    path.join(f.vault, 'task.json'),
    JSON.stringify({...f.old, acceptance: {source: 'maintainer'}}),
  );
  assert.throws(f.correct, /maintainer/);
});

test('unexecuted correction preserves a valid sealed maintainer reference byte for byte', async t=>{
  const f=await correctionFixture(t),{createVersion}=await import('../../../../engine/runner/task.mjs');
  const reference=require('../../../../engine/tests/fixtures/design.cjs').reference();
  const withReference=createVersion(f.vault,f.old.sourceFolder,f.old.definition,reference);
  withReference.requirements={definition:withReference.definition};
  fs.writeFileSync(path.join(f.vault,'task.json'),JSON.stringify(withReference));
  f.args.expected_version=withReference.version;
  const before=withReference.acceptance;
  const next=f.correct();
  assert.deepEqual(next.acceptance.files,before.files);
  for(const rel of Object.keys(before.files))assert.deepEqual(fs.readFileSync(path.join(next.acceptance.dir,rel)),fs.readFileSync(path.join(before.dir,rel)));
});

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-stopped-review-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const work = path.join(root, 'job', 'attempt-01');
  fs.mkdirSync(path.join(work, 'input'), {recursive: true});
  fs.writeFileSync(path.join(work, 'simulation.log'), 'CASE 0 PASS\nTEST PASSED\n');
  fs.writeFileSync(
    path.join(work, 'input', 'tb.v'),
    'module tb; initial $display("TEST PASSED"); endmodule',
  );
  fs.writeFileSync(
    path.join(work, 'input', 'verification-contract.json'),
    JSON.stringify({testbench: 'tb.v', pass_marker: 'FUNCTIONAL_PASS'}),
  );
  const state = {
    status: 'cancelled',
    lastError: 'original cancellation',
    engineState: {failed: true, attempt: 1, stage_index: 0, reviewed: []},
  };
  const stateFile = path.join(root, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const active = {runId: 'run-test', live: false, paths: {stateFile}};
  const {reviewStoppedFailure} = await import('../src/stopped-review.mjs');
  const {checkDesignAdmission} = await import('../../../../core/src/policy/admission-checks.mjs');
  const args = {
    phase: 'failure',
    findings: 'The frozen pass marker was absent; original assertions passed.',
    evidence_refs: ['attempt-01/simulation.log'],
  };
  const admitted = {
    dir: path.join(work, 'input'),
    config: {FP_CORE_UTIL: 30, PL_TARGET_DENSITY_PCT: 40},
  };
  return {
    root,
    work,
    state,
    stateFile,
    active,
    args,
    admitted,
    review: () => reviewStoppedFailure(active, path.join(root, 'job'), args),
    check: checkDesignAdmission,
  };
}

test('cancelled failures can be cited and reviewed without restarting or altering evidence', async (t) => {
  const f = await fixture(t),
    before = fs.readFileSync(path.join(f.work, 'simulation.log'));
  const result = f.review(),
    state = JSON.parse(fs.readFileSync(f.stateFile));
  assert.equal(result.stopped, true);
  assert.equal(result.evidence[0].sha256.length, 64);
  assert.equal(state.status, 'cancelled');
  assert.equal(state.lastError, f.state.lastError);
  assert.deepEqual(state.engineState, {...f.state.engineState, reviewed: ['failure']});
  assert.deepEqual(fs.readFileSync(path.join(f.work, 'simulation.log')), before);
  assert.equal(fs.existsSync(path.join(f.work, 'verdict.json')), false);
  const {replacementBudget} = await import('../../../../engine/runner/recovery.mjs');
  assert.equal(
    replacementBudget(
      state.engineState,
      'Correct the admission and preserve the stopped run',
      null,
      state.status,
    ),
    null,
  );
});

test('stopped reviews reject live, successful, nonfailed and nonfailure actions', async (t) => {
  const f = await fixture(t);
  f.active.live = true;
  assert.throws(f.review, /terminal/);
  f.active.live = false;
  for (const engineState of [
    {failed: false, attempt: 1},
    {failed: true, attempt: 1, current_verdict: {passed: true}},
  ]) {
    fs.writeFileSync(f.stateFile, JSON.stringify({...f.state, engineState}));
    assert.throws(f.review, /actual unaccepted/);
  }
  fs.writeFileSync(f.stateFile, JSON.stringify(f.state));
  f.args.phase = 'signoff';
  assert.throws(f.review, /actual unaccepted/);
  assert.equal(fs.existsSync(path.join(f.work, 'harness-review-failure.json')), false);
});

test('stopped reviews cannot cite another attempt, traverse directories or bypass power checks', async (t) => {
  const f = await fixture(t);
  for (const ref of [
    'attempt-02/simulation.log',
    'attempt-01/../state.json',
    'attempt-01\\simulation.log',
  ]) {
    f.args.evidence_refs = [ref];
    assert.throws(f.review, /current-attempt/);
  }
  f.args.evidence_refs = ['attempt-01/simulation.log'];
  f.args.findings = 'Power is 1.2 mW';
  assert.throws(f.review, /numeric power/);
  assert.equal(fs.readFileSync(f.stateFile, 'utf8'), JSON.stringify(f.state));
});

test('implementation assertions catch the actual 50/55 versus default 30/40 mistake before freezing', async (t) => {
  const f = await fixture(t);
  assert.throws(
    () => f.check(f.admitted, {FP_CORE_UTIL: 50, PL_TARGET_DENSITY_PCT: 55}),
    /IMPLEMENTATION_CONFIG_MISMATCH/,
  );
  for (const expected of [{}, [], {FP_CORE_UTIL: NaN}, {bad: 30}])
    assert.throws(() => f.check(f.admitted, expected));
  f.check(f.admitted, {FP_CORE_UTIL: 30});
});

test('marker syntax is checked during real verification, not as an admission blocker', async (t) => {
  const f = await fixture(t),
    dir = f.admitted.dir;
  assert.doesNotThrow(() => f.check(f.admitted));
  fs.appendFileSync(path.join(dir, 'tb.v'), '\n// FUNCTIONAL_PASS\n');
  assert.doesNotThrow(() => f.check(f.admitted));
  fs.writeFileSync(path.join(dir, 'tb.v'), 'module tb;\n`include "checks.vh"\nendmodule');
  fs.writeFileSync(path.join(dir, 'checks.vh'), 'initial $display("FUNCTIONAL_PASS");');
  f.check(f.admitted);
  fs.writeFileSync(path.join(dir, 'tb.v'), 'module tb; initial $display("TEST PASSED"); endmodule');
  fs.writeFileSync(
    path.join(dir, 'verification-contract.json'),
    JSON.stringify({testbench: 'tb.v', pass_marker: 'TEST PASSED'}),
  );
  f.check(f.admitted);
});

test('CTS recovery seals the validated copy and preserves the stopped attempt input lock', async (t) => {
  const {createHash} = require('node:crypto');
  const {sealReusedCts} = await import('../src/reused-cts.mjs');
  const job = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-reused-cts-'));
  t.after(() => fs.rmSync(job, {recursive: true, force: true}));
  function put(relative, contents) {
    const file = path.join(job, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, contents);
    return createHash('sha256').update(contents).digest('hex');
  }
  const odb = 'implementation/results/4_cts.odb';
  const cts = put('attempt-02/' + odb, 'verified CTS bytes');
  const sdc = put('attempt-02/input/pnr.sdc', 'frozen clock');
  const config = put('attempt-02/input/config.json', '{"GRT_DESIGN_REPAIR_MAX_CAP_PCT":10}');
  const inputs = {'pnr.sdc': sdc, 'config.json': config};
  const donor = {
    schema: 1, stage: 'cts', completed: 4, odb,
    config: {GRT_DESIGN_REPAIR_MAX_CAP_PCT: 5},
    inputs: {...inputs, 'config.json': 'prior-config-hash'},
    files: {[odb]: cts},
  };
  const manifestHash = put('attempt-01/checkpoints/cts.json', JSON.stringify(donor));
  put('attempt-02/input-lock.json', JSON.stringify(inputs));
  put('attempt-02/checkpoint-reuse.json', JSON.stringify({
    stage: 'cts', completed: 4, source_attempt: 1,
    manifest_sha256: manifestHash, files: donor.files,
  }));
  put('attempt-02/' + odb, 'modified CTS bytes');
  await assert.rejects(sealReusedCts(job, 2), /artifact hash mismatch/);
  const output = path.join(job, 'attempt-02/checkpoints/cts.json');
  assert.equal(fs.existsSync(output), false);
  put('attempt-02/' + odb, 'verified CTS bytes');
  assert.equal(await sealReusedCts(job, 2), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), {...donor, inputs});
});
