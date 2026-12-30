const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('state writes retry transient Windows locks without removing the prior snapshot', async () => {
  const {atomicJsonWrite} = await import('../src/state.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-atomic-'));
  const file = path.join(root, 'state.json'),
    rename = fs.renameSync;
  let attempts = 0;
  try {
    atomicJsonWrite(file, {old: true});
    fs.renameSync = (from, to) => {
      if (to === file && attempts++ < 2) {
        assert.deepEqual(JSON.parse(fs.readFileSync(file)), {old: true});
        throw Object.assign(Error('sharing violation'), {code: 'EPERM'});
      }
      return rename(from, to);
    };
    atomicJsonWrite(file, {updated: true});
    assert.equal(attempts, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {updated: true});
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
  } finally {
    fs.renameSync = rename;
    fs.rmSync(root, {recursive: true, force: true});
  }
});

async function fixture(t, access = 'workspace') {
  const {SessionStore} = await import('../src/state.mjs');
  const {registerEdaTools} = await import('../src/tools.mjs');
  const runs = await import('../src/runs.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-lifecycle-'));
  const store = new SessionStore({workspace: root, access});
  const events = [];
  const exec = {
    agent: {id: 'fixture', session: {header: {cwd: root}, snapshotEvents: () => events}},
    signal: new AbortController().signal,
  };
  const session = store.forExec(exec);
  const definitions = new Map();
  let questions = 0;
  const reattach = registerEdaTools({
    store,
    pluginSha: 'fixture',
    probeResources: async () => ({admission: {ready: true, status: 'fixture'}}),
    ctx: {
      tools: {register: (d) => definitions.set(d.name, d)},
      userQuestions: {
        ask: async () => {
          questions++;
          return {answers: [{selected: ['Allow once']}]};
        },
      },
    },
  });
  const pids = new Set();
  t.after(async () => {
    for (const row of runs.listRuns(session)) {
      const run = runs.readRun(session, row.runId);
      for (const pid of [run.heartbeat?.bridgePid, run.heartbeat?.pid, run.state?.supervisorPid]) {
        if (pid) pids.add(pid);
      }
    }
    store.dispose();
    for (const pid of pids) {
      if (!runs.pidAlive(pid)) continue;
      if (process.platform === 'win32')
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    const deadline = Date.now() + 5000;
    while ([...pids].some(runs.pidAlive) && Date.now() < deadline) await delay(100);
    await fs.promises.rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  const start = async (options = {}) => {
    if (!session.task()) {
      fs.writeFileSync(path.join(root, 'fixture.v'), 'module fixture; endmodule');
      await session.prepareWorkspace();
      const {confirmRequirements} = await import('../../../../engine/runner/task.mjs');
      confirmRequirements(session.taskDir, {functionalSpec: 'lifecycle fixture', period: 10});
    }
    const started = await runs.startRun(session, {
      tag: 'fixture',
      begin: {tag: 'fixture'},
      bridgeCommand: [process.execPath, path.join(__dirname, 'fixtures/fake-bridge.mjs')],
      cancelGraceMs: 250,
      ...options,
    });
    const live = runs.readRun(session, started.runId);
    pids.add(live.heartbeat.pid);
    if (live.heartbeat.bridgePid) pids.add(live.heartbeat.bridgePid);
    return started.runId;
  };
  return {
    root,
    runs,
    session,
    events,
    start,
    questions: () => questions,
    definitions,
    reattach,
    store,
    exec,
    call: (name, args = {}, extra = {}) => definitions.get(name).execute(args, {...exec, ...extra}),
  };
}

test('plan mode blocks writes before every permission preset and never asks for approval', async (t) => {
  for (const access of [
    'read-only',
    'confirm',
    'workspace',
    'workspace-write',
    'full-access',
    'auto-review',
  ]) {
    const f = await fixture(t, access);
    f.events.push({type: 'plan/mode', data: {active: true}});
    await assert.rejects(f.call('project_prepare', {path: ''}), /READ_ONLY/);
    await assert.rejects(f.call('project_write', {path: 'x.v', text: 'x'}), /READ_ONLY/);
    await assert.rejects(f.call('eda_begin', {design: {}}), /READ_ONLY/);
    assert.equal(f.questions(), 0);
    assert.equal(f.session.task(), null);
    assert.equal((await f.call('eda_hello')).access, access);
  }
});

test('state and inspect return during a busy stage without queueing behind it', async (t) => {
  const f = await fixture(t);
  const id = await f.start({begin: {tag: 'fixture', timeout: 21600}});
  const run = f.runs.readRun(f.session, id);
  assert.ok(JSON.parse(fs.readFileSync(run.paths.configFile)).actionTimeoutMs > 21600000);
  const pending = f.runs.sendRunRequest(f.session, id, 'stage', {name: 'route', delayMs: 1800});
  await delay(350);
  const before = fs.readdirSync(run.paths.requestsDir).length;
  const started = Date.now();
  const state = await f.call('eda_state');
  const inspect = await f.call('eda_inspect');
  assert.ok(Date.now() - started < 800, 'reads must not wait for the long stage');
  assert.equal(state.status, 'running');
  assert.equal(state.action, 'stage');
  assert.equal(state.state.stage_index, 0, 'snapshot must not claim active stage completed');
  assert.equal(inspect.source, 'disk-snapshot');
  assert.equal(fs.readdirSync(run.paths.requestsDir).length, before);
  await pending;
  assert.equal((await f.call('eda_state')).state.stage_index, 1);
});

test('native probe separates stderr warnings from exit failure and rejects malformed output', async () => {
  const {probeCommand} = await import('../src/runtime-probe.mjs');
  const run = (script) => probeCommand({executable: process.execPath, args: ['-e', script]});
  const result = await run(
    "process.stderr.write(Buffer.from('WSL proxy warning','utf16le')); console.log(JSON.stringify({ready:false}))",
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.ready, false);
  assert.match(result.transportWarnings, /WSL proxy warning/);
  await assert.rejects(
    run("console.log('{}');process.stderr.write('real failure');process.exit(7)"),
    /exit 7.*real failure/,
  );
  await assert.rejects(run("console.log('not JSON')"), /Invalid JSON/);
});

test('failed verification survives host reattachment, permits review/restart/replacement, and success releases workers', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const send = (action, args = {}) => f.runs.sendRunRequest(f.session, id, action, args);
  await send('verify', {forceFail: true});
  assert.equal(f.runs.readRun(f.session, id).live, true);
  const {SessionStore} = await import('../src/state.mjs');
  const reattached = new SessionStore({workspace: f.root});
  t.after(() => reattached.dispose());
  const restored = reattached.forExec({agent: {id: 'fixture', session: {header: {cwd: f.root}}}});
  assert.equal(f.runs.currentRun(restored).live, true);
  const claims = {timing_corner: 'max_ss_100C_1v60', setup_ns: 22.5045855};
  const review = await f.call('eda_review', {
    phase: 'failure',
    findings: 'diagnosed rejection',
    evidence_refs: ['attempt-01/verdict.json'],
    claims,
  });
  assert.deepEqual(review.claims, claims);
  const {replacementBudget} = await import('../../../../engine/runner/recovery.mjs');
  assert.equal(replacementBudget(await send('state'), 'repair assertion mismatch', 3), null);
  assert.equal((await f.call('eda_restart', {changes: {CORE_UTILIZATION: 35}})).attempt, 2);
  assert.equal((await send('state')).current_verdict, null);
  assert.equal((await f.call('eda_verify')).passed, true);
  const deadline = Date.now() + 6000;
  let final;
  do {
    final = f.runs.readRun(f.session, id);
    if (!f.runs.pidAlive(final.heartbeat.pid)) break;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(final.status, 'completed');
  assert.equal(f.runs.pidAlive(final.heartbeat.pid), false);
  await assert.rejects(send('restart', {}), /run inactive/);
});

test('one durable autopilot request advances through the final verifier', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const result = await f.runs.sendRunRequest(f.session, id, 'autopilot');
  assert.equal(result.state.current_verdict.passed, true);
  assert.deepEqual(
    result.steps.map((step) => step.stage ?? step.action),
    ['plan', 'functional', 'synthesis', 'route', 'route', 'signoff', 'signoff', 'verify'],
  );
  const deadline = Date.now() + 5000;
  let final;
  do {
    final = f.runs.readRun(f.session, id);
    if (!f.runs.pidAlive(final.heartbeat.pid)) break;
    await delay(30);
  } while (Date.now() < deadline);
  assert.equal(final.status, 'completed');
  assert.equal(f.runs.pidAlive(final.heartbeat.pid), false);
});

test('durable RTL handoff reaches Agent tools and survives host reattachment without claiming acceptance', async (t) => {
  const f = await fixture(t);
  const feedback = {
    status: 'rtl_revision_required',
    reason: 'persistent_high_fanout_source',
    run: 'fixture',
    attempt: 1,
  };
  const id = await f.start({begin: {tag: 'fixture', frontendFeedback: feedback}});
  const result = await f.call('eda_autopilot');
  assert.equal(result.passed, false);
  assert.equal(result.blocked, true);
  assert.deepEqual(result.frontend_feedback, feedback);
  assert.deepEqual(result.state.frontend_feedback, feedback);
  assert.deepEqual(result.steps, []);
  assert.equal(result.report, undefined);
  const {SessionStore} = await import('../src/state.mjs');
  const store = new SessionStore({workspace: f.root});
  t.after(() => store.dispose());
  const restored = store.forExec({agent: {id: 'fixture', session: {header: {cwd: f.root}}}});
  assert.deepEqual(f.runs.currentRun(restored).state.engineState.frontend_feedback, feedback);
  await f.runs.cancelRun(f.session, id, {waitMs: 5000});
  assert.equal(f.runs.readRun(f.session, id).status, 'cancelled');
});

test('eda_report delivers an accepted single-run baseline through the tool registry', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const {digest} = await import('../../../../engine/runner/project.mjs');
  const job = f.runs.engineRunDir(f.root, 'fixture');
  const write = (name, object) => {
    const file = path.join(job, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify(object));
    return file;
  };
  write('status.json', {attempt: 1});
  const task = f.session.task();
  const identity = {id: task.id, version: task.version};
  write('manifest.json', {task: identity});
  write('attempt-01/input/task-requirements.json', identity);
  const config = write('attempt-01/input/config.json', {DESIGN_NAME: 'fixture', CLOCK_PERIOD: 40});
  const rtl = write('attempt-01/input/core.v', 'fixture RTL');
  write('attempt-01/input-lock.json', {'config.json': digest(config), 'core.v': digest(rtl)});
  write('attempt-01/synthesis-execution.json', {returncode: 0, seconds: 2.5});
  const metrics = write('attempt-01/input/runs/flow/final/metrics.json', {
    design__instance__area: 146181,
    antenna__violating__nets: 0,
  });
  const verdict = {
    passed: true,
    functional_pass: true,
    physical_pass: true,
    timing_pass: true,
    result_status: 'PASS_WITH_LIMITATIONS',
    physical_metrics: {route__drc_errors: 0, klayout__drc_error__count: 0},
    metrics_sha256: digest(metrics),
  };
  write('attempt-01/verdict.json', verdict);
  const report = await f.call('eda_report', {run_id: id, locale: 'en'});
  assert.equal(report.mode, 'single-run');
  assert.equal(report.delivery.rtlHashes['core.v'], digest(rtl));
  assert.equal(report.delivery.stageSeconds.synthesis, 2.5);
  assert.equal(report.delivery.stageSeconds.verify, null);
  assert.equal(report.delivery.checks.antennaNets, 0);
  assert.equal(report.delivery.checks.maxFanout, null);
  assert.match(fs.readFileSync(report.file, 'utf8'), /Implementation baseline report[\s\S]*146181/);
  assert.match(fs.readFileSync(report.file, 'utf8'), /Task-wide runs and attribution/);
  assert.match(
    fs.readFileSync((await f.call('eda_report', {run_id: id, locale: 'zh'})).file, 'utf8'),
    /全任务运行与归因/,
  );
  assert.equal(report.markdown, undefined);
  const evidenceId = report.evidence[0].evidenceId;
  const read = await f.call('eda_read', {evidence_id: evidenceId});
  assert.match(read.text, /Implementation baseline report/);
  const presented = await f.call('eda_present', {files: [evidenceId]});
  assert.equal(presented.files[0].sha256, report.sha256);
  assert.equal((await f.call('eda_present', {evidenceId})).files[0].sha256, report.sha256);
  assert.equal(read.absolutePath, undefined);
  for (const item of [
    {evidenceId},
    {evidence_id: evidenceId},
    {evidenceId, path: read.path},
    report.file,
  ]) {
    const receipt = await f.call('eda_present', {files: [item]});
    assert.equal(receipt.files[0].evidenceId, evidenceId);
    assert.equal(receipt.files[0].path, path.basename(report.file));
    assert.doesNotMatch(JSON.stringify(receipt), /verified-reports/);
  }
  await assert.rejects(
    f.call('eda_report', {run_id: id, baseline_run_id: id}),
    /Choose single-run or comparison mode/,
  );
  write('attempt-01/verdict.json', {...verdict, passed: false, result_status: 'FAIL'});
  assert.equal((await f.call('eda_report', {run_id: id})).failure_category, 'unaccepted_run');
});

test('task evaluation attributes controller actions, recorded answers and a later user stop', async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  await f.call('eda_autopilot');
  const second = await f.start({
    tag: 'recovery',
    begin: {tag: 'recovery', harness: {supersedes: 'fixture'}},
  });
  fs.writeFileSync(
    path.join(f.runs.readRun(f.session, second).paths.requestsDir, 'req-unanswered.started'),
    '',
  );
  await f.runs.cancelRun(f.session, second, {source: 'user'});
  const task = f.session.task();
  const {appendEvaluationEvent, questionOrigin, failureClass} = await import(
    '../src/evaluation-events.mjs'
  );
  const {installQuestionAttribution} = await import('../src/task-evaluation.mjs');
  const session = new Map([[f.session.sessionId, f.session]]);
  let event;
  installQuestionAttribution({on: (_name, handler) => (event = handler)}, {sessions: session});
  event(
    {id: f.session.sessionId},
    {type: 'user/message', data: {source: {kind: 'hook'}, content: 'tool reminder'}},
  );
  event(
    {id: f.session.sessionId},
    {
      type: 'user/message',
      seq: 1,
      data: {source: {kind: 'user-question-reply', callId: 'q1', outcome: 'answered'}},
    },
  );
  appendEvaluationEvent(f.session.traceDir, {
    kind: 'question-answer',
    taskId: task.id,
    taskVersion: task.version,
    callId: 'q2',
    ...questionOrigin({source: 'auto-answer'}, false),
  });
  const summary = await f.call('task_evaluation', {limit: 30});
  assert.equal(summary.totals.runs, 2);
  assert.equal(summary.totals.manualAnswers, 1);
  assert.equal(summary.totals.automaticAnswers, 1);
  assert.equal(summary.totals.manualStops, 1);
  assert.ok(summary.bySource.model['tool-call'] >= 1);
  assert.ok(summary.bySource['rule-controller']['executor-action'] > 1);
  assert.equal(summary.runs.find((run) => run.runId === second).predecessor, 'fixture');
  assert.equal(summary.runs.find((run) => run.runId === second).unknownRequests, 1);
  assert.equal(summary.runOutcomes.user_cancelled, 1);
  assert.equal(summary.outcome, 'user_cancelled');
  const source = summary.runs.find((run) => run.runId === first).evidence;
  assert.match(
    (await f.call('eda_read', {evidence_id: source.evidenceId})).text,
    /rule-controller/,
  );
  assert.equal(failureClass({result_status: 'FAIL'}), 'design_nonclosure');
  assert.equal(
    failureClass({
      executed: {action: 'review'},
      result: {phase: 'failure'},
      state: {
        current_verdict: {result_status: 'FAIL', passed: false},
        stage_failure: {category: 'signoff_timing_failure'},
      },
    }),
    null,
  );
  assert.equal(failureClass({result_status: 'INCOMPLETE'}), 'evidence_incomplete');
  assert.equal(failureClass({deliveryStatus: 'failed'}), 'protocol_failure');
  assert.equal(failureClass({returncode: 124}), 'executor_failure');
  assert.equal(failureClass({failure_category: 'task_cost_budget_exhausted'}), 'budget_exhausted');
});

test('real DSH result validation accepts autopilot and replay does not dispatch again', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const {Context} = await import('@deepseek-ai/cordis');
  const {ToolRuntime} = await import('@deepseek-ai/dsh-tools');
  const ctx = new Context();
  ctx.provide('systemPrompt', {tools() {}});
  const {executeTool} = await import('./fixtures/harness.mjs');
  const tools = new ToolRuntime(ctx);
  tools.setRoot(new (await import('@deepseek-ai/dsh-tool-registry-native')).NativeToolRegistry());

  tools.register(f.definitions.get('eda_autopilot'));
  const call = (callId, locale = 'en') =>
    executeTool(tools, {
      ...f.exec,
      callId,
      name: 'eda_autopilot',
      arguments: {locale, idempotency_key: 'once'},
    });
  const first = await call('first');
  assert.equal(first.isError, false, JSON.stringify(first.content));
  assert.equal(first.value.passed, true);
  assert.equal(first.value.executionStatus, 'succeeded');
  assert.equal(first.value.deliveryStatus, 'failed', 'the fixture has no reportable artifacts');
  const before = fs.readdirSync(f.runs.readRun(f.session, id).paths.requestsDir).length;
  const duplicate = await call('retry');
  assert.deepEqual(duplicate.value, first.value);
  assert.equal(fs.readdirSync(f.runs.readRun(f.session, id).paths.requestsDir).length, before);
  assert.match(JSON.stringify((await call('different', 'zh')).content), /IDEMPOTENCY_CONFLICT/);
});

test('a lost autopilot reply leaves an operation with recoverable supervisor evidence', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const controller = new AbortController();
  const pending = f.call(
    'eda_autopilot',
    {idempotency_key: 'lost-reply'},
    {signal: controller.signal, callId: 'lost'},
  );
  let receipt;
  for (let i = 0; i < 50; i++) {
    receipt = await f.call('eda_operation', {call_id: 'lost'});
    if (receipt?.actions?.length) break;
    await delay(20);
  }
  assert.ok(receipt?.actions.length);
  controller.abort();
  const lost = await pending;
  assert.equal(lost.executionStatus, 'unknown');
  assert.equal(lost.deliveryStatus, 'failed');
  for (let i = 0; i < 60; i++) {
    receipt = await f.call('eda_operation', {operation_id: lost.operationId});
    // The supervisor publishes terminal run state before writing the action response.
    const action = receipt.actions.at(-1);
    if (action?.runStatus === 'completed' && action.executionStatus === 'succeeded') break;
    await delay(30);
  }
  assert.equal(receipt.runId, id);
  assert.equal(receipt.actions.at(-1).executionStatus, 'succeeded');
  assert.equal(receipt.actions.at(-1).runStatus, 'completed');
  assert.equal(receipt.executionStatus, 'succeeded');
  const before = fs.readdirSync(f.runs.readRun(f.session, id).paths.requestsDir).length;
  const replay = await f.call('eda_autopilot', {idempotency_key: 'lost-reply'});
  assert.equal(replay.operationId, lost.operationId);
  assert.equal(replay.executionStatus, 'succeeded');
  assert.equal(fs.readdirSync(f.runs.readRun(f.session, id).paths.requestsDir).length, before);
});

async function detachedStage(t, action = 'stage') {
  const f = await fixture(t);
  const job = f.runs.engineRunDir(f.root, 'fixture');
  const run = await f.start({
    begin: {tag: 'fixture', verificationPolicy: 'physical-signoff', flowProfile: {runtime: 'ssh'}},
    bridgeCommand: [
      process.execPath,
      path.join(__dirname, 'fixtures/fake-bridge.mjs'),
      '--detach-ssh',
      job,
    ],
  });
  if (action !== 'stage')
    await f.runs.sendRunRequest(f.session, run, 'plan', {steps: ['synthesis']});
  const lost = await f.call('eda_' + action, action === 'stage' ? {name: 'synthesis'} : {run}, {
    callId: 'lost',
  });
  assert.equal(lost.executionStatus, 'unknown');
  const original = () =>
    f.call('eda_operation', {operation_id: lost.operationId, include_result: true});
  const operation = await original();
  assert.equal(operation.executionStatus, 'unknown');
  const {paths, state} = f.runs.readRun(f.session, run);
  assert.equal(state.closeReason, 'ssh-detached');
  const response = path.join(paths.responsesDir, operation.actions.at(-1).requestId + '.json');
  const previous = JSON.parse(fs.readFileSync(response));
  assert.equal(previous.error, 'EDA executor exited: 131');
  const resume = async (wrongRun = false) => {
    const recovery = await f.call('eda_recover', {run, resume: true}, {callId: 'recover'});
    assert.equal(recovery.running, true);
    assert.equal(recovery.executionStatus, 'running');
    const read = () =>
      f.call('eda_operation', {operation_id: recovery.operationId, include_result: true});
    const deadline = Date.now() + 5000;
    let recovering = await read();
    while (recovering.executionStatus === 'unknown' && Date.now() < deadline) {
      await delay(25);
      recovering = await read();
    }
    assert.equal(recovering.executionStatus, 'running');
    fs.writeFileSync(path.join(job, 'resume-ready'), '');
    const restoreId = recovering.actions.at(-1).requestId;
    const file = path.join(paths.responsesDir, restoreId + '.json');
    while (!fs.existsSync(file) && Date.now() < deadline) await delay(25);
    const restored = await read();
    if (wrongRun) {
      assert.equal(restored.executionStatus, 'failed');
      assert.match(restored.result.error, /different run/);
      const rejected = f.runs.readRun(f.session, run).state;
      assert.deepEqual(rejected.engineState, state.engineState);
      assert.equal(rejected.resumeAvailable, true);
      assert.equal(rejected.closeReason, 'ssh-detached');
      return;
    }
    assert.equal(restored.result?.restored, true);
    assert.equal(restored.executionStatus, 'succeeded');
    if (action === 'advance') {
      // Older hosts marked the launch itself successful before the remote result arrived.
      const record = path.join(f.session.dir, 'operations', recovery.operationId, 'operation.json');
      const legacy = {...JSON.parse(fs.readFileSync(record)), executionStatus: 'succeeded'};
      fs.writeFileSync(record, JSON.stringify(legacy));
      const before = fs.readdirSync(paths.requestsDir);
      const replay = await f.call('eda_recover', {run, resume: true}, {callId: 'recover'});
      assert.equal(replay.operationId, recovery.operationId);
      assert.equal(replay.executionStatus, restored.executionStatus);
      assert.deepEqual(replay.actions, restored.actions);
      assert.deepEqual(fs.readdirSync(paths.requestsDir), before);
    }
    return restoreId;
  };
  return {original, response, previous, resume, snapshot: path.join(job, 'ssh-resume.json')};
}

test('SSH reattachment reconciles the original operation without replaying the stage', async (t) => {
  for (const action of ['stage', 'advance', 'autopilot']) {
    const {original, response, previous, resume, snapshot} = await detachedStage(t, action);
    if (action === 'autopilot') fs.unlinkSync(response);
    if (action === 'advance') {
      const saved = JSON.parse(fs.readFileSync(snapshot));
      saved.reconciled.result.returncode = 1;
      fs.writeFileSync(snapshot, JSON.stringify(saved));
    }
    const restoreId = await resume();
    const corrected = JSON.parse(fs.readFileSync(response));
    assert.equal(corrected.reconciledBy, restoreId);
    assert.equal(corrected.action, action);
    if (action === 'autopilot') assert.equal(corrected.previousReceipt, undefined);
    else
      assert.deepEqual(corrected.previousReceipt, {
        ok: false,
        executionStatus: 'unknown',
        at: previous.at,
        error: previous.error,
      });
    const receipt = await original();
    assert.equal(receipt.executionStatus, action === 'advance' ? 'failed' : 'succeeded');
    assert.equal(receipt.actions.at(-1).reconciledBy, restoreId);
    assert.equal(path.basename(receipt.resultEvidence.path), path.basename(response));
    if (action !== 'stage') {
      assert.equal(receipt.result.executed.action, 'stage');
      assert.equal(receipt.result.state.stage_index, 1);
    }
    assert.equal((receipt.result.result ?? receipt.result).name, 'synthesis');
  }
});

test('SSH reattachment preserves known results and rejects mismatched receipts', async (t) => {
  for (const scenario of [
    'succeeded',
    'failed',
    'wrong action',
    'wrong stage',
    'wrong run',
    'wrong response',
  ]) {
    await t.test(scenario, async (t) => {
      const {response, previous, resume, snapshot} = await detachedStage(t);
      const saved = JSON.parse(fs.readFileSync(snapshot));
      if (scenario === 'succeeded') {
        Object.assign(previous, {ok: true, result: {returncode: 0}});
        delete previous.error;
        delete previous.executionStatus;
      }
      if (scenario === 'failed') previous.executionStatus = 'failed';
      if (scenario === 'wrong action') saved.reconciled.action = 'verify';
      if (scenario === 'wrong stage') saved.reconciled.args.name = 'route';
      if (scenario === 'wrong run') saved.state.tag = 'unrelated';
      if (scenario === 'wrong response') previous.id = 'req-2-aaaa';
      fs.writeFileSync(snapshot, JSON.stringify(saved));
      fs.writeFileSync(response, JSON.stringify(previous));
      await resume(scenario === 'wrong run');
      assert.deepEqual(JSON.parse(fs.readFileSync(response)), previous);
    });
  }
});

test('indexed evidence selects worst corner, matches attempt deltas and bounds the summary', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const job = f.runs.engineRunDir(f.root, 'fixture');
  const write = (relative, value) => {
    const file = path.join(job, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  for (const [attempt, density, slack] of [
    [1, 55, -0.75],
    [2, 45, -0.25],
  ]) {
    const base = 'attempt-0' + attempt;
    write(base + '/input/config.json', {PLACE_DENSITY: density});
    write(base + '/input/runs/flow/final/metrics.json', {
      'timing__setup__ws__corner:ss': slack,
      'timing__setup__ws__corner:tt': 0.5,
    });
  }
  write(
    'attempt-02/input/runs/flow/190-openroad-stapostpnr/setup.rpt',
    'Startpoint: in_reg\nEndpoint: out_reg/D\nPath Type: max\n-0.25 slack (VIOLATED)\n',
  );
  write('attempt-02/verdict.json', {
    passed: false,
    result_status: 'FAIL',
    lvs_mode: 'skipped_non_native',
    lvs_pass: null,
    failure_categories: ['timing_evidence_or_slack_failure'],
  });
  write('summary.json', {
    passed: false,
    attempts: 2,
    lvs_mode: 'full',
    lvs_pass: true,
    history: 'history '.repeat(10000),
  });
  const evidence = await f.call('eda_evidence', {run: id, stage: 'signoff', metric: 'setup_ns'});
  assert.equal(evidence.worstTiming.setup.corner, 'ss');
  assert.equal(evidence.endpoints[0].endpoint, 'out_reg/D');
  assert.equal(evidence.changes.timing[0].delta, 0.5);
  assert.deepEqual(evidence.changes.changes, [{key: 'PLACE_DENSITY', before: 55, after: 45}]);
  assert.match(
    (await f.call('eda_read', {evidence_id: evidence.endpoints[0].source.evidenceId})).text,
    /VIOLATED/,
  );
  const summary = await f.call('run_summary', {tag: 'fixture'});
  assert.ok(JSON.stringify(summary).length < 3000);
  assert.equal(summary.verdict.result_status, 'FAIL');
  assert.equal(summary.summary.lvs_mode, 'skipped_non_native');
  assert.equal(summary.summary.lvs_pass, null);
  assert.equal(summary.verdict.lvs_pass, null);
  assert.ok((await f.call('eda_read', {evidence_id: summary.evidence[0].evidenceId})).truncated);
  const plan = {
    steps: Array.from({length: 5}, (_, i) => ('step ' + i + ' ').repeat(1000)),
    idempotency_key: 'large-plan',
  };
  const compact = await f.call('eda_plan', plan);
  const {snapshotJsonValue} = await import('@deepseek-ai/dsh-util-values');
  assert.deepEqual(snapshotJsonValue(compact), compact);
  assert.equal(compact.truncated, true);
  assert.equal(compact.executionStatus, 'succeeded');
  assert.deepEqual(
    (await f.call('eda_operation', {operation_id: compact.operationId})).resultEvidence,
    compact.evidence[0],
  );
  assert.match(
    (await f.call('eda_read', {evidence_id: compact.evidence[0].evidenceId})).text,
    /step 0/,
  );
  assert.deepEqual(await f.call('eda_plan', plan), compact);
  const {SessionStore} = await import('../src/state.mjs');
  const store = new SessionStore({workspace: f.root});
  try {
    const foreign = store.forExec({
      agent: {id: 'foreign-fixture', session: {header: {cwd: f.root}}},
    });
    const {readSessionArtifact} = await import('../src/session-artifacts.mjs');
    assert.throws(
      () => readSessionArtifact(foreign, {evidence_id: evidence.endpoints[0].source.evidenceId}),
      /EVIDENCE_NOT_FOUND/,
    );
  } finally {
    store.dispose();
  }
});

test('single repair previews with empty budget placeholders remain lossless read-only queries', async (t) => {
  const f = await fixture(t, 'read-only');
  const {snapshotJsonValue} = await import('@deepseek-ai/dsh-util-values');
  await f.start({begin: {tag: 'fixture', model_supervised: true}});
  for (const repair_changes of [
    {HOLD_SLACK_MARGIN: 0.05},
    {GRT_DESIGN_REPAIR_MAX_CAP_PCT: 25},
    {ANTENNA_BUFFER_PORTS: ['*']},
    {ADDITIONAL_DONT_USE_CELLS: ['OAI221_X4']},
  ]) {
    const result = await f.call('eda_repair_policy', {changes: {}, repair_changes});
    assert.deepEqual(snapshotJsonValue(result), result);
    assert.equal(result.operationId, undefined);
    assert.ok(result.readmission_repair);
  }
  const catalog = await f.call('eda_repair_policy', {parameters: ['CAP_MARGIN'], changes: {}});
  assert.equal(catalog.parameters.CAP_MARGIN.stage, 'placement');
  await assert.rejects(f.call('eda_repair_policy', {changes: {max_attempts: 20}}), /READ_ONLY/);
  assert.equal(f.questions(), 0);
});

test('reviewed cell exclusions re-admit the original config without a checkpoint', async (t) => {
  const f = await fixture(t);
  await f.start({begin: {tag: 'fixture', model_supervised: true}});
  const {remember} = await import('../../../../engine/runner/task.mjs');
  const {registerOptimization} = await import('../src/tools/optimization.mjs');
  const design = {config: 'settings/implementation.json'};
  const evidence = [{run: 'fixture', path: 'manifest.json'}];
  remember(f.session.taskDir, {kind: 'implementation', run: 'fixture', design, evidence});
  remember(f.session.taskDir, {
    kind: 'implementation',
    run: 'other',
    design: {config: 'other.json'},
    evidence,
  });
  const policy = await f.call('eda_repair_policy', {repair_changes: {}});
  const proposal = policy.readmission_repair;
  assert.deepEqual(proposal.restart_after_review, {
    name: 'eda_restart',
    arguments: {design, reason: proposal.reason},
  });
  let restart, admission;
  registerOptimization({
    register(tool, run) {
      if (tool.name === 'eda_restart') restart = run;
    },
    async beginRun(args) {
      admission = args;
      return {started: true};
    },
  });
  const result = await restart(proposal.restart_after_review.arguments, {
    exec: f.exec,
    session: f.session,
  });
  assert.equal(result.mode, 're-admission');
  assert.deepEqual(admission.design, design);
  assert.equal(admission.recovery_checkpoint, undefined);
  assert.equal(admission.recovery_reason, proposal.reason);
});

test('parameter catalog and readmission enforce an explicitly fixed timing contract', async (t) => {
  const f = await fixture(t);
  await f.session.prepareWorkspace();
  const {confirmRequirements} = await import('../../../../engine/runner/task.mjs');
  confirmRequirements(f.session.taskDir, {
    functionalSpec: 'fixed timing fixture',
    period: 10,
    sdcPolicy: 'fixed',
  });
  await f.start();
  const keys = ['CORE_UTILIZATION', 'PLACE_DENSITY', 'CLOCK_PERIOD', 'PNR_SDC_FILE'];
  const catalog = await f.call('eda_repair_policy', {parameters: keys});
  assert.deepEqual(catalog.plan.frozen, ['CLOCK_PERIOD']);
  assert.deepEqual(catalog.plan.readmission, ['PNR_SDC_FILE']);
  assert.equal(catalog.parameters.CORE_UTILIZATION.stage, 'floorplan');
  assert.equal(catalog.parameters.PLACE_DENSITY.stage, 'placement');
  const frozen = await f.call('eda_restart', {changes: {CLOCK_PERIOD: 20}});
  assert.equal(frozen.failure_category, 'frozen_task_parameter');
  const readmission = await f.call('eda_restart', {changes: {PNR_SDC_FILE: 'dir::changed.sdc'}});
  assert.equal(readmission.failure_category, 'readmission_required');
  const unsupported = await f.call('eda_restart', {
    changes: {PLACE_PINS_ARGS: '-min_distance_in_tracks 1'},
  });
  assert.equal(unsupported.failure_category, 'unsupported_implementation_parameter');
  assert.match(unsupported.instruction, /IO_PIN_MIN_DISTANCE_TRACKS/);
  const {readmissionConfig, validateImplementationPatch} = await import(
    '../../../../engine/runner/implementation-changes.mjs'
  );
  const base = {CLOCK_PERIOD: 10, PDK: 'nangate45', PLACE_DENSITY: 0.55};
  const upsize = {ELECTRICAL_UPSIZE: [{instance: 'driver', from: 'NOR3_X2', to: 'NOR3_X4'}]};
  assert.equal(validateImplementationPatch(base, upsize).earliestStage, 'route');
  assert.deepEqual(readmissionConfig(base, {...base, ...upsize}), {...base, ...upsize});
  assert.throws(
    () => validateImplementationPatch({...base, ADDITIONAL_DONT_USE_CELLS: ['NOR3_X4']}, upsize),
    /INVALID_IMPLEMENTATION_VALUE/,
  );
  assert.throws(
    () =>
      validateImplementationPatch(base, {
        ELECTRICAL_UPSIZE: [{instance: 'driver', from: 'NOR3_X2', to: 'NAND3_X4'}],
      }),
    /INVALID_IMPLEMENTATION_VALUE/,
  );
  assert.equal(validateImplementationPatch(base, {PLACE_DENSITY: 0.6}).earliestStage, 'placement');
  assert.equal(
    validateImplementationPatch(base, {IO_PIN_MIN_DISTANCE_TRACKS: 1}).earliestStage,
    'placement',
  );
  assert.throws(
    () => validateImplementationPatch(base, {IO_PIN_MIN_DISTANCE_TRACKS: 1.5}),
    /INVALID_IMPLEMENTATION_VALUE/,
  );
  assert.throws(
    () => validateImplementationPatch(base, {PLACE_DENSITY: 100}),
    /INVALID_IMPLEMENTATION_VALUE/,
  );
  assert.throws(
    () => readmissionConfig(base, {...base, CLOCK_PERIOD: 11}),
    /FROZEN_TASK_PARAMETER/,
  );
});

test('attempt ledger refreshes verdicts and verifies transfer without claiming a held-out split', async (t) => {
  const f = await fixture(t);
  const original = await f.start();
  const heldout = await f.start({tag: 'heldout', begin: {tag: 'heldout'}});
  const task = f.session.task();
  const {artifactReference} = await import('../src/session-artifacts.mjs');
  const {hypothesisFingerprint} = await import('../src/repair-candidates.mjs');
  const {digest} = await import('../../../../engine/runner/project.mjs');
  const changes = {GRT_ANTENNA_ITERS: 20};
  const hypothesis = {
    cause: 'Additional repair iterations remove electrical violations',
    expected: {metric: 'slewViolations', min_gain: 1},
    guardrails: [{metric: 'setupNs', max_regression: 0.1}],
  };
  const write = (tag, relative, value) => {
    const file = path.join(f.runs.engineRunDir(f.root, tag), relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const createRun = (tag, top, terminal, rtlHash, priorTag, transferFrom) => {
    const identity = {
      id: task.id,
      version: task.version,
      verificationPolicy: 'physical-signoff',
      rtlHashes: {'top.v': rtlHash},
    };
    const config = {DESIGN_NAME: top, CLOCK_PERIOD: 10, PDK: 'nangate45', GRT_ANTENNA_ITERS: 10};
    write(tag, 'manifest.json', {
      task: identity,
      controller: {'engine.py': 'controller-hash'},
      tool_identity: {image_id: 'fixed'},
      admitted_config: config,
    });
    write(tag, 'desktop-task.json', {harness: {supersedes: priorTag}});
    write(tag, 'status.json', {attempt: 2});
    for (const [attempt, setup, slew] of [
      [1, 0.494, 4],
      [2, terminal?.setup ?? 0.6, 0],
    ]) {
      const folder = 'attempt-0' + attempt;
      write(tag, folder + '/input/task-requirements.json', identity);
      write(tag, folder + '/input/config.json', attempt === 1 ? config : {...config, ...changes});
      write(tag, folder + '/input-lock.json', {
        'config.json': digest(
          path.join(f.runs.engineRunDir(f.root, tag), folder, 'input/config.json'),
        ),
      });
      write(tag, folder + '/input/runs/flow/final/metrics.json', {
        'timing__setup__ws__corner:ss': setup,
        'timing__hold__ws__corner:ss': 0.1,
        'design__max_slew_violation__count__corner:ss': slew,
        'design__max_cap_violation__count__corner:ss': 0,
      });
      write(tag, folder + '/verdict.json', {
        passed: attempt === 2 && !terminal?.failed,
        result_status: attempt === 2 && !terminal?.failed ? 'PASS' : 'FAIL',
        verification_policy: 'physical-signoff',
        physical_pass: true,
        timing_pass: !terminal?.failed,
        metrics_sha256: digest(
          path.join(f.runs.engineRunDir(f.root, tag), folder, 'input/runs/flow/final/metrics.json'),
        ),
      });
    }
    const reuse =
      tag === 'heldout'
        ? {source_attempt: 1, completed: 3, manifest_sha256: 'sealed'}
        : {source_attempt: 'attempt-01', count: 3, checkpoint_sha256: 'sealed'};
    write(tag, 'attempt-02/checkpoint-reuse.json', {source_run: tag, ...reuse});
    write(tag, 'repair-attempts.json', [
      {
        attempt: 2,
        diff: changes,
        hypothesis: transferFrom ? {...hypothesis, transferFrom} : hypothesis,
        comparison: {attempt: 1, stage: 'placement', sha256: 'sealed'},
      },
    ]);
  };
  createRun('fixture', 'original', null, 'rtl-source', null, null);
  const transferFrom = {
    tag: 'fixture',
    attempt: 2,
    evidenceId: artifactReference('repair-attempts.json', 'fixture').evidenceId,
    fingerprint: hypothesisFingerprint(hypothesis, changes),
    changes,
  };
  createRun('heldout', 'new_design', null, 'rtl-holdout', 'fixture', transferFrom);
  const summary = await f.call('task_attempts', {limit: 10});
  assert.equal(summary.total, 4);
  assert.equal(summary.budget.attempts.used, 4);
  const first = summary.attempts.find((row) => row.runId === original && row.attempt === 1);
  assert.equal(first.failure.category, 'independent_acceptance_failed');
  const repaired = summary.attempts.find((row) => row.runId === heldout && row.attempt === 2);
  assert.equal(repaired.hypothesis.transfer.status, 'validated-on-different-design');
  assert.deepEqual(repaired.reused.stages, ['synthesis', 'floorplan', 'placement']);
  assert.equal(repaired.reused.sourceAttempt, 1);
  assert.deepEqual(repaired.config.changes, [{key: 'GRT_ANTENNA_ITERS', before: 10, after: 20}]);
  assert.equal(repaired.delta.deltas.slewViolations, 4);
  assert.match(
    (await f.call('eda_read', {evidence_id: repaired.metricEvidence.evidenceId})).text,
    /0\.6/,
  );
  const continued = await f.call('eda_recover', {run: heldout});
  assert.equal(continued.attemptLedger.total, 4);
  assert.equal((await f.call('task_memory')).attemptLedger.total, 4);
  // Reverification can publish only a new verdict, without changing run status.
  write('heldout', 'attempt-02/verdict.json', {
    passed: false,
    result_status: 'FAIL',
    failure_categories: ['audit-rejection'],
  });
  const rejected = (await f.call('task_attempts', {limit: 10})).attempts.find(
    (row) => row.runId === heldout && row.attempt === 2,
  );
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.hypothesis.transfer.status, 'unvalidated');
  const ledger = path.join(f.session.taskDir, 'attempt-ledger.json');
  assert.ok(fs.existsSync(ledger));
  fs.unlinkSync(ledger);
  createRun(
    'heldout',
    'new_design',
    {setup: -2.531, failed: true},
    'rtl-holdout',
    'fixture',
    transferFrom,
  );
  const aggregated = path.join(f.runs.engineRunDir(f.root, 'heldout'), 'repair-attempts.json');
  write('heldout', 'attempt-02/attempt-change.json', JSON.parse(fs.readFileSync(aggregated))[0]);
  fs.unlinkSync(aggregated);
  const rebuilt = (await f.call('task_attempts', {limit: 10})).attempts.find(
    (row) => row.runId === heldout && row.attempt === 2,
  );
  assert.equal(rebuilt.delta.outcome, 'tradeoff');
  assert.equal(rebuilt.hypothesis.transfer.status, 'refuted');
  assert.equal(rebuilt.hypothesis.counterexample.evidenceId, rebuilt.metricEvidence.evidenceId);
});

test('cancel is processed during an in-flight action, not only between actions', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const pending = f.runs
    .sendRunRequest(f.session, id, 'stage', {name: 'route', delayMs: 15000})
    .catch((error) => error);
  const deadline = Date.now() + 5000;
  while (f.runs.readRun(f.session, id).state.action !== 'stage' && Date.now() < deadline)
    await delay(30);
  assert.equal(f.runs.readRun(f.session, id).state.action, 'stage');
  const cancelled = await f.runs.cancelRun(f.session, id, {waitMs: 5000});
  assert.equal(cancelled.status, 'cancelled');
  assert.ok((await pending) instanceof Error);
});

test('idle cleanup preserves acceptance and never becomes an execution error', async (t) => {
  for (const rejected of [false, true]) {
    const f = await fixture(t);
    const id = await f.start({idleMs: 1000});
    if (rejected) {
      await f.runs.sendRunRequest(f.session, id, 'verify', {forceFail: true});
      await f.runs.sendRunRequest(f.session, id, 'review', {phase: 'failure'});
    } else {
      await f.runs.sendRunRequest(f.session, id, 'stage', {delayMs: 1200});
      await delay(250);
      assert.equal(f.runs.readRun(f.session, id).live, true, 'long action time is not idle time');
    }
    const deadline = Date.now() + 6000;
    let run;
    do {
      run = f.runs.readRun(f.session, id);
      if (run.status === 'closed') break;
      await delay(50);
    } while (Date.now() < deadline);
    assert.equal(run.status, 'closed');
    assert.equal(run.state.closeReason, 'idle-timeout');
    assert.equal(run.state.lastError ?? null, null);
    assert.equal(run.state.engineState.current_verdict?.passed ?? null, rejected ? false : null);
    const parked = await f.call('eda_status', {run: id});
    assert.equal(parked.run.executorStatus, 'released');
    assert.equal(parked.run.taskStatus, rejected ? 'diagnosing' : 'ready');
    const continued = rejected
      ? await f.call('eda_restart', {changes: {CORE_UTILIZATION: 25}, reason: 'test'})
      : await f.call('eda_advance', {run: id});
    assert.equal(rejected ? continued.attempt : continued.state.attempt, rejected ? 2 : 1);
    const restored = f.runs.readRun(f.session, id);
    assert.equal(restored.state.resumeAvailable, false);
    assert.equal(restored.state.engineState.attempt, rejected ? 2 : 1);
  }
});

test('progress reminders follow actual stages, checkpoints and operation state', async () => {
  const {installRunProgress} = await import('../src/run-progress.mjs');
  const hooks = new Map();
  installRunProgress(
    {on: (name, fn) => hooks.set(name, fn)},
    {
      forExec: () => {
        throw Error('fixture');
      },
    },
  );
  const agent = {};
  const call = (name, state, extra = {}) =>
    hooks.get('tools/post-execute')(
      {agent, name, arguments: {}},
      {value: {state, ...extra}},
      async () => ({kind: 'accept'}),
    );
  for (const [index, phase] of ['synthesis', 'floorplan', 'placement'].entries())
    assert.equal(
      (await call('eda_advance', {attempt: 1, phase, physical_stage_index: index + 1}))
        .additionalContexts,
      undefined,
    );
  for (let i = 0; i < 8; i++)
    assert.equal((await call('eda_status', {})).additionalContexts, undefined);
  const frozen = {phase: 'placement', attempt: 1, checkpoint: {sha256: 'test'}};
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await call('eda_advance', frozen, {blocked: true})).additionalContexts,
      undefined,
    );
  assert.equal((await call('eda_advance', frozen, {blocked: true})).additionalContexts.length, 1);
  assert.equal((await call('eda_advance', frozen, {running: true})).additionalContexts, undefined);
  assert.equal((await call('eda_advance', frozen, {blocked: true})).additionalContexts, undefined);
});

test('electrical improvement with setup regression remains a tradeoff', async () => {
  const {compareRepairObservations} = await import('../src/repair-candidates.mjs');
  const metric = (value) => ({value, corners: ['ss', 'tt']});
  const baseline = {
    setupNs: metric(0.494),
    holdNs: metric(0.1),
    slewViolations: metric(3),
    capViolations: metric(2),
  };
  const next = {
    setupNs: metric(-2.531),
    holdNs: metric(0.1),
    slewViolations: metric(0),
    capViolations: metric(0),
  };
  const result = compareRepairObservations(baseline, next, {
    expected: {metric: 'slewViolations', min_gain: 1},
    guardrails: [{metric: 'setupNs', max_regression: 0.1}],
  });
  assert.equal(result.outcome, 'tradeoff');
  assert.equal(result.hypothesisStatus, 'refuted');
  assert.ok(result.deltas.setupNs < -3);
});

test('reattaching legacy exhausted sessions removes the fixed repair quota', async (t) => {
  const f = await fixture(t);
  f.session.persist({remainingAttempts: 0});
  const {SessionStore} = await import('../src/state.mjs');
  const store = new SessionStore({workspace: f.root});
  t.after(() => store.dispose());
  const restored = store.forExec({agent: {id: 'fixture', session: {header: {cwd: f.root}}}});
  assert.equal(restored.remainingAttempts, null);
  assert.equal(JSON.parse(fs.readFileSync(restored.sessionFile)).remainingAttempts, null);
});

test('a late successful verifier response cannot overwrite cancellation', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  const pending = f.runs
    .sendRunRequest(f.session, id, 'verify', {delayMs: 200})
    .catch((error) => error);
  const deadline = Date.now() + 5000;
  while (f.runs.readRun(f.session, id).state.action !== 'verify' && Date.now() < deadline)
    await delay(10);
  assert.equal(f.runs.readRun(f.session, id).state.action, 'verify');
  const cancelled = await f.runs.cancelRun(f.session, id, {waitMs: 5000});
  assert.equal(cancelled.status, 'cancelled');
  assert.ok((await pending) instanceof Error);
  assert.notEqual(f.runs.readRun(f.session, id).state.verdict?.passed, true);
});

test('a cancelled failed run can complete its mandatory failure review through the registered tool', async (t) => {
  const f = await fixture(t);
  const id = await f.start();
  await f.runs.sendRunRequest(f.session, id, 'verify', {forceFail: true});
  await f.runs.cancelRun(f.session, id, {waitMs: 5000});
  const job = f.runs.engineRunDir(f.root, 'fixture');
  fs.mkdirSync(path.join(job, 'attempt-01'), {recursive: true});
  fs.writeFileSync(
    path.join(job, 'attempt-01', 'failure.log'),
    'Frozen functional marker was missing\n',
  );
  const result = await f.call('eda_review', {
    phase: 'failure',
    findings: 'Missing simulation pass marker; preserve original evidence.',
    evidence_refs: ['attempt-01/failure.log'],
  });
  assert.equal(result.stopped, true);
  const run = f.runs.readRun(f.session, id);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.live, false);
  assert.equal(run.state.engineState.current_verdict.passed, false);
  assert.deepEqual(run.state.engineState.reviewed, ['failure']);
  await assert.rejects(
    f.call('eda_review', {
      phase: 'signoff',
      findings: 'Cannot advance',
      evidence_refs: ['attempt-01/failure.log'],
    }),
    /run unavailable/,
  );
});

test('read-model recovery waits for the first heartbeat and expires the startup lease', async (t) => {
  const f = await fixture(t),
    id = 'run-startup-race',
    paths = f.runs.runPaths(f.session, id),
    now = Date.now();
  fs.mkdirSync(paths.dir, {recursive: true});
  fs.writeFileSync(
    paths.runFile,
    JSON.stringify({runId: id, tag: 'startup-race', createdAt: new Date(now).toISOString()}),
  );
  const pending = f.runs.recoverRun(f.session, id, {now: now + 10, alive: () => false});
  assert.equal(pending.status, 'starting');
  assert.equal(pending.live, false);
  assert.equal(fs.existsSync(paths.stateFile), false);
  assert.equal(fs.existsSync(paths.recoveryFile), false);
  fs.writeFileSync(
    paths.stateFile,
    JSON.stringify({status: 'starting', actions: [], supervisorPid: 1234}),
  );
  assert.equal(f.runs.recoverRun(f.session, id, {now: now + 20, alive: () => true}).live, true);
  const killed = [];
  const expired = f.runs.recoverRun(f.session, id, {
    now: now + 30001,
    alive: () => false,
    kill: (pid) => killed.push(pid),
  });
  assert.equal(expired.status, 'interrupted');
  assert.deepEqual(killed, [1234]);
});

test('aggressive projection reads cannot interrupt an ordinary supervisor launch', async (t) => {
  const f = await fixture(t);
  let recovered = [];
  const poll = setInterval(() => {
    try {
      recovered.push(...f.runs.listRuns(f.session));
    } catch {}
  }, 2);
  try {
    const id = await f.start();
    assert.equal(f.runs.readRun(f.session, id).live, true);
    assert.ok(!recovered.some((r) => r.status === 'interrupted'));
    assert.equal(fs.existsSync(f.runs.runPaths(f.session, id).recoveryFile), false);
  } finally {
    clearInterval(poll);
  }
});

test('a late child cannot resurrect a sparse terminal recovery record', async (t) => {
  const f = await fixture(t),
    dir = path.join(f.root, 'late-child');
  fs.mkdirSync(dir);
  const stateFile = path.join(dir, 'state.json'),
    state = {status: 'interrupted', reason: 'original recovery'};
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const config = path.join(dir, 'supervisor.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      stateFile,
      requestsDir: path.join(dir, 'requests'),
      responsesDir: path.join(dir, 'responses'),
      supervisorLog: path.join(dir, 'supervisor.log'),
    }),
  );
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../../../engine/runner/supervisor.mjs'), config],
    {windowsHide: true, encoding: 'utf8', timeout: 5000},
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), state);
});

test('initial admission correction preserves contracts with unknown prior execution', async (t) => {
  const f = await fixture(t);
  const source = path.join(f.root, 'fixture.v');
  fs.writeFileSync(source, 'module fixture; endmodule');
  await f.session.prepareWorkspace();
  const {confirmRequirements} = await import('../../../../engine/runner/task.mjs');
  const task = confirmRequirements(f.session.taskDir, {
    functionalSpec: 'lifecycle fixture',
    period: 10,
  });
  task.requirements = {definition: task.definition};
  fs.writeFileSync(path.join(f.session.taskDir, 'task.json'), JSON.stringify(task));
  const paths = f.runs.runPaths(f.session, 'run-frozen');
  fs.mkdirSync(paths.dir, {recursive: true});
  fs.writeFileSync(
    paths.runFile,
    JSON.stringify({runId: 'run-frozen', tag: 'fixture', sessionId: f.session.sessionId}),
  );
  fs.writeFileSync(
    paths.stateFile,
    JSON.stringify({
      status: 'closed',
      actions: [{action: 'begin'}],
      engineState: {phase: 'input_frozen', attempt: 1, stage_index: 0},
    }),
  );
  const trace = path.join(f.session.traceDir, 'trajectory.jsonl');
  fs.mkdirSync(f.session.traceDir, {recursive: true});
  fs.writeFileSync(
    trace,
    JSON.stringify({
      task_id: task.id,
      task_version: task.version,
      mutating: true,
      tool: 'retired_executor',
    }) + '\n',
  );
  const args = {
    expected_version: task.version,
    reason: 'Correct the initial snapshot',
    evidence_refs: ['project:fixture.v'],
  };
  await assert.rejects(f.call('task_correct_admission', args), /ADMISSION_ALREADY_EXECUTED/);
  assert.equal(f.session.task().version, task.version);
  fs.writeFileSync(trace, '');
  await assert.rejects(
    f.call('task_correct_admission', {...args, evidence_refs: ['ev1-invalid']}),
    /ADMISSION_PROJECT_EVIDENCE_REQUIRED/,
  );
  const corrected = await f.call('task_correct_admission', args);
  assert.equal(corrected.corrected, true);
  assert.equal(corrected.task.version, task.version + 1);
});

test('eda_read resolves deferred SSH reports by owned path and evidence ID, keeping large or binary files deferred', async (t) => {
  const f = await fixture(t);
  await f.session.prepareWorkspace();
  const {confirmRequirements} = await import('../../../../engine/runner/task.mjs');
  confirmRequirements(f.session.taskDir, {functionalSpec: 'Review SSH reports.', period: 10});
  const id = 'run-ssh-reports',
    tag = 'ssh-reports';
  const paths = f.runs.runPaths(f.session, id);
  const job = f.runs.engineRunDir(f.root, tag);
  const engine = path.join(f.root, 'desktop', 'eda');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  write(paths.runFile, {runId: id, tag, begin: {flowProfile: {runtime: 'ssh'}}});
  write(paths.stateFile, {status: 'completed', engineState: {attempt: 1}});
  write(path.join(job, 'status.json'), {attempt: 1});
  // Exercise the real diagnostic launcher with a local stand-in, no network.
  for (const name of require('../../../../engine/runner/engine-inventory.json'))
    write(path.join(engine, name), '');
  write(
    path.join(engine, 'orfs_ssh_bridge.py'),
    [
      'import json, sys',
      'from pathlib import Path',
      'action, profile, inventory, tag, relative = sys.argv[1:]',
      'assert action == "--artifact" and tag == "ssh-reports"',
      'file = Path(__file__).parent / ".runtime" / "runs" / tag / relative',
      'file.parent.mkdir(parents=True,exist_ok=True)',
      'with file.open("x") as stream: stream.write("verified text")',
      'print(json.dumps({"path":relative}))',
    ].join('\n'),
  );
  const prefix = 'attempt-01/stages/01-synthesis/outputs/';
  const report = prefix + 'reports/synth_check.txt',
    stats = prefix + 'reports/synth_stat.txt',
    log = prefix + 'logs/1_2_yosys.log';
  const large = 'attempt-01/route.log',
    binary = 'attempt-01/layout.odb',
    final = 'attempt-01/input/runs/flow/final/gds/design.gds';
  write(path.join(job, 'ssh-artifacts.json'), {
    files: [
      ...[report, stats, log, binary].map((path) => ({path, bytes: 13})),
      {path: large, bytes: 1024 * 1024 + 1},
    ],
    deferredFinal: [{path: final, bytes: 32 * 1024 * 1024}],
  });
  const {artifactReference} = await import('../src/session-artifacts.mjs');
  const first = await f.call('eda_read', {run: id, path: report, offset: 0, limit: 8});
  assert.equal(first.text, 'verified');
  assert.equal(first.evidenceId, artifactReference(report, tag).evidenceId);
  const delivered = await f.call('eda_present', {
    files: [{evidenceId: first.evidenceId, path: first.path, sha256: first.sha256}],
  });
  assert.equal(delivered.files[0].path, path.basename(report));
  assert.equal(delivered.files[0].evidenceId, first.evidenceId);
  assert.doesNotMatch(JSON.stringify(delivered), /\.runtime/);
  await assert.rejects(
    f.call('eda_present', {files: [{evidenceId: first.evidenceId, path: stats}]}),
    /does not match/,
  );
  assert.equal(
    (await f.call('eda_read', {evidence_id: first.evidenceId, offset: first.nextOffset})).text,
    ' text',
  );
  assert.equal(
    (await f.call('eda_read', {evidence_id: artifactReference(stats, tag).evidenceId})).text,
    'verified text',
  );
  assert.equal(
    (await f.call('eda_run_report', {run: tag, path: log.slice('attempt-01/'.length)})).text,
    'verified text',
  );
  const metadata = await f.call('eda_artifact', {run: id, path: final});
  assert.equal(metadata.failure_category, 'remote_evidence_deferred');
  assert.equal(metadata.next_action.arguments.path, final);
  for (const file of [large, binary, final]) {
    const deferred = await f.call('eda_read', {run: id, path: file});
    assert.deepEqual(deferred.next_action, {
      name: 'eda_ssh_evidence',
      arguments: {run: id, action: 'download', path: file},
    });
    assert.ok(!fs.existsSync(path.join(job, file)));
  }
  assert.equal(
    (await f.call('eda_read', {run: id, path: prefix + 'missing.txt'})).failure_category,
    'evidence_not_found',
  );
  await assert.rejects(
    f.call('eda_read', {run: 'unowned', path: report}),
    /SESSION_ISOLATION_REQUIRED/,
  );
});

test('a local SSH log tail cannot serve as durable remote review evidence', async (t) => {
  const f = await fixture(t);
  await f.start({
    begin: {tag: 'fixture', model_supervised: true, flowProfile: {id: 'orfs'}},
  });
  const job = f.runs.engineRunDir(f.root, 'fixture');
  fs.mkdirSync(path.join(job, 'attempt-01'), {recursive: true});
  fs.writeFileSync(path.join(job, 'attempt-01/ssh-live.log'), 'synthesis.log\nprogress only');
  const live = await f.call('eda_read', {
    run: 'fixture',
    path: 'attempt-01/ssh-live.log',
    limit: 13,
  });
  assert.equal(live.text, 'progress only');
  assert.equal(live.transient, true);
  assert.equal(live.reviewEligible, false);
  assert.equal(live.evidenceId, undefined);
  assert.match(live.instruction, /eda_review\.evidence_refs.*stageReceipt\.evidence/);
  assert.deepEqual(live.next_action, {
    name: 'eda_evidence',
    arguments: {run: 'fixture', attempt: 1, stage: 'synthesis'},
  });
  const result = await f.call('eda_review', {
    phase: 'input',
    findings: 'Review the transient tail',
    evidence_refs: ['attempt-01/ssh-live.log'],
    decision: {action: 'inspect', reason: 'Check inputs'},
  });
  assert.equal(result.failure_category, 'transient_review_evidence');
  assert.equal(result.next_action.name, 'eda_evidence');
  assert.equal(result.stageExecution, undefined);
});

test('model stage review submits one durable action even when the model ends its turn', async (t) => {
  const f = await fixture(t);
  const run = await f.start({
    begin: {tag: 'fixture', model_supervised: true, flowProfile: {id: 'orfs'}},
  });
  f.events.push({type: 'step/start', seq: 12});
  const review = {
    phase: 'input',
    findings: 'Inputs verified',
    decision: {action: 'stage', stage: 'synthesis', reason: 'Inputs verified'},
  };
  const {installRunProgress} = await import('../src/run-progress.mjs');
  const notices = [];
  const hooks = new Map();
  f.exec.agent.steer = (message) => notices.push(message);
  f.exec.agent.ctx = {effect: (dispose) => t.after(dispose)};
  installRunProgress({on: (name, fn) => hooks.set(name, fn)}, {forExec: () => f.session});
  hooks.get('agent/created')({agent: f.exec.agent});
  const first = await f.call('eda_review', review, {callId: 'review-input'});
  assert.equal(first.stageExecution.executionStatus, 'succeeded', JSON.stringify(first));
  assert.equal(first.stageExecution.stage, 'synthesis');
  assert.notEqual(first.operationId, first.stageExecution.operationId);
  const replay = await f.call('eda_review', review, {callId: 'review-input'});
  assert.deepEqual(replay.stageExecution, first.stageExecution);
  const explicit = await f.call('eda_advance', {run}, {callId: 'explicit-advance'});
  assert.equal(explicit.originalOperationId, first.stageExecution.operationId);
  const record = f.runs.readRun(f.session, run);
  assert.equal(record.state.actions.filter((row) => row.action === 'advance').length, 1);
  const op = await f.call('eda_operation', {operation_id: first.stageExecution.operationId});
  assert.equal(op.actions.length, 1);
  assert.equal(op.actions[0].action, 'advance');
  assert.equal(first.stageExecution.actionId, op.actions[0].requestId);
  const parent = await f.call('eda_operation', {
    operation_id: first.operationId,
    include_result: true,
  });
  assert.deepEqual(parent.result.stageExecution, first.stageExecution);
  const deadline = Date.now() + 6500;
  while (!notices.length && Date.now() < deadline) await delay(50);
  assert.equal(notices[0]?.source.summary, 'eda-completed-' + first.stageExecution.operationId);
  const inspect = await f.call(
    'eda_review',
    {...review, decision: {action: 'inspect', reason: 'Examine timing'}},
    {callId: 'review-inspect'},
  );
  assert.equal(inspect.stageExecution, undefined);
  const finalReview = await f.call(
    'eda_review',
    {
      phase: 'signoff',
      findings: 'Ready for verification',
      decision: {action: 'verify', reason: 'Check independent acceptance'},
    },
    {callId: 'review-verify'},
  );
  assert.equal(finalReview.stageExecution.stage, 'verify');
  assert.equal(finalReview.stageExecution.executionStatus, 'succeeded');
});

test('a paused run and an operator review do not implicitly submit a model stage', async (t) => {
  const f = await fixture(t);
  const run = await f.start({
    begin: {tag: 'fixture', model_supervised: true, flowProfile: {id: 'orfs'}},
  });
  const review = {
    phase: 'input',
    findings: 'Inputs verified',
    decision: {action: 'stage', stage: 'synthesis', reason: 'Inputs verified'},
  };
  const {apiOperationContext} = await import('../src/api-context.mjs');
  const manual = await apiOperationContext.run({}, () =>
    f.call('eda_review', review, {callId: 'api-review'}),
  );
  assert.equal(manual.source, 'external-api');
  assert.equal(manual.stageExecution, undefined);
  await f.runs.sendRunRequest(f.session, run, 'pause');
  f.events.push({type: 'step/start', seq: 15});
  const paused = await f.call('eda_review', review, {callId: 'paused-review'});
  assert.equal(paused.stageExecution.executionStatus, 'failed');
  assert.match(paused.stageExecution.reason, /no longer available/);
  assert.equal(
    f.runs.readRun(f.session, run).state.actions.filter((row) => row.action === 'advance').length,
    0,
  );
});

test('unattended SSH detach reconciles once through the registered recovery tool', async (t) => {
  const f = await fixture(t);
  const {supervisedRecovery} = await import('../src/supervised-recovery.mjs');
  const job = f.runs.engineRunDir(f.root, 'fixture');
  const runId = await f.start({
    begin: {
      tag: 'fixture',
      model_supervised: true,
      verificationPolicy: 'physical-signoff',
      flowProfile: {id: 'orfs', runtime: 'ssh'},
    },
    bridgeCommand: [
      process.execPath,
      path.join(__dirname, 'fixtures/fake-bridge.mjs'),
      '--detach-ssh',
      job,
    ],
  });
  f.events.push({type: 'step/start', seq: 1});
  const review = await f.call(
    'eda_review',
    {
      phase: 'input',
      findings: 'Frozen input verified',
      decision: {action: 'stage', stage: 'synthesis', reason: 'Inputs verified'},
    },
    {callId: 'initial-review'},
  );
  assert.equal(review.stageExecution.executionStatus, 'unknown');
  const run = f.runs.readRun(f.session, runId);
  assert.equal(run.state.closeReason, 'ssh-detached');
  f.events.push({type: 'turn/end', data: {reason: {kind: 'completed'}}});
  let now = 1000,
    launch;
  const options = {
    agent: f.exec.agent,
    session: f.session,
    store: f.store,
    signal: f.exec.signal,
    now: () => now,
    reattach: (...args) => (launch = f.reattach(...args)),
  };
  const tick = supervisedRecovery(options);
  const file = path.join(run.paths.dir, 'automatic-recovery.json');
  for (const access of ['read-only', 'confirm', 'workspace-write', 'auto-review']) {
    supervisedRecovery({...options, store: {access}})(run, null, 'version');
  }
  for (const guard of [
    {pauseRequested: true},
    {cancelSource: 'user'},
    {batchWait: {}},
    {previousStatus: 'cancelling'},
  ]) {
    tick({...run, state: {...run.state, ...guard}}, null, 'version');
  }
  tick({...run, run: {...run.run, taskVersion: -1}}, null, 'version');
  fs.writeFileSync(run.paths.controlFile, JSON.stringify({action: 'cancel'}));
  tick(run, null, 'version');
  fs.rmSync(run.paths.controlFile);
  assert.equal(fs.existsSync(file), false);
  tick(run, null, 'version');
  now += 5500;
  tick(run, null, 'version');
  tick(run, null, 'version');
  await delay(1);
  assert.ok(launch);
  const result = await launch;
  assert.equal(result.reattaching, true);
  assert.equal(f.questions(), 0);
  fs.writeFileSync(path.join(job, 'resume-ready'), 'ready');
  const end = Date.now() + 5000;
  let active;
  do {
    await delay(25);
    active = f.runs.readRun(f.session, runId);
  } while (active.state.status !== 'idle' && Date.now() < end);
  assert.equal(active.state.status, 'idle');
  assert.equal(active.state.engineState.stage_index, 1);
  assert.equal(active.state.actions.filter((row) => row.action === 'restore').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).ssh.count, 1);
  const op = await f.call('eda_operation', {operation_id: review.stageExecution.operationId});
  assert.equal(op.executionStatus, 'succeeded');
  assert.equal(op.actions.length, 1);
});

test('idle watchdog survives restart and follows only the unconsumed current supervised receipt', async (t) => {
  const f = await fixture(t);
  const {supervisedRecovery} = await import('../src/supervised-recovery.mjs');
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}});
  const run = f.runs.readRun(f.session, id);
  const sent = [];
  let now = 1000;
  const agent = f.exec.agent;
  agent.steer = (message) => sent.push(message);
  const options = {
    agent,
    session: f.session,
    store: f.store,
    signal: f.exec.signal,
    now: () => now,
  };
  const notice = {runId: id, id: 'op-one', version: 'a'};
  const ended = {type: 'turn/end', data: {reason: {kind: 'completed'}}};
  const time = {type: 'user/message', data: {source: {kind: 'time-context'}}};
  f.events.push(
    {
      type: 'user/message',
      data: {source: {kind: 'eda-execution', summary: 'eda-completed-op-one'}},
    },
    time,
    {type: 'tool/call', data: {name: 'eda_inspect'}},
    ended,
    {type: 'telemetry'},
  );
  const tick = (version = 'a') => supervisedRecovery(options)(run, notice, version);
  tick();
  now += 10000;
  tick('other');
  assert.equal(sent.length, 0);
  tick();
  tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content[0].text, /eda_review/);
  run.state.engineState.model_decision = {used: false, decision: {action: 'verify'}};
  f.events.push(
    {type: 'user/message', data: sent[0]},
    time,
    {type: 'tool/call', data: {name: 'eda_review'}},
    ended,
  );
  now += 20000;
  tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1].content[0].text, /eda_advance/);
  now += 100000;
  tick();
  assert.equal(sent.length, 2);
  run.state.engineState.current_verdict = {passed: true, acceptance_id: 'actual'};
  for (const reason of [
    {kind: 'aborted', reason: {kind: 'user'}},
    {kind: 'error', error: {code: 'AUTH'}},
    {kind: 'error', error: {code: 'HTTP_ERROR', status: 401}},
    {kind: 'blocked'},
  ]) {
    f.events.push({type: 'turn/end', data: {reason}});
    tick('b');
    now += 10000;
    tick('b');
  }
  assert.equal(sent.length, 2);
  f.events.push({
    type: 'turn/end',
    data: {reason: {kind: 'error', error: {code: 'HTTP_ERROR', status: 500}}},
  });
  tick('b');
  now += 9000;
  tick('b');
  assert.equal(sent.length, 3);
  assert.match(sent[2].content[0].text, /eda_report/);
  assert.match(sent[2].content[0].text, /model-recovery/);
  f.events.push({type: 'user/message', data: {source: {kind: 'user'}}});
  now += 30000;
  tick('b');
  assert.equal(sent.length, 3);
});

test('completed waits cannot stand in for dispatch, even after idle release', async (t) => {
  const f = await fixture(t);
  const {supervisedRecovery} = await import('../src/supervised-recovery.mjs');
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}, idleMs: 1000});
  const run = f.runs.readRun(f.session, id);
  const agent = f.exec.agent;
  const sent = [];
  agent.steer = (message) => sent.push(message);
  const notice = {runId: id, id: 'op-stage', version: 'cts'};
  let now = 0;
  const tick = supervisedRecovery({
    agent,
    session: f.session,
    store: f.store,
    signal: f.exec.signal,
    now: () => now,
  });
  const ended = {type: 'turn/end', data: {reason: {kind: 'completed'}}};
  f.events.push(
    {
      type: 'user/message',
      data: {source: {kind: 'eda-execution', summary: 'eda-completed-op-stage'}},
    },
    {type: 'tool/call', data: {name: 'wait_agent'}},
    {type: 'tool/result', data: {timedOut: true}},
    {type: 'assistant/message', data: {text: 'Next stage is running'}},
    ended,
  );
  tick(run, notice, 'cts');
  now += 9000;
  for (const patch of [
    {action: 'stage'},
    {pauseRequested: true},
    {batchWait: {}},
    {shutdownStartedAt: 'releasing'},
    {terminalDecision: {}},
    {cancelSource: 'user'},
  ]) {
    tick({...run, state: {...run.state, ...patch}}, notice, 'cts');
  }
  tick(run, notice, 'newer-stage');
  assert.equal(sent.length, 0);
  const deadline = Date.now() + 6000;
  let parked;
  do {
    await delay(40);
    parked = f.runs.readRun(f.session, id);
  } while (parked.status !== 'closed' && Date.now() < deadline);
  assert.equal(parked.state.closeReason, 'idle-timeout');
  tick({...parked, state: {...parked.state, resumeAvailable: false}}, notice, 'cts');
  assert.equal(sent.length, 0);
  tick(parked, notice, 'cts');
  tick(parked, notice, 'cts');
  assert.equal(sent.length, 1);
  assert.match(sent[0].content[0].text, /eda_review/);
  assert.equal(f.runs.readRun(f.session, id).status, 'closed', 'a reminder cannot launch a stage');
  const restored = await f.runs.resumeRun(f.session, id);
  assert.equal(restored.state.shutdownStartedAt, null);
  assert.equal(restored.status, 'idle');
  f.events.push(
    {type: 'user/message', data: sent[0]},
    {type: 'tool/call', data: {name: 'ask_user'}},
    ended,
  );
  now += 30000;
  tick(restored, notice, 'cts');
  assert.equal(sent.length, 1);
});

test('synchronous model receipts recover only within their originating turn and task', async (t) => {
  const f = await fixture(t);
  const {supervisedRecovery} = await import('../src/supervised-recovery.mjs');
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}});
  const run = f.runs.readRun(f.session, id);
  const agent = f.exec.agent;
  const sent = [];
  agent.steer = (message) => sent.push(message);
  let now = 0;
  const tick = supervisedRecovery({
    agent,
    session: f.session,
    store: f.store,
    signal: f.exec.signal,
    now: () => now,
  });
  const ended = {type: 'turn/end', data: {reason: {kind: 'completed'}}};
  f.events.push(
    {type: 'turn/start'},
    {type: 'step/start', seq: 12},
    {type: 'tool/call', data: {name: 'eda_review'}},
    ended,
  );
  run.state.engineState.next_actions = ['review:cts'];
  run.state.actions = [
    {source: 'model', modelStep: f.session.sessionId + ':12', action: 'advance', ok: true},
  ];
  tick(run, null, 'stage');
  now += 9000;
  tick({...run, run: {...run.run, taskVersion: -1}}, null, 'stage');
  tick({...run, status: 'running'}, null, 'stage');
  assert.equal(sent.length, 0);
  tick(run, null, 'stage');
  assert.equal(sent.length, 1);
  now += 20000;
  f.events.push(
    {type: 'turn/start'},
    {type: 'user/message', data: {source: {kind: 'user'}}},
    ended,
  );
  tick(run, null, 'stage');
  assert.equal(sent.length, 1);
});

test('sleep and wake do not kill a live executor before its heartbeat can refresh', async (t) => {
  const f = await fixture(t);
  const id = 'run-1000-sleep';
  const paths = f.runs.runPaths(f.session, id);
  fs.mkdirSync(paths.dir, {recursive: true});
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  write(paths.runFile, {runId: id, tag: 'sleep'});
  write(paths.stateFile, {status: 'running', supervisorPid: 81, action: 'stage'});
  const heartbeat = {pid: 81, bridgePid: 82, at: 1000};
  write(paths.heartbeatFile, heartbeat);
  const killed = [];
  const check = (now) =>
    f.runs.recoverRun(f.session, id, {
      now,
      staleMs: 5000,
      alive: () => true,
      kill: (pid) => killed.push(pid),
    });
  assert.equal(check(3600000).heartbeatPending, true);
  write(paths.heartbeatFile, {...heartbeat, at: 3601000});
  assert.equal(check(3601100).live, true);
  assert.deepEqual(killed, []);
  assert.equal(check(3700000).heartbeatPending, true);
  assert.equal(check(3705100).status, 'interrupted');
  assert.deepEqual(killed.sort(), [81, 82]);
});

test('a supervised verifier PASS remains reviewable after releasing an idle worker', async (t) => {
  const f = await fixture(t);
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}, idleMs: 1000});
  await f.runs.sendRunRequest(f.session, id, 'verify');
  const deadline = Date.now() + 6000;
  let run;
  do {
    await delay(40);
    run = f.runs.readRun(f.session, id);
  } while (!run.terminal && Date.now() < deadline);
  assert.equal(run.state.engineState.current_verdict.passed, true);
  assert.equal(run.status, 'closed');
  assert.equal(f.runs.canResumeRun(run), true);
  const restored = await f.runs.resumeRun(f.session, id);
  assert.equal(restored.state.engineState.current_verdict.passed, true);
  assert.equal(restored.state.actions.filter((row) => row.action === 'verify').length, 1);
});

test('a long SSH outage reattaches the same pending action with backoff and honors cancellation', async (t) => {
  const f = await fixture(t);
  const {supervisedRecovery} = await import('../src/supervised-recovery.mjs');
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}});
  const run = f.runs.readRun(f.session, id);
  run.run.begin.flowProfile = {runtime: 'ssh'};
  run.status = 'interrupted';
  run.live = false;
  run.state = {
    ...run.state,
    status: 'interrupted',
    closeReason: 'ssh-detached',
    resumeAvailable: true,
  };
  const root = f.runs.engineRunDir(f.root, 'fixture');
  fs.mkdirSync(root, {recursive: true});
  const save = (name, value) =>
    fs.writeFileSync(path.join(root, name + '.json'), JSON.stringify(value));
  save('ssh-resume', {
    inputId: 'frozen',
    pending: {key: 'original', request: {action: 'advance', id: 7}},
  });
  save('ssh-status', {state: 'reconnecting', jobId: 'fixture'});
  f.events.push({type: 'turn/end', data: {reason: {kind: 'completed'}}});
  const launches = [];
  let now = 0;
  const tick = supervisedRecovery({
    agent: f.exec.agent,
    session: f.session,
    store: f.store,
    signal: f.exec.signal,
    now: () => now,
    reattach: (runId) => launches.push(runId),
  });
  tick(run);
  for (let i = 1; i <= 5; i++) {
    now += 180000;
    tick(run);
    tick(run);
    await delay(1);
    tick(run);
    assert.deepEqual(launches, Array(i).fill(id));
  }
  save('desktop-control', {action: 'cancel'});
  now += 180000;
  tick(run);
  await delay(1);
  assert.equal(launches.length, 5);
});

test('a durable SSH review outlives the local reply timeout without sending cancel', async (t) => {
  const f = await fixture(t);
  const job = f.runs.engineRunDir(f.root, 'fixture');
  const id = await f.start({
    begin: {tag: 'fixture', model_supervised: true, flowProfile: {runtime: 'ssh'}},
    actionTimeoutMs: 250,
    bridgeCommand: [
      process.execPath,
      path.join(__dirname, 'fixtures/fake-bridge.mjs'),
      '--detach-ssh',
      job,
    ],
  });
  const receipt = await f.runs.sendRunRequest(f.session, id, 'review', {
    phase: 'input',
    delayMs: 600,
  });
  assert.equal(receipt.phase, 'input');
  assert.equal(f.runs.readRun(f.session, id).status, 'idle');
  assert.equal(fs.existsSync(path.join(job, 'desktop-control.json')), false);
});

test('a timed-out wait gets an immediate correction only while the EDA worker is idle', async (t) => {
  const f = await fixture(t);
  const {installRunProgress} = await import('../src/run-progress.mjs');
  const hooks = new Map();
  installRunProgress({on: (name, fn) => hooks.set(name, fn)}, f.store);
  const id = await f.start({begin: {tag: 'fixture', model_supervised: true}});
  const wait = (timedOut) =>
    hooks.get('tools/post-execute')(
      {...f.exec, name: 'wait_agent'},
      {value: {timedOut}},
      async () => ({kind: 'accept'}),
    );
  assert.equal((await wait(false)).additionalContexts, undefined);
  assert.match((await wait(true)).additionalContexts[0].content[0].text, /eda_review/);
  const stage = f.runs.sendRunRequest(f.session, id, 'stage', {name: 'route', delayMs: 600});
  await delay(240);
  assert.equal((await wait(true)).additionalContexts, undefined);
  await stage;
});

test('an admitted idle run cancels without waiting for a stage and remains cancelled', async (t) => {
  const f = await fixture(t);
  const id = await f.start({begin: {tag: 'fixture', flowProfile: {runtime: 'ssh'}}});
  const result = await f.call('eda_cancel', {run_id: id});
  assert.equal(result.cancelled, true);
  assert.equal(result.run.status, 'cancelled');
  assert.equal((await f.call('eda_cancel', {run_id: id})).cancelled, true);
});
