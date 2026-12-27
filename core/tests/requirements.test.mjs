import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clockPolicy,
  constraintRevision,
  checkAcceptanceRevision,
  checkPhysicalLocks,
  observerProbes,
} from '../src/policy/requirements.mjs';

const requirements = {period: 10, sdc: {clock: 'old'}, acceptance: {test: 'original'}};
const task = {definition: {sdcPolicy: 'adaptive'}, requirements};

test('adaptive timing revisions preserve provenance and cannot change the oracle', () => {
  const adjustment = {reason: 'timing recovery'};
  assert.throws(() => clockPolicy(task, {CLOCK_PERIOD: 8}), /10 ns/);
  const policy = clockPolicy(task, {CLOCK_PERIOD: 8}, adjustment);
  const next = {...requirements, period: 8, sdc: {clock: 'new'}};
  const opts = {...policy, sdcAdjustment: adjustment};
  const change = constraintRevision(task, next, opts);
  assert.equal(change.beforePeriodNs, 10);
  assert.equal(change.afterPeriodNs, 8);
  assert.deepEqual(change.evidence, adjustment);
  assert.throws(
    () => constraintRevision(task, {...next, acceptance: {test: 'other'}}, opts),
    /Frozen acceptance/,
  );
  assert.equal(task.requirements, requirements);
});

test('compatibility repair is limited to generated, unlocked constraints', () => {
  const opts = {constraintRepair: {allowed: true, keys: ['clock']}};
  const next = {...requirements, sdc: {clock: 'new'}};
  assert.equal(constraintRevision(task, next, opts).evidence, opts.constraintRepair);
  for (const fields of [
    {definition: {sdcPolicy: 'fixed'}},
    {sdcUserProvided: {clock: true}},
    {sourceHashes: {file: 'old'}},
  ])
    assert.throws(() => constraintRevision({...task, ...fields}, next, opts), /retry rejected/);
});

test('acceptance, observer and physical locks apply independently', () => {
  assert.throws(
    () => checkAcceptanceRevision({revisionBaseRequirements: requirements}, {}, true),
    /fixed acceptance/,
  );
  assert.throws(() => checkPhysicalLocks({CORE_MARGIN: 2}, {CORE_MARGIN: 4}), /USER_PHYSICAL_LOCK/);
  assert.throws(() => observerProbes({probes: {scenario: '../outside'}}), /Invalid simulation/);
  assert.deepEqual(observerProbes({probes: {checks: 'top.counter'}, watchdog_ns: 1}), {
    checks: 'top.counter',
  });
});
