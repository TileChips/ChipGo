import test from 'node:test';
import assert from 'node:assert/strict';
import {DesignGraph, AgentCore} from '@chipgo/core';
import {recall} from '../src/optimization/recall.mjs';

function pathGraph(cell, net, check = 'setup') {
  const pins = ['start/Q', 'a/A', 'a/Y', 'b/A', 'b/Z', 'c/A', 'c/Z', 'd/A', 'd/Z', 'end/D'];
  const objects = [],
    edges = [];
  const dataPoints = pins.map((pin, i) => {
    const owner = 'instance:' + pin.split('/')[0];
    objects.push({id: owner, kind: 'instance'}, {id: 'pin:' + pin, kind: 'pin'});
    edges.push(
      ['pin:' + pin, owner, 'on', 'DEF', 1],
      ['net:' + Math.floor(i / 2), 'pin:' + pin, 'connects', 'DEF', 1],
    );
    return {pin, incrementNs: i % 2 ? net : cell};
  });
  edges.push(['rtl:enable.v:10', 'instance:a', 'mapped_to', 'Yosys src', 1]);
  return new DesignGraph('current', {
    objects,
    edges,
    routing: {'net:0': {ratio: 2}},
    paths: [{pins, start: 'start', end: 'end', slack: -0.2, check, dataPoints}],
  });
}

const diagnose = (g) => g.query('analyze_critical_path').paths[0].diagnosis;
test('separates logic and net delays using only registered data arcs', () => {
  const logic = diagnose(pathGraph(1, 0.1));
  assert.equal(logic.logicDepth, 4);
  assert.equal(logic.cellNs, 4);
  assert.equal(logic.netNs, 0.5);
  assert.equal(logic.netShare, 0.5 / 4.5);
  assert.equal(logic.cellShare + logic.netShare, 1);
  assert.equal(logic.strategy, 'inspect-rtl-depth');
  assert.deepEqual(logic.topCells[0].origins, ['rtl:enable.v:10']);
  assert.equal(diagnose(pathGraph(0.1, 1)).strategy, 'inspect-routing-detour');
  assert.equal(diagnose(pathGraph(1, 1)).strategy, 'compare-logic-and-layout');
  assert.equal(diagnose(pathGraph(1, 0.1, 'hold')).strategy, 'inspect-hold');
});

test('incomplete connectivity and legacy graphs keep uncertainty explicit', () => {
  const g = pathGraph(1, 0.1);
  g.edges.delete('pin:b/A');
  assert.match(diagnose(g).reason, /Unresolved/);
  delete g.paths[0].dataPoints;
  assert.equal(diagnose(g).strategy, 'inspect-path');
});

function history() {
  const base = {id: 'a', basis: 'design', stage: 'signoff', config: {x: 1}};
  const candidate = {...base, id: 'b', config: {x: 2}};
  const h = {
    id: 'h',
    target: 'design',
    expected: {metric: 'setupNs', minGain: 0.1},
    changes: {x: 2},
    guardrails: [],
    snapshot: 'a',
  };
  const result = {
    id: 'update',
    status: 'REFUTED',
    phase: 'evaluated',
    hypothesis: 'h',
    control: 'a',
    snapshot: 'b',
    experiment: 'e',
    applied: true,
    changes: {setupNs: -0.2},
  };
  return {
    pointers: {active: 'a'},
    snapshot: [base, candidate],
    hypothesis: [h],
    experiment: [],
    stop: [],
    conclusion: [result],
    evaluationHistory: [{...result, id: 'old', status: 'SUPPORTED'}, result],
  };
}

test('current assessments inform a new proposal without transferring an old verdict', async () => {
  const view = history();
  const core = new AgentCore({}, {}, {validate: () => {}, confirmedTask: () => ({})});
  core.sync = async () => view;
  const result = await core.execute('design_summary', {section: 'relatedExperiments'});
  assert.deepEqual(
    result.items.map((item) => item.status),
    ['REFUTED'],
  );
  const query = (p) => recall(view, view.snapshot[0], p, () => {});
  const h = view.hypothesis[0];
  assert.equal(query(h)[0].match, 'same-change-and-criteria');
  assert.equal(query({...h, changes: {x: 3}})[0].match, 'related');
  assert.deepEqual(query({...h, target: 'other'}), []);
  assert.deepEqual(query({...h, changes: {y: 3}}), []);
});

test('stale, incomplete or unrelated evidence is not reused', () => {
  const view = history(),
    base = view.snapshot[0];
  const query = (s) => recall(view, s, null, () => {});
  assert.deepEqual(query({...base, basis: 'other'}), []);
  assert.deepEqual(query({...base, stage: 'placement'}), []);
  assert.deepEqual(query({...base, config: {x: 3}}), []);
  assert.deepEqual(
    recall(view, base, null, () => {
      throw Error('stale');
    }),
    [],
  );
  view.conclusion[0].phase = 'awaiting-evidence';
  assert.deepEqual(query(base), []);
  view.conclusion[0].phase = 'evaluated';
  view.hypothesis[0].guardrails = [{metric: 'powerW', maxRegression: 0}];
  assert.deepEqual(query(base), []);
});

test('a fanout tree and truncated connectivity cannot establish point-to-point detour', () => {
  const tree = pathGraph(0.1, 1);
  tree.edges.get('net:0').push({to: 'pin:extra/A', type: 'connects'});
  const result = diagnose(tree);
  assert.equal(result.strategy, 'inspect-placement-and-loads');
  assert.equal(result.topNets[0].netLengthToSpan, 2);
  assert.equal(result.topNets[0].terminalCount, 3);
  assert.equal(result.topNets[0].detour, null);
  const partial = pathGraph(0.1, 1);
  partial.meta.truncated = true;
  assert.equal(diagnose(partial).topNets[0].detour, null);
});

test('recall follows enriched sealed controls while keeping the original constraints', () => {
  const view = history();
  const base = Object.assign(view.snapshot[0], {
    accepted: true,
    attempt: 1,
    runId: 'base',
    tag: 'original',
    controller: 'controller',
    evidence: [{path: 'input/config.json', sha: 'frozen'}],
  });
  const enriched = {
    ...base,
    id: 'a2',
    evidence: [...base.evidence, {path: 'layout-view-source.json', sha: 'additional'}],
  };
  view.snapshot.push(enriched);
  view.conclusion[0].control = enriched.id;
  const h = view.hypothesis[0];
  const query = (proposal, validate = () => {}) => recall(view, enriched, proposal, validate);
  assert.equal(query(null)[0].control, 'a2');
  assert.equal(query(h)[0].match, 'same-change-and-criteria');
  h.control = base.id;
  assert.equal(query({...h, control: enriched.id})[0].control, 'a2');
  assert.deepEqual(query({...h, control: 'b'}), []);
  assert.deepEqual(
    query(h, (s) => {
      if (s.id === 'a2') throw Error('invalid enriched reference');
    }),
    [],
  );
  for (const change of [
    {attempt: 2},
    {controller: 'other'},
    {stage: 'placement'},
    {config: {x: 3}},
    {evidence: [{path: 'input/config.json', sha: 'other'}]},
  ]) {
    view.snapshot[2] = {...enriched, ...change};
    assert.deepEqual(query(h), []);
  }
});

test('summary sections expose budget and actionable guidance for unknown queries', async () => {
  const core = new AgentCore({}, {}, {validate: () => {}, confirmedTask: () => ({})});
  core.sync = async () => history();
  core.budget = () => ({attempts: {remaining: 4}, cost: {}});
  const result = await core.execute('design_summary', {section: 'budget'});
  assert.equal(result.budget.attempts.remaining, 4);
  const invalid = await core.execute('design_summary', {section: 'unknown'});
  assert.equal(invalid.blocked, true);
  assert.ok(invalid.sections.includes('relatedExperiments'));
});
