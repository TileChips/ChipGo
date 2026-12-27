const test = require('node:test'),
  assert = require('node:assert/strict');
const power = {
  method: 'OpenSTA',
  measurement_type: 'gate_vcd',
  activity_assumption: 'loop',
  coverage_scope: 'mapped',
  expected_corners: ['tt'],
  period_ns: 2,
  window: {duration_ns: 100},
  workload_sha256: 'a'.repeat(64),
};
const a = {
  id: 'a',
  tag: 'A',
  runId: 'run-A',
  attempt: 1,
  stage: 'signoff',
  basis: 'frozen',
  accepted: true,
  metrics: {powerW: 1, areaUm2: 100},
  powerBasis: power,
};
const b = {
  ...a,
  id: 'b',
  tag: 'B',
  runId: 'run-B',
  metrics: {powerW: 0.5, areaUm2: 95},
  powerBasis: {...power, workload_sha256: 'b'.repeat(64)},
};
const h = {id: 'h', expected: {metric: 'powerW', minGain: 0.1}, guardrails: []};
test('different workload never supplies a gain, guardrail or Pareto dominance', async () => {
  const {delta, assess, dominates} = await import('../../../../core/src/optimization/search.mjs');
  assert.deepEqual(delta(a, b), {areaUm2: -5});
  assert.equal(dominates(b, a, ['powerW', 'areaUm2']), false);
  assert.equal(assess(h, a, b, true).status, 'INCONCLUSIVE');
  assert.equal(
    assess(
      {
        ...h,
        expected: {metric: 'areaUm2', minGain: 1},
        guardrails: [{metric: 'powerW', maxRegression: 0}],
      },
      a,
      b,
      true,
    ).status,
    'INCONCLUSIVE',
  );
  assert.equal(assess(h, a, {...b, powerBasis: power}, true).status, 'SUPPORTED');
});
test('later receipts supersede provisional evaluations without duplicating them', async () => {
  const {evaluateVersion, currentConclusions} = await import('../../../../core/src/state/evaluation.mjs');
  const exp = {id: 'exp', round: 1},
    result = {...b, accepted: false, status: 'interrupted'};
  assert.equal(evaluateVersion(exp, h, a, result, true).phase, 'recoverable');
  const wait = evaluateVersion(exp, h, a, {...b, metrics: {areaUm2: 95}}, true);
  assert.equal(wait.phase, 'awaiting-evidence');
  const next = evaluateVersion(exp, h, a, {...b, id: 'b2', powerBasis: power}, true, wait);
  assert.equal(next.supersedes, wait.id);
  assert.equal(next.status, 'SUPPORTED');
  assert.deepEqual(currentConclusions([wait, next, next]), [next]);
  assert.equal(
    evaluateVersion(exp, h, a, {...b, id: 'b2', powerBasis: power}, true, next).id,
    next.id,
  );
});
test('same name cannot override conflicting RTL provenance', async () => {
  const {mappings} = await import('../../../../core/src/perception/graph.mjs');
  const u = {id: 'U1', origins: ['alu.v:7']};
  const [match] = mappings(
    [u],
    [
      {id: 'U1', origins: ['lsu.v:20']},
      {...u, id: 'U2'},
    ],
  );
  assert.deepEqual(match.to, ['U2']);
  assert.ok(match.confidence < 1);
});
test('overlay filters both DBU region and actual layer', async () => {
  const {DesignGraph} = await import('../../../../core/src/perception/graph.mjs');
  const g = new DesignGraph(
    's',
    {
      dbu: 1000,
      objects: [{id: 'instance:i', box: [2, 3, 4, 5]}],
      paths: [{pins: ['i/A'], slack: -1}],
    },
    {layerCongestion: [['M3', 'H', 0, 0, 10, 10, 5, 7]]},
  );
  assert.deepEqual(g.query('layout_overlay', {box: [100, 100, 130, 130], layer: 'M1'}).paths, []);
  assert.deepEqual(g.query('layout_overlay', {layer: 'M1'}).paths, []);
  assert.equal(g.query('layout_overlay', {layer: 'M3'}).paths.length, 1);
});
test('evaluate completed rounds instead of counting individual failures', async () => {
  const {roundState} = await import('../../../../core/src/state/evaluation.mjs');
  const c = [1, 2, 3].map((i) => ({
    id: String(i),
    experiment: String(i),
    round: 1,
    status: 'REFUTED',
    phase: 'evaluated',
  }));
  assert.equal(roundState(c).stagnant, 1);
  assert.equal(roundState(c.map((r, i) => ({...r, round: i + 1}))).stagnant, 3);
});
test('delivery enrichment retains A while B is active and rejects mismatched attempt or lock', async () => {
  const {selectDelivery} = await import('../../../../core/src/adapters/delivery.mjs');
  const {enriched} = await import('../../../../core/src/state/evaluation.mjs');
  const first = {
    ...a,
    acceptanceId: 'seal',
    powerBasis: null,
    evidence: [{path: 'input-lock.json', sha: 'xyz'}],
  };
  const power = {...first, id: 'later', powerBasis: a.powerBasis};
  const view = {
    pointers: {accepted: 'a', active: 'b', delivery: 'later'},
    snapshot: [first, power, b],
  };
  assert.equal(enriched(first, [power]), power);
  assert.equal(selectDelivery(view).id, 'later');
  for (const patch of [{attempt: 2}, {runId: 'B'}, {acceptanceId: 'wrong'}, {evidence: []}]) {
    assert.throws(() => selectDelivery({...view, snapshot: [first, {...power, ...patch}]}));
  }
});
test('feedback binds the operation to observed violations and recommends evidence checks', async () => {
  const {feedbackEvent} = await import('../../../../core/src/feedback.mjs');
  const after = {...b, accepted: false, metrics: {drc: 15}, evidence: [{id: 'ref'}]};
  const {body} = feedbackEvent(
    {task: 'design', version: 1},
    {operationId: 'op', tool: 'eda_advance', transport: 'success', execution: 'completed'},
    {...a, metrics: {drc: 0}},
    after,
  );
  assert.equal(body.operationId, 'op');
  assert.deepEqual(body.evidence, ['ref']);
  assert.equal(body.violations[0].added, 15);
  assert.ok(body.next_actions.includes('eda_evidence'));
});

test('idle notification only reminds on a completed model turn with no action', async () => {
  const {missedReview} = await import('../src/run-progress.mjs');
  const run = {live: true, state: {status: 'idle'}};
  const events = [
    {type: 'user/message', data: {source: {summary: 'eda-completed-a'}}},
    {type: 'turn/end', data: {reason: {kind: 'completed'}}},
  ];
  assert.equal(missedReview(events, run, 'a'), true);
  assert.equal(missedReview(events, run, 'b'), false);
  const calls = ['eda_evidence', 'eda_read', 'design_metrics'].map((name) => ({
    type: 'tool/call',
    data: {name},
  }));
  assert.equal(missedReview([events[0], ...calls, events[1]], run, 'a'), true);
  for (const name of ['eda_review', 'eda_advance', 'ask_user', 'unknown'])
    assert.equal(
      missedReview([events[0], ...calls, {type: 'tool/call', data: {name}}, events[1]], run, 'a'),
      false,
    );
  assert.equal(missedReview([events[0], {type: 'tool/call'}, events[1]], run, 'a'), false);
  for (const status of ['cancelled', 'running', 'failed', 'interrupted'])
    assert.equal(missedReview(events, {...run, state: {status}}, 'a'), false);
  events[1].data.reason.kind = 'cancelled';
  assert.equal(missedReview(events, run, 'a'), false);
});
test('physical clipping and density reject nearby false matches', async () => {
  const {clips, polygonHit, density} = await import('../../../../core/src/perception/spatial.mjs');
  assert.ok(clips([0, 0], [100, 100], [40, 40, 60, 60]));
  assert.ok(!clips([0, 0], [100, 100], [40, 70, 60, 90]));
  const triangle = [
    [0, 0],
    [10, 0],
    [0, 10],
  ];
  assert.equal(polygonHit(triangle, [8, 8], [9, 9]), false);
  assert.ok(polygonHit(triangle, [-1, 2], [11, 2]));
  assert.equal(
    density([{kind: 'instance', source: 'OpenDB', box: [-5, 0, 5, 10]}], [0, 0, 10, 10]).ratio,
    0.5,
  );
});
test('evaluation head CAS, duplicate actions, restart and stale stop invalidation', async (t) => {
  const {Database, event} = await import('../../../../core/src/state/database.mjs');
  const fs = require('node:fs'),
    dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'history-'));
  const scope = {task: 'f', version: 1};
  let db = new Database(dir, scope);
  t.after(async () => {
    await db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const decision = (key, base) =>
    db.commit(
      [event('conclusion', {experiment: 'x'}, key), event('evaluationHead', {version: key}, 'x')],
      {evaluations: [['x', base]]},
    );
  await decision('pending', null);
  const competing = await Promise.allSettled([decision('a', 'pending'), decision('b', 'pending')]);
  assert.equal(competing.filter((r) => r.status === 'fulfilled').length, 1);
  await db.commit([event('stop', {reason: 'NO_PROGRESS'})]);
  await assert.rejects(db.commit([], {unique: 'one'}), /stopped/);
  await db.commit([event('stop', {reason: null})]);
  await db.commit([event('outbox', {}, 'one')], {unique: 'one'});
  await db.close();
  db = new Database(dir, scope);
  await assert.rejects(db.commit([], {unique: 'one'}), /Duplicate/);
  const v = await db.view();
  assert.equal(v.conclusion.length, 1);
  assert.equal(v.evaluationHistory.length, 2);
  assert.equal(v.stop.length, 0);
});
test('one physical trial per approved parent and version remains a single round', async () => {
  const {roundState} = await import('../../../../core/src/state/evaluation.mjs');
  const {termination} = await import('../../../../core/src/optimization/search.mjs');
  const complete = [1, 2, 3].map((n) => ({
    round: n,
    at: n,
    experiment: 'e' + n,
    phase: 'evaluated',
    status: 'REFUTED',
  }));
  assert.equal(roundState(complete).stagnant, 3);
  assert.equal(roundState(complete, [{round: 3, status: 'running'}]).stagnant, 2);
  assert.equal(termination({accepted: true, optimize: false}), 'ACCEPTED');
  assert.equal(termination({accepted: true, optimize: true}), null);
  assert.equal(
    termination({accepted: true, optimize: true, complete: true}),
    'OPTIMIZATION_COMPLETE',
  );
  assert.equal(termination({exhausted: true}), 'BUDGET_EXHAUSTED');
});
test('local physical evaluation freezes the admitted power oracle across reruns', async () => {
  const {assertRtlPolicy, protectedRtl} = await import('../../../../core/src/policy/execution-policy.mjs');
  const bench = 'tests/power/tb.sv',
    manifest = 'tests/power/workload.json';
  const task = {
    version: 1,
    definition: {benchmark: {kind: 'local-snapshot'}, execution: {mode: 'physical-only'}},
    sourceHashes: {[bench]: 'original', [manifest]: 'scope', 'top.v': 'rtl'},
  };
  const admit = (files) =>
    assertRtlPolicy(task, null, {
      config: {VERILOG_FILES: ['dir::top.v']},
      source_hashes: {'top.v': 'rtl', ...files},
    });
  assert.ok(protectedRtl(task, null).includes(bench));
  assert.doesNotThrow(() => admit(task.sourceHashes));
  for (const changed of [
    {[bench]: 'weakened'},
    {[bench]: 'original', [manifest]: 'other'},
    {},
    {...task.sourceHashes, 'tests/power/models/extra.v': 'untrusted'},
  ])
    assert.throws(() => admit(changed), /POWER_WORKLOAD_FROZEN/);
  delete task.definition.benchmark;
  assert.doesNotThrow(() => admit({[bench]: 'user-adjusted'}));
});

test('native geometry and timing resolve the same pin without importing adjacent origins', async () => {
  const {DesignGraph} = await import('../../../../core/src/perception/graph.mjs');
  const objects = ['instance:i[3]', 'instance:b', 'pin:i[3]/D', 'pin:b/Q', 'net:n'].map((id) => ({
    id,
    kind: id.split(':')[0],
  }));
  const g = new DesignGraph(
    's',
    {
      objects,
      dbu: 1000,
      edges: [
        ['pin:i[3]/D', 'instance:i[3]', 'on'],
        ['pin:b/Q', 'instance:b', 'on'],
        ['net:n', 'pin:i[3]/D', 'connects'],
        ['net:n', 'pin:b/Q', 'connects'],
        ['rtl:own', 'instance:i[3]', 'mapped_to'],
        ['rtl:other', 'instance:b', 'mapped_to'],
      ],
      paths: [
        {pins: ['i[3]/D'], slack: -0.03, check: 'setup'},
        {pins: ['b/Q'], slack: 0.01, check: 'hold'},
      ],
      clocks: [{skewNs: -0.11}],
      clockPaths: [{sink: 'b/CK', pins: ['buf/Y', 'b/CK']}],
    },
    {
      instances: [[String.raw`i\[3\]`, 10, 10, 20, 20]],
      layerCongestion: [
        ...Array.from({length: 81}, () => ['M3', 'V', 10, 10, 20, 20, 5, 7]),
        ['M4', 'H', 40, 40, 45, 45, 2, 1],
      ],
    },
  );
  assert.deepEqual(
    g.query('graph_trace_origin', {object: 'pin:i[3]/D'}).edges.map((e) => e.to),
    ['rtl:own'],
  );
  assert.deepEqual(g.query('graph_trace_origin', {object: 'net:n'}).edges, []);
  assert.equal(g.query('layout_region', {around: 'instance:i[3]'}).density.ratio, 1);
  assert.equal(g.query('layout_overlay').paths[0].pins[0].hotspot.ratio, 1.4);
  const report = g.query('analyze_congestion', {layer: 'M3'});
  assert.equal(report.layers[0].overflow, 162);
  assert.equal(report.total, 81);
  assert.equal(report.tiles.length, 80);
  assert.equal(g.query('analyze_critical_path').analysis[0].violated, 1);
  assert.equal(g.query('analyze_clock_tree').worstAbsoluteSkewNs, 0.11);
  assert.equal(g.query('analyze_clock_tree').reportedSinks, 1);
  const empty = new DesignGraph('empty');
  for (const tool of [
    'graph_query',
    'analyze_congestion',
    'analyze_clock_tree',
    'analyze_critical_path',
  ])
    assert.ok(empty.query(tool).uncertainty);
});
