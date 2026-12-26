const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const scope = {owner: 'root', task: 'job', version: 1, hash: 'confirmed'};
test('a summary is bound to the confirmed task and caller before reading evidence', async () => {
  const {createCore} = await import('../agent-core/api.mjs');
  const req = {api: 1, taskId: 'job', version: 1};
  let reads = 0;
  const ports = {
    loadScope: async () => scope,
    canRead: async (s) => s.owner === 'root',
    readSummary: async (s) => {
      reads++;
      return {task: s.task};
    },
  };
  const core = createCore(ports);
  assert.deepEqual(await core.summary(req), {task: 'job'});
  await assert.rejects(core.summary({...req, api: 2}), /CORE_API/);
  await assert.rejects(core.summary({...req, version: 2}), /STALE_SCOPE/);
  await assert.rejects(core.summary({...req, taskId: 'other'}), /STALE_SCOPE/);
  await assert.rejects(
    createCore({...ports, loadScope: () => ({...scope, hash: null})}).summary(req),
    /STALE_SCOPE/,
  );
  await assert.rejects(
    createCore({...ports, canRead: () => false}).summary({...req, owner: 'root'}),
    /DENIED/,
  );
  assert.equal(reads, 1);
});

test('a summary cannot survive task replacement during authorization or a read', async () => {
  const {createCore} = await import('../agent-core/api.mjs');
  for (const boundary of ['authorization', 'read']) {
    let selected = {...scope};
    const core = createCore({
      loadScope: () => selected,
      canRead: () => {
        if (boundary === 'authorization') selected.hash = 'different';
        return true;
      },
      readSummary: () => {
        assert.equal(boundary, 'read');
        selected = {...scope, owner: 'other'};
        return {secret: true};
      },
    });
    await assert.rejects(core.summary({api: 1, taskId: 'job', version: 1}), /STALE_SCOPE/);
  }
});

test('the core public entry loads independently of desktop packages', () => {
  const result = require('node:child_process').spawnSync(
    process.execPath,
    ['scripts/check-core-boundary.mjs'],
    {cwd: path.resolve(__dirname, '..'), encoding: 'utf8'},
  );
  assert.equal(result.status, 0, result.stderr);
});
async function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-core-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
test('transactional state checks revisions, reservations, duplicates and journal recovery', async (t) => {
  const {event, Database} = await import('../agent-core/state/database.mjs');
  const dir = await temp(t);
  const db = new Database(dir, scope);
  const guard = {active: 's'};
  await db.commit([
    event('snapshot', {metrics: {setupNs: 0}}, 's'),
    event('pointer', {value: 's'}, 'active'),
  ]);
  await assert.rejects(db.commit([], {active: 'old'}), /Stale/);
  await assert.rejects(db.commit([], {revision: 3}), /Stale/);
  const msg = event('feedback', {fact: 1}, 'm');
  await db.commit([msg, msg, event('snapshot', {metrics: {setupNs: 99}}, 's')], guard);
  const reserve = {physical: 1};
  const results = await Promise.allSettled(
    ['a', 'b'].map((key) =>
      db.commit([event('reservation', reserve, key), event('outbox', {status: 'pending'}, key)], {
        unique: key,
        reserve,
        limits: {physical: 1},
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(db.commit([], {unique: 'a'}), /Duplicate/);
  const before = await db.view();
  assert.equal(before.snapshot[0].metrics.setupNs, 0);
  assert.equal(before.feedback.length, 1);
  await db.close();
  fs.writeFileSync(path.join(dir, 'state.sqlite'), 'broken database header'.repeat(200));
  const restored = new Database(dir, scope);
  assert.deepEqual(await restored.view(), before);
  await restored.close();
  const other = new Database(dir, {...scope, owner: 'other'});
  await assert.rejects(other.view(), /Wrong task/);
  await other.close();
});
test('physical hypotheses distinguish unknowns, matched gains, guardrail failures and mismatched actions', async () => {
  const {optimizationPatch} = await import('../harness/optimization-binding.mjs');
  const {propose, assess, frontier, delta, termination} = await import(
    '../agent-core/optimization/search.mjs'
  );
  const a = {
    id: 'a',
    stage: 'signoff',
    basis: 'b',
    powerBasis: {
      method: 'fixture',
      measurement_type: 'vectorless',
      activity_assumption: 'default',
      coverage_scope: 'cells',
      expected_corners: ['tt'],
      period_ns: 2,
    },
    accepted: true,
    evidence: [{id: 'receipt'}],
    config: {PLACE_DENSITY: 0.6},
    metrics: {setupNs: 0, holdNs: 0.1, areaUm2: 5, powerW: 3},
  };
  const input = {
    cause: 'density',
    changes: {PLACE_DENSITY: 0.55},
    expected: {metric: 'setupNs', minGain: 0.05},
    evidence: ['receipt'],
    guardrails: [{metric: 'holdNs', maxRegression: 0.01}],
    counterevidence: 'skew',
    falsification: 'no improvement',
  };
  const h = propose(input, a, {}, 'PHY', undefined, optimizationPatch);
  assert.equal(h.earliestStage, 'placement');
  assert.throws(
    () =>
      propose({...input, changes: {CLOCK_PERIOD: 99}}, a, {}, 'PHY', undefined, optimizationPatch),
    /FROZEN/,
  );
  assert.throws(
    () => propose({...input, evidence: ['other']}, a, {}, 'PHY', undefined, optimizationPatch),
    /evidence/,
  );
  const b = {...a, id: 'b', metrics: {...a.metrics, setupNs: 0.08, areaUm2: 4}};
  assert.equal(assess(h, a, b, true).status, 'SUPPORTED');
  assert.equal(assess(h, a, b, false).status, 'INCONCLUSIVE');
  assert.equal(assess(h, a, {...b, metrics: {setupNs: 0.1}}, true).status, 'INCONCLUSIVE');
  assert.equal(assess(h, a, {...b, metrics: {setupNs: 0.1, holdNs: -0.1}}, true).status, 'REFUTED');
  assert.deepEqual(delta(a, {...b, basis: 'other'}), {});
  assert.deepEqual(frontier([a, b, {...a, accepted: false, id: 'bad'}]), ['b']);
  assert.deepEqual(frontier([{...a, metrics: {areaUm2: 1}}]), []);
  assert.deepEqual(frontier([{...a, accepted: false, metrics: {}}]), []);
  assert.equal(termination({noProgress: 3}), 'NO_PROGRESS');
  assert.equal(termination({cancelled: true, accepted: true}), 'CANCELLED');
});
test('delivery never rolls a cumulative limit forward or promotes an unverified candidate', async () => {
  const {promotion} = await import('../agent-core/optimization/search.mjs');
  const a = {id: 'a', area: 100, accepted: true},
    b = {id: 'b', area: 104, accepted: true},
    c = {id: 'c', area: 108, accepted: true};
  const compare = (x, y) => ({
    basis: 'matched',
    improvement: true,
    objectiveDecision: {violations: y.area / x.area > 1.05 ? ['area'] : []},
  });
  assert.equal(promotion(a, a, b, compare).candidate, 'b');
  assert.throws(() => promotion(a, b, c, compare), /limits/);
  assert.throws(() => promotion(a, b, {...c, accepted: false}, compare), /acceptance/);
});
test('native graph overlays and source mapping preserve ambiguity and units', async () => {
  const {DesignGraph, mappings} = await import('../agent-core/perception/graph.mjs');
  const g = new DesignGraph(
    's',
    {
      dbu: 1000,
      objects: [{id: 'instance:i', box: [2, 3, 4, 5]}],
      paths: [{slack: 0, pins: ['i/Y']}],
      edges: [['rtl:1', 'instance:i', 'mapped_to', 'Yosys', 1]],
    },
    {layerCongestion: [['M3', 'HORIZONTAL', 0, 0, 5, 5, 2, 3]]},
  );
  assert.equal(g.query('layout_overlay').paths[0].pins[0].hotspot.ratio, 1.5);
  assert.equal(g.query('graph_trace_origin', {object: 'instance:i'}).edges[0].source, 'Yosys');
  assert.equal(g.meta.dbu, 1000);
  const map = mappings(
    [{id: 'a', origins: ['src']}],
    [
      {id: 'b', origins: ['src']},
      {id: 'c', origins: ['src']},
    ],
  );
  assert.deepEqual(map[0].to, ['b', 'c']);
  assert.ok(map[0].confidence < 1);
});
test('persists only complete journal lines and refuses conflicting verified history', async (t) => {
  const {Database, event} = await import('../agent-core/state/database.mjs');
  const dir = await temp(t),
    file = path.join(dir, 'events.jsonl');
  const first = new Database(dir, scope);
  await first.commit([event('decision', {result: 1})]);
  await first.close();
  const saved = fs.readFileSync(file, 'utf8');
  fs.appendFileSync(file, '{"partial":');
  const restarted = new Database(dir, scope);
  assert.equal((await restarted.view()).sequence, 1);
  await restarted.close();
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  fs.writeFileSync(file, saved.replace('result', 'forged'));
  const invalid = new Database(dir, scope);
  await assert.rejects(invalid.view(), /Broken journal/);
  await invalid.close();
});
test('marker matching requires layer and unambiguous geometric evidence', async () => {
  const {markers} = await import('../agent-core/perception/markers.mjs');
  const xml =
    '<item><category>METAL5_ANTENNA</category><value>polygon: (0,0;2,0;2,1;0,1)</value></item>';
  const def =
    'UNITS DISTANCE MICRONS 1000 ;\nNETS 2 ;\n- clk\n + ROUTED metal5 ( 0 10 ) ( 2000 * )\n- other\n NEW metal4 ( 0 0 ) ( 2000 * )\n';
  assert.deepEqual(markers(xml, def)[0].nets, ['clk']);
  assert.equal(markers(xml, def.replace('metal4', 'metal5'))[0].nets.length, 2);
  assert.deepEqual(markers(xml, ''), []);
});

test('one confirmed session owns the design scope after admission', async () => {
  const {scopeOf} = await import('../dsh-shell/eda/core-scope.mjs');
  const task = {
    id: 'job',
    version: 1,
    requirementsStatus: 'confirmed',
    confirmation: {sessionId: 'root'},
    requirementHash: 'confirmed',
  };
  const session = {taskDir: 'task', sessionId: 'root', task: () => task};
  assert.deepEqual(scopeOf(session), scope);
  assert.equal(scopeOf({...session, sessionId: 'other'}), null);
  assert.equal(scopeOf(session, {...task, requirementHash: null}), null);
  assert.equal(scopeOf(session, {...task, requirementsStatus: 'draft'}), null);
  assert.equal(scopeOf(session, {...task, definition: {flowProfile: 'other'}}), null);
});

test('optional protocol fields may be absent but nonfinite metrics cannot enter the ledger', async () => {
  const {checked} = await import('../agent-core/contracts/index.mjs');
  const row = {
    id: 's',
    tag: 'run',
    scope,
    attempt: 1,
    evidence: [],
    metrics: {setupNs: 0},
    accepted: false,
    failure: undefined,
  };
  assert.equal(Object.hasOwn(checked('snapshot', row), 'failure'), false);
  assert.throws(() => checked('snapshot', {...row, metrics: {setupNs: Infinity}}));
});

test('model pages preserve order and exact continuation offsets across byte limits', async () => {
  const {page} = await import('../agent-core/runtime.mjs');
  const rows = ['长文本', 'two', 'three'];
  const first = page(rows, {}, 12);
  assert.deepEqual(first.items, [rows[0]]);
  const last = page(rows, {offset: first.nextOffset});
  assert.equal(last.nextOffset, null);
  assert.deepEqual(first.items.concat(last.items), rows);
  assert.throws(() => page(rows, {offset: -1}));
});

test('single session exposes evidence and preserves feedback after restart', async (t) => {
  const {installCore} = await import('../dsh-shell/eda/core-binding.mjs');
  // Node runs after hooks in registration order. Release SQLite handles before
  // the temporary directory is removed, including when an assertion fails.
  const closeSessions = [];
  t.after(async () => {
    for (const close of closeSessions) await close();
  });
  const dir = await temp(t);
  const task = {
    id: scope.task,
    version: 1,
    confirmation: {sessionId: scope.owner},
    requirementsStatus: 'confirmed',
    requirementHash: scope.hash,
    definition: {execution: {max_attempts: 2}},
  };
  const session = {
    sessionId: scope.owner,
    task: () => task,
    taskDir: dir,
    dir,
    sessionFile: path.join(dir, 'session.json'),
  };
  function start() {
    const store = {},
      tools = new Map();
    installCore({ctx: {}, store, register: ({name}, invoke) => tools.set(name, invoke)});
    const close = async () => {
      for (const core of store.cores.values()) await core.db.close();
      store.cores.clear();
    };
    closeSessions.push(close);
    return {store, tools, close};
  }
  const {store, tools, close} = start();
  const exec = {agent: {id: scope.owner}};
  const summary = tools.get('design_summary');
  for (const name of [
    'graph_query',
    'layout_overlay',
    'hypothesis_propose',
    'experiment_fork',
    'baseline_promote',
  ])
    assert.ok(tools.has(name));
  await assert.rejects(summary({}, {session, exec: {agent: {id: 'other'}}}), /Root execution/);
  assert.equal((await summary({}, {session, exec})).budget.attempts.remaining, 2);
  await store.feedback(session, {
    tool: 'eda_advance',
    operationId: 'id',
    transport: 'failed',
    execution: 'failed',
  });
  await close();
  const restarted = start();
  const result = await restarted.tools.get('design_summary')(
    {input: {section: 'feedback'}},
    {session, exec},
  );
  assert.equal(result.total, 1);
  assert.equal(result.items[0].operationId, 'id');
  assert.equal(result.items[0].execution, 'failed');
  task.confirmation.sessionId = 'other';
  await assert.rejects(restarted.tools.get('design_summary')({}, {session, exec}), /confirmed/);
});

test('registered tools dispatch a supervised branch, compare receipts and pin or roll back a delivery', (t) =>
  runBranch(t, 'promote'));
test('a frozen registered adapter can branch, reuse CTS, compare and roll back a verified delivery', (t) =>
  runBranch(t, 'adapter'));
test('an independently passing experiment that misses a guardrail cannot replace the delivery', (t) =>
  runBranch(t, 'guardrail'));
test('cancelling a branch before its first receipt releases its reservation without replacing delivery', (t) =>
  runBranch(t, 'cancel'));

test('a remote branch without receipts stays reserved until remote cancellation is confirmed', (t) =>
  runBranch(t, 'ssh-cancel'));

for (const change of ['revoked', 'aborted', 'exhausted']) {
  test('no begin when fork admission is ' + change + ' during supervisor launch', (t) =>
    runBranch(t, change),
  );
}

async function runBranch(t, scenario) {
  const registered = scenario === 'adapter';
  const distro = 'Ubuntu';
  const {createHash} = require('node:crypto');
  const {installCore} = await import('../dsh-shell/eda/core-binding.mjs');
  const {createToolRegistration} = await import('../dsh-shell/eda/tool-registration.mjs');
  const {readOperations} = await import('../dsh-shell/eda/tool-operations.mjs');
  const {EdaSession} = await import('../dsh-shell/eda/state.mjs');
  const {recordCost, costDirectory, costBudget} = await import('../harness/cost-budget.mjs');
  const {cancelRun, closeRun, engineRunDir, pidAlive} = await import('../dsh-shell/eda/runs.mjs');
  const {toolResult} = await import('../dsh-shell/eda/tool-results.mjs');
  const workspace = await temp(t);
  const dir = path.join(workspace, 'session');
  const task = {
    id: scope.task,
    version: 1,
    requirementHash: scope.hash,
    requirementsStatus: 'confirmed',
    confirmation: {sessionId: scope.owner},
    definition: {
      functionalSpec: 'Check the confirmed design',
      pdk: 'nangate45',
      optimization: {mode: 'timing'},
      execution: {max_attempts: 3, mode: 'physical-only'},
    },
  };
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const bytes = typeof data === 'string' ? data : JSON.stringify(data);
    fs.writeFileSync(file, bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
  const session = {
    workspace,
    dir,
    progress: {record() {}},
    queue: Promise.resolve(),
    withLock: EdaSession.prototype.withLock,
    traceDir: path.join(dir, 'trace'),
    taskDir: path.join(dir, 'task'),
    sessionId: scope.owner,
    task: () => task,
    runsDir: path.join(dir, 'runs'),
    runDir(id) {
      return path.join(this.runsDir, id);
    },
    provider: {distro},
    sessionFile: path.join(dir, 'session.json'),
    log: () => {},
    projectOrThrow: () => ({root: workspace}),
    persist(patch) {
      write(this.sessionFile, {sessionId: this.sessionId, ...patch});
    },
  };
  let profile, checkpointSha;
  if (registered) {
    const {resolveFlow} = await import('../harness/flow-profiles.mjs');
    const registry = structuredClone(require('../examples/flow/registry.json'));
    registry.file = path.resolve(__dirname, '../examples/flow/registry.json');
    const definition = registry.profiles['script-demo'];
    Object.assign(definition, {runtime: 'native', testOnly: false});
    const tech = registry.technologies.demo;
    tech.files.liberty = path.join(workspace, 'fixture.lib');
    tech.sha256 = {liberty: write(tech.files.liberty, 'fixture')};
    registry.adapters.route.repairParameters = {EFFORT: {type: 'integer', min: 1, max: 3}};
    registry.adapters.placement.repairParameters = {UTIL: {type: 'number', min: 0, max: 1}};
    profile = resolveFlow('script-demo', registry);
    Object.assign(task.definition, {
      pdk: 'demo',
      flowProfile: profile.id,
      flowDigest: profile.digest,
    });
    write(path.join(session.taskDir, 'versions/v1/flow-profile.json'), profile);
  }
  write(path.join(session.taskDir, 'task.json'), task);
  const begin = {model_supervised: true, verificationPolicy: 'physical-signoff', harness: {}};
  if (registered) {
    begin.flowProfile = profile;
    begin.harness.resource_admission = {requiredMiB: 1};
  }
  const id = 'run-base',
    tag = 'dsh-100-abc';
  session.currentRunId = id;
  session.persist({currentRunId: id});
  write(path.join(session.runDir(id), 'run.json'), {runId: id, sessionId: scope.owner, tag, begin});
  const changes = registered ? {EFFORT: 2} : {HOLD_SLACK_MARGIN: 0.06};
  // Only receipts are simulated. No RTL or design project is embedded in this suite.
  function receipts(runId, tag, branch = false) {
    const root = engineRunDir(workspace, tag);
    const work = path.join(root, 'attempt-01');
    const put = (file, data) => write(path.join(work, file), data);
    fs.mkdirSync(path.join(root, 'admitted-input'), {recursive: true});
    write(path.join(session.runDir(runId), 'state.json'), {
      status: 'completed',
      engineState: {attempt: 1, current_verdict: {passed: true}},
    });
    write(path.join(root, 'manifest.json'), {
      ...(registered ? {flowProfile: profile} : {}),
      tool_identity: 'pin',
      pins: {image: 'same'},
      controller: {engine: 'same'},
    });
    const lock = {};
    const config = {
      DESIGN_NAME: 'fixture',
      CLOCK_PORT: 'clk',
      CLOCK_PERIOD: 1,
      PDK: 'nangate45',
      STD_CELL_LIBRARY: 'NangateOpenCellLibrary',
      PNR_SDC_FILE: 'dir::a.sdc',
      SIGNOFF_SDC_FILE: 'dir::b.sdc',
      ...(registered
        ? {PDK: 'demo', adapterParameters: {route: {EFFORT: branch ? 2 : 1}}}
        : branch
          ? changes
          : {}),
    };
    lock['config.json'] = put('input/config.json', config);
    for (const name of branch ? ['b.sdc', 'a.sdc'] : ['a.sdc', 'b.sdc'])
      lock[name] = put('input/' + name, name);
    lock['task-requirements.json'] = put('input/task-requirements.json', {
      id: task.id,
      version: 1,
      requirementHash: scope.hash,
      rtlHashes: {input: 'same'},
      verificationPolicy: 'physical-signoff',
      requirements: {definition: task.definition},
    });
    const inputLock = put('input-lock.json', lock);
    if (registered) {
      const completedReceipts = {};
      for (const [index, stage] of Object.keys(profile.stages).entries()) {
        completedReceipts[stage] = put(stage + '-execution.json', {
          stage,
          passed: true,
          returncode: 0,
          metrics: [],
        });
        const seal = put('checkpoints/' + stage + '.json', {
          schema: 2,
          stage,
          completed: index + 1,
          inputLock,
          completedReceipts,
          toolIdentity: 'pin',
          artifacts: {},
          files: {},
        });
        if (stage === 'cts' && !branch) checkpointSha = seal;
      }
      if (branch) {
        put('checkpoint-reuse.json', {
          source_run: 'dsh-100-abc',
          source_attempt: 1,
          stage: 'cts',
          completed: 4,
          manifest_sha256: checkpointSha,
        });
        put('attempt-change.json', {diff: changes});
      }
      const checks = {},
        artifacts = {};
      for (const key of ['setup', 'hold', 'drc', 'lvs', 'antenna', 'electrical']) {
        const report = key + '.rpt';
        checks[key] = {
          accepted: true,
          passed: true,
          violations: 0,
          report,
          sha256: put(report, 'ok'),
          slackNs: {typical: (key === 'setup' ? 0.5 : 0.04) + (branch ? 0.02 : 0)},
        };
      }
      for (const [role, format] of Object.entries({
        layout: 'gds',
        netlist: 'verilog',
        constraints: 'sdc',
        parasitics: 'spef',
      }))
        artifacts[role] = {path: role, format, sha256: put(role, role + tag)};
      put('verdict.json', {
        passed: true,
        physical_pass: true,
        timing_pass: true,
        electrical_pass: true,
        verification_policy: 'physical-signoff',
        acceptance_id: tag,
        result_status: 'PASS',
        verifier_exit: 0,
        flowProfile: profile.id,
        verifier: profile.verifier,
        verification_receipt: 'independent.json',
        verification_sha256: put('independent.json', {
          areaUm2: branch ? 101 : 100,
          power: {
            method: 'fixture',
            measurement_type: 'activity',
            activity_assumption: 'fixed',
            coverage_scope: 'all',
            period_ns: config.CLOCK_PERIOD,
            expected_corners: ['typical'],
            corner: 'typical',
            status: 'estimated',
            unit: 'W',
            total_w: branch ? 0.75 : 1,
            corners: [
              {
                corner: 'typical',
                path: 'power.rpt',
                sha256: put('power.rpt', 'power-' + tag),
                total_w: branch ? 0.75 : 1,
                internal_w: branch ? 0.25 : 0.5,
                switching_w: 0.25,
                leakage_w: 0.25,
              },
            ],
          },
          checks,
          artifactHashes: Object.fromEntries(
            Object.entries(artifacts).map(([k, v]) => [k, v.sha256]),
          ),
          inputManifestSha256: inputLock,
        }),
        checks,
        artifacts,
      });
      return;
    }
    if (scenario === 'cancel' && !branch) {
      for (const stage of ['global_place', 'resize', 'cts']) {
        const rel = stage + '.odb';
        put('checkpoints/' + stage + '.json', {
          stage,
          config,
          inputs: lock,
          completed: stage === 'cts' ? 4 : 2,
          controller: {},
          files: {[rel]: put(rel, 'receipt-' + stage)},
        });
      }
    }
    put('signoff-execution.json', {returncode: 0});
    put('route-execution.json', {returncode: 0, final_congestion: {overflow_sum: 0}});
    if (branch) put('attempt-change.json', {diff: changes});
    const metrics_sha256 = put('input/runs/flow/final/metrics.json', {
      'timing__hold__ws__corner:typical': branch ? 0.06 : 0.04,
      'timing__setup__ws__corner:typical': branch ? 0.52 : 0.5,
      design__instance__area: branch ? 101 : 100,
    });
    const gds = {path: 'input/runs/flow/final/gds/fixture.gds'};
    gds.sha256 = put(gds.path, 'receipt-' + tag);
    put('verdict.json', {
      passed: true,
      physical_pass: true,
      timing_pass: true,
      result_status: 'PASS',
      verification_policy: 'physical-signoff',
      acceptance_id: tag,
      metrics_sha256,
      artifacts: {gds},
    });
  }
  receipts(id, tag);
  const tools = new Map(),
    store = {workspace, access: 'full-access', forExec: () => session};
  session.store = store;
  const ctx = {tools: {register() {}, guard() {}}};
  function bindFork(host, spec, run) {
    const register = createToolRegistration({ctx, store: host, toolsInventory: [], log() {}});
    const definition = register({...spec, refreshClientState: false}, run);
    return (input, key) => definition.execute({input, idempotency_key: key}, exec);
  }
  let submitFork, forkSpec;
  installCore({
    ctx,
    store,
    pluginSha: 'fixture',
    register(spec, fn) {
      tools.set(spec.name, fn);
      if (spec.name === 'experiment_fork') {
        forkSpec = spec;
        submitFork = bindFork(store, spec, async (...params) => {
          const result = await fn(...params);
          // The fake bridge does not meter its work. Model one worker charge per start.
          if (result.started)
            recordCost(costDirectory(session.taskDir, task), {
              kind: 'eda',
              phase: 'recovery',
              edaCoreHours: 1,
              endedAt: Date.now(),
            });
          return result;
        });
      }
    },
    probeResources: async () => ({admission: {ready: true}}),
  });
  const exec = {agent: {id: scope.owner}, signal: new AbortController().signal};
  const call = async (name, input = {}) =>
    toolResult(await tools.get(name)({input}, {session, exec}));
  const old = {...process.env};
  process.env.EDA_STUDIO_BRIDGE_COMMAND = JSON.stringify([
    process.execPath,
    path.join(__dirname, 'fixtures/dsh/fake-bridge.mjs'),
  ]);
  process.env.EDA_STUDIO_SKIP_STAGE = '1';
  delete process.env.FAKE_ENGINE_ROOT;
  try {
    const first = await call('design_summary');
    const base = first.pointers.active;
    assert.equal(first.pointers.delivery, base);
    if (registered) {
      const {optimizationCatalog, previewOptimization} = await import(
        '../dsh-shell/eda/optimization-plan.mjs'
      );
      const scope = {
        root: engineRunDir(workspace, tag),
        sessionDir: dir,
        attempt: 1,
        runId: id,
        workspace,
      };
      const catalog = optimizationCatalog(scope);
      assert.equal(catalog.availability, 'available');
      assert.deepEqual(
        catalog.parameters.map((x) => x.name),
        ['UTIL', 'EFFORT'],
      );
      assert.equal(catalog.parameters[1].value, 1);
      const {supportsOptimization, optimizationPatch, matchesExperiment} = await import(
        '../harness/optimization-binding.mjs'
      );
      assert.equal(supportsOptimization({...profile, testOnly: true}), false);
      assert.equal(supportsOptimization({...profile, adapters: {}}), false);
      assert.throws(
        () =>
          optimizationPatch(profile, catalog.config, changes, {
            definition: {execution: {physical_locks: {EFFORT: 1}}},
          }),
        /locked/,
      );
      assert.equal(matchesExperiment(profile, catalog.config, catalog.config, changes), false);
      const work = path.join(scope.root, 'attempt-01');
      const sealed = path.join(work, 'cts-execution.json');
      const original = fs.readFileSync(sealed, 'utf8');
      write(sealed, '{}');
      assert.equal(previewOptimization(scope, changes, 'damaged').checkpoint.stage, 'placement');
      assert.throws(
        () => previewOptimization(scope, changes, 'damaged', {checkpointStage: 'cts'}),
        /unavailable/,
      );
      write(sealed, original);
      const {singleImplementationEvidence} = await import('../harness/engineering-evidence.mjs');
      write(path.join(work, 'power.rpt'), 'changed');
      assert.equal(singleImplementationEvidence(work).power.available, false);
      write(path.join(work, 'power.rpt'), 'power-' + tag);
      const verdictFile = path.join(work, 'verdict.json');
      const originalVerdict = fs.readFileSync(verdictFile, 'utf8');
      const edited = JSON.parse(originalVerdict);
      edited.checks.setup.slackNs.typical = 99;
      write(verdictFile, edited);
      assert.equal(singleImplementationEvidence(work).accepted, false);
      assert.throws(
        () => previewOptimization(scope, changes, 'not verified'),
        /no longer available/,
      );
      write(verdictFile, originalVerdict);
      assert.equal(previewOptimization(scope, changes, 'test').checkpoint.stage, 'cts');
      assert.equal(
        previewOptimization(scope, {...changes, UTIL: 0.5}, 'test').checkpoint.stage,
        'floorplan',
      );
      assert.equal(
        previewOptimization(scope, changes, 'test', {startStage: 'synthesis'}).checkpoint,
        null,
      );
      for (const patch of [
        {EFFORT: 0},
        {EFFORT: 1.5},
        {EFFORT: 1},
        {PLACE_DENSITY: 0.4},
        {adapterParameters: {}},
      ])
        assert.throws(() => previewOptimization(scope, patch, 'invalid'));
      assert.throws(
        () => previewOptimization(scope, changes, 'bad', {checkpointStage: 'route'}),
        /downstream/,
      );
      assert.equal((await store.resolveDelivery(session)).gds.path, 'layout');
    } else assert.equal((await call('design_metrics')).metrics.overflow, 0);
    const h = await call('hypothesis_propose', {
      snapshot: base,
      evidence: ['E1'],
      changes,
      cause: 'margin',
      guardrails: [{metric: 'areaUm2', maxRegression: scenario === 'guardrail' ? 0 : 2}],
      counterevidence: 'hold already passes',
      falsification: 'insufficient benefit',
      expected: {metric: 'holdNs', minGain: 0.01},
    });
    const args = {snapshot: base, hypothesis: h.id};
    if (['revoked', 'aborted', 'exhausted'].includes(scenario)) {
      const controller = new AbortController();
      exec.signal = controller.signal;
      task.definition.execution.cost_budget = {limits: {inputTokens: 1}};
      const exists = fs.existsSync;
      let launched;
      // Change authority exactly when the Host observes the first heartbeat.
      t.mock.method(fs, 'existsSync', (file) => {
        const found = exists(file);
        if (
          found &&
          !launched &&
          typeof file === 'string' &&
          file.startsWith(session.runsDir + path.sep) &&
          path.basename(file) === 'heartbeat.json'
        ) {
          launched = path.dirname(file);
          if (scenario === 'revoked') store.access = 'read-only';
          if (scenario === 'aborted') controller.abort();
          if (scenario === 'exhausted')
            recordCost(costDirectory(session.taskDir, task), {
              kind: 'model',
              phase: 'recovery',
              usage: {inputTokens: 1},
            });
        }
        return found;
      });
      await assert.rejects(submitFork(args, 'fork'), {code: 'EDA_EXECUTION_FAILED'});
      assert.ok(launched);
      assert.deepEqual(fs.readdirSync(path.join(launched, 'requests')), []);
      const cancelled = JSON.parse(fs.readFileSync(path.join(launched, 'state.json')));
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(pidAlive(cancelled.supervisorPid), false);
      assert.equal(session.currentRunId, id);
      const [op] = readOperations(session).operations;
      assert.equal(op.executionStatus, 'failed');
      assert.deepEqual(
        op.actions.map((a) => a.action),
        ['launch'],
      );
      store.access = 'full-access';
      exec.signal = new AbortController().signal;
      await assert.rejects(submitFork(args, 'fork'), /operationId=/);
      assert.equal(fs.readdirSync(session.runsDir).length, 2);
      assert.equal((await call('design_summary', {section: 'reservation'})).items[0].closed, true);
      assert.equal(costBudget(session.taskDir, task).totals.edaCoreHours, 0);
      return;
    }
    if (registered) {
      assert.deepEqual(h.checkpointChoices, ['cts', 'placement', 'floorplan', 'synthesis']);
      await assert.rejects(
        call('experiment_fork', {...args, checkpoint_stage: 'route'}),
        /compatible checkpoint/,
      );
    }
    if (scenario === 'cancel') {
      assert.deepEqual(h.checkpointChoices, ['resize', 'global_place']);
      await assert.rejects(
        call('experiment_fork', {...args, checkpoint_stage: 'cts'}),
        /compatible checkpoint/,
      );
      args.checkpoint_stage = 'global_place';
    }
    if (scenario === 'promote') {
      await assert.rejects(call('experiment_fork', {...args, approved: true}), /DENIED/);
      task.definition.execution.confirm_physical_reruns = true;
      ctx.userQuestions = {
        ask: async () => {
          store.access = 'read-only';
          return {answers: [{id: 'physical_rerun', selected: ['Confirm rerun']}]};
        },
      };
      await assert.rejects(submitFork({...args, approved: true}, 'revoked'), /DENIED|READ_ONLY/);
      store.access = 'full-access';
      ctx.userQuestions.ask = async () => {
        task.confirmation.callId = 'replacement';
        return {answers: [{id: 'physical_rerun', selected: ['Confirm rerun']}]};
      };
      await assert.rejects(submitFork(args, 'replaced'), /DENIED/);
      task.definition.execution.cost_budget = {limits: {inputTokens: 1}};
      ctx.userQuestions.ask = async () => {
        recordCost(costDirectory(session.taskDir, task), {
          kind: 'model',
          phase: 'recovery',
          usage: {inputTokens: 1},
        });
        return {answers: [{id: 'physical_rerun', selected: ['Confirm rerun']}]};
      };
      await assert.rejects(submitFork(args, 'spent'), /budget unavailable/);
      delete task.definition.execution.cost_budget;
      assert.equal((await call('design_summary', {section: 'reservation'})).total, 0);
      ctx.userQuestions.ask = async () => ({
        answers: [{id: 'physical_rerun', selected: ['Cancel']}],
      });
      await assert.rejects(submitFork({...args, approved: true}, 'cancelled'), /NOT_CONFIRMED/);
      ctx.userQuestions.ask = async () => ({
        answers: [{id: 'physical_rerun', selected: ['Confirm rerun']}],
      });
    }
    const [branch, duplicate] = await Promise.all([
      submitFork(args, 'fork'),
      submitFork(args, 'fork'),
    ]);
    assert.equal(branch.started, true, JSON.stringify(branch));
    assert.equal(duplicate.operationId, branch.operationId);
    assert.deepEqual(await submitFork(args, 'fork'), branch);
    await assert.rejects(
      submitFork({...args, hypothesis: 'other'}, 'fork'),
      /IDEMPOTENCY_CONFLICT/,
    );
    if (scenario === 'cancel') assert.equal(branch.checkpoint.checkpoint_stage, 'global_place');
    const op = readOperations(session, {operation_id: branch.operationId});
    assert.equal(op.actions[0].runId, branch.runId);
    assert.equal(op.actions.filter((a) => a.action === 'launch').length, 1);
    if (scenario === 'promote') {
      // Keep only what was durable after launch but before saving the tool reply.
      const folder = path.join(dir, 'operations', branch.operationId);
      const file = path.join(folder, 'operation.json');
      const {resultRunId, ...receipt} = JSON.parse(fs.readFileSync(file));
      fs.renameSync(path.join(folder, 'result.json'), path.join(folder, 'lost.json'));
      write(file, {...receipt, executionStatus: 'unknown', deliveryStatus: 'pending'});
      const restarted = {...store, cores: new Map(), forExec: () => ({...session})};
      const retry = bindFork(restarted, forkSpec, () => assert.fail('relaunched a lost reply'));
      const observed = await retry(args, 'fork');
      assert.equal(observed.runId, resultRunId);
      assert.equal(observed.operationId, branch.operationId);
      assert.equal(observed.executionStatus, 'succeeded');
      assert.equal(observed.actions.at(-1).action, 'begin');
    }
    assert.equal(costBudget(session.taskDir, task).totals.edaCoreHours, 1);
    const reservations = await call('design_summary', {section: 'reservation'});
    assert.equal(reservations.total, 1);
    assert.equal(reservations.items[0].attempts, 1);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(session.runDir(branch.runId), 'run.json'))).begin
        .handoff_source,
      tag,
    );
    await assert.rejects(call('experiment_finish', {reason: 'premature'}), /pending/);
    if (scenario === 'cancel' || scenario === 'ssh-cancel') {
      const stopped = await cancelRun(session, branch.runId);
      assert.equal(stopped.status, 'cancelled');
      if (scenario === 'ssh-cancel') {
        // Simulate a detached remote job whose local supervisor has already exited.
        const file = path.join(session.runDir(branch.runId), 'run.json');
        const run = JSON.parse(fs.readFileSync(file, 'utf8'));
        run.begin.flowProfile = {runtime: 'ssh'};
        write(file, run);
        await assert.rejects(
          call('experiment_finish', {reason: 'remote still cancelling'}),
          /pending/,
        );
        write(path.join(engineRunDir(workspace, branch.tag), 'ssh-status.json'), {
          state: 'cancel_confirmed',
        });
      }
      assert.equal((await call('design_summary', {section: 'reservation'})).items[0].closed, true);
      assert.equal(
        (await call('design_summary', {section: 'experiment'})).items[0].status,
        'cancelled',
      );
      assert.equal(
        (await call('experiment_finish', {reason: 'stopped'})).reason,
        'OPTIMIZATION_COMPLETE',
      );
      assert.equal((await store.resolveDelivery(session)).runId, id);
      return;
    }
    await closeRun(session, branch.runId);
    receipts(branch.runId, branch.tag, true);
    const current = await call('design_summary');
    assert.equal(current.delivery.runId, id);
    if (scenario === 'guardrail') {
      assert.equal(current.totals.refuted, 1);
      await assert.rejects(
        call('baseline_promote', {snapshot: current.pointers.active, revision: 1}),
        /guardrails/,
      );
      assert.equal((await store.resolveDelivery(session)).runId, id);
      return;
    }
    assert.equal(current.totals.supported, 1);
    assert.equal((await call('design_summary', {section: 'reservation'})).items[0].closed, true);
    const snapshot = current.pointers.active;
    const comparison = await call('experiment_compare', {base, snapshot});
    assert.equal(comparison.delivery.basis, 'matched');
    if (registered) {
      assert.equal(comparison.delivery.powerComparable, true);
      assert.equal(comparison.delivery.delta.powerPct, -25);
      assert.equal(comparison.delivery.delta.areaPct, 1);
    }
    assert.ok(comparison.exploration.holdNs > 0.019);
    await call('baseline_promote', {snapshot, revision: 1});
    assert.equal((await store.resolveDelivery(session)).runId, branch.runId);
    await assert.rejects(call('baseline_rollback', {snapshot: base, revision: 1}), /revision/);
    await call('baseline_rollback', {snapshot: base, revision: 2});
    assert.equal((await store.resolveDelivery(session)).runId, id);
    await assert.rejects(call('experiment_finish'), /reason/);
    assert.equal(
      (await call('experiment_finish', {reason: 'done'})).reason,
      'OPTIMIZATION_COMPLETE',
    );
  } finally {
    if (session.currentRunId !== id) await closeRun(session, session.currentRunId);
    for (const c of store.cores.values()) await c.db.close();
    for (const k of ['EDA_STUDIO_BRIDGE_COMMAND', 'EDA_STUDIO_SKIP_STAGE', 'FAKE_ENGINE_ROOT'])
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
  }
}

test('wire records retain legacy fields and reject invalid types without coercion', async () => {
  const {checked} = await import('../agent-core/contracts/index.mjs');
  const records = {
    snapshot: {id: 's', scope, tag: 't', attempt: 1, metrics: {}, evidence: [], accepted: false},
    hypothesis: {
      snapshot: 's',
      author: 'root',
      cause: 'density',
      counterevidence: 'skew',
      falsification: 'no improvement',
      target: 'setupNs',
      changes: {PLACE_DENSITY: 0.55},
      expected: {minGain: 0.05},
      guardrails: [{metric: 'holdNs'}],
      evidence: ['E1'],
    },
    experiment: {
      base: 's',
      hypothesis: 'h',
      changes: {},
      tag: 't',
      operationId: 'op',
      revision: 1,
      status: 'pending',
    },
  };
  const invalid = {
    snapshot: [{attempt: NaN}, {evidence: Array(1)}, {accepted: 'false'}],
    hypothesis: [{author: undefined}, {evidence: [{}]}, {guardrails: ['hold']}],
    experiment: [{revision: '1'}, {revision: 1.2}, {changes: []}],
  };
  for (const [kind, record] of Object.entries(records)) {
    const valid = {...record, extra: {scope, previous: null}};
    assert.deepEqual(checked(kind, {...valid, optional: undefined}), valid);
    for (const patch of invalid[kind])
      assert.throws(() => checked(kind, {...record, ...patch}), {
        message: new RegExp('^Invalid ' + kind + ' record: '),
      });
  }
});

test('wire records reject lossy JSON even in unconstrained nested fields', async () => {
  const {checked} = await import('../agent-core/contracts/index.mjs');
  const valid = {id: 's', scope, tag: 't', attempt: 1, metrics: {}, evidence: [], accepted: false};
  const cycle = {};
  cycle.parent = cycle;
  for (const extra of [
    {samples: [Infinity]},
    {samples: Array(1)},
    {missing: undefined},
    -0,
    1n,
    new Date(),
    cycle,
    {[Symbol()]: true},
    Object.defineProperty({}, 'hidden', {value: 1}),
    Object.assign([], {note: 'lost'}),
  ])
    assert.throws(() => checked('snapshot', {...valid, extra}), /Invalid snapshot record: /);
});

test('wire validation has a pinned production dependency independent of DSH', () => {
  const source = fs.readFileSync(path.join(__dirname, '../agent-core/contracts/index.mjs'), 'utf8');
  assert.doesNotMatch(source, /@deepseek-ai/);
  assert.match(require('../package.json').dependencies.ajv, /^8\.\d+\.\d+$/);
});

test('validateRecord reports all schema issues without editing the input', async () => {
  const {validateRecord} = await import('../agent-core/contracts/index.mjs');
  const schema = require('../agent-core/contracts/state.schema.json');
  const valid = {id: 's', scope, tag: 't', attempt: 1, metrics: {}, evidence: [], accepted: false};
  assert.deepEqual(validateRecord(schema, valid), []);
  const invalid = Object.freeze({...valid, attempt: '1', accepted: 0});
  const issues = validateRecord(schema, invalid);
  assert.ok(issues.some((issue) => issue.startsWith('/attempt ')));
  assert.ok(issues.some((issue) => issue.startsWith('/accepted ')));
  assert.deepEqual(validateRecord(schema, {...valid, extra: undefined}), ['invalid JSON value']);
});
