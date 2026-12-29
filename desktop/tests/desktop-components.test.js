const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const desktop = () => require('../src/runtime/desktop-components.cjs');

function instance(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-activation-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
function record(id, sequence = 1) {
  return {
    id,
    sequence,
    channel: 'stable',
    target: process.platform + '-' + process.arch,
    protocols: {sessionRead: 1, sessionWrite: 1, bridgeApi: 1, coreApi: 1, runSchema: 1},
    components: Object.fromEntries(
      ['shell', 'runtime', 'host', 'client', 'core', 'engine'].map((name) => [
        name,
        {version: '1.0.0', sha256: (name === 'client' ? id : 'a').repeat(64)},
      ]),
    ),
  };
}
function put(root, name, body) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

test('desktop never starts a mixed set or silently retries a failed installation', (t) => {
  const root = instance(t);
  const {openDesktopSet} = desktop();
  const a = record('a'),
    b = record('b', 2);
  const first = openDesktopSet(root, a);
  assert.equal(first.trial, false);
  first.close();
  const cfg = put(root, 'settings.json', {old: true});
  const second = openDesktopSet(root, b);
  assert.equal(second.trial, true);
  assert.deepEqual(second.status().changed, ['client']);
  fs.writeFileSync(cfg, '{}');
  second.fail('bad handshake');
  second.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg)), {old: true});
  assert.throws(() => openDesktopSet(root, b), /REINSTALL|REJECTED/);
  const prior = openDesktopSet(root, a);
  assert.equal(prior.trial, false);
  assert.equal(prior.status().rolledBack, true);
  prior.close();
});

test('a live supervisor or unknown session migration defers a switch before mutating history', (t) => {
  const root = instance(t);
  const {openDesktopSet} = desktop();
  const a = record('a'),
    b = record('b', 2);
  openDesktopSet(root, a).close();
  const state = put(
    root,
    'eda-environment/workspace/desktop/eda/.runtime/dsh/first/runs/run-1/state.json',
    {status: 'running', supervisorPid: process.pid},
  );
  assert.throws(() => openDesktopSet(root, b), /ACTIVATION_BUSY/);
  fs.writeFileSync(state, JSON.stringify({status: 'completed'}));
  assert.throws(() => openDesktopSet(root, record('f', 1)), /SEQUENCE/);
  assert.throws(
    () => openDesktopSet(root, {...b, protocols: {...b.protocols, sessionWrite: 2}}),
    /MIGRATION/,
  );
  const handle = openDesktopSet(root, b);
  handle.commit();
  handle.close();
  assert.throws(() => openDesktopSet(root, a), /SEQUENCE/);
  const same = openDesktopSet(root, b);
  assert.equal(same.trial, false);
  same.close();
});

test('only the parent IPC release for this trial unlocks writes', () => {
  const {installTrialGate} = require('../src/runtime/trial-gate.cjs');
  const channel = new EventEmitter();
  const replies = [];
  channel.send = (m) => replies.push(m);
  const locked = installTrialGate(channel, 'set-B');
  assert.ok(locked());
  channel.emit('message', {type: 'component-healthy', id: 'set-A'});
  assert.ok(locked());
  channel.emit('message', {type: 'component-healthy', id: 'set-B'});
  assert.equal(locked(), false);
  assert.deepEqual(replies, [{type: 'component-open', id: 'set-B'}]);
  assert.equal(channel.listenerCount('message'), 0);
});

test('a healthy trial requires live API identity, history, failed writes and engine readiness', async () => {
  const {probeTrial} = desktop();
  const checks = new Map([
    [
      '/v1/health',
      {hostPid: 10, apiVersion: 1, componentTrial: true, activeOperations: 0, approvalGuard: true},
    ],
    ['/v1/sessions?limit=1', {sessions: [], total: 0}],
    ['/v1/sessions/activation-probe/tools', {error: {code: 'COMPONENT_TRIAL'}}],
    ['/v1/ui/environment-check', {report: {status: 'ready'}}],
  ]);
  const fetchRoute = async (route) => ({
    status: route.endsWith('/tools') ? 503 : 200,
    body: checks.get(route),
  });
  await probeTrial(fetchRoute, 10);
  const localOnly = route => {
    assert.notEqual(route,'/v1/ui/environment-check');
    return fetchRoute(route);
  };
  await probeTrial(localOnly, 10, [], {localEngineReady:true});
  await assert.rejects(probeTrial(localOnly, 10, ['missing'], {localEngineReady:true}), /HISTORY/);
  await assert.rejects(probeTrial(fetchRoute, 10, ['session-123456789']), /HISTORY/);
  checks.get('/v1/health').approvalGuard = false;
  await assert.rejects(probeTrial(fetchRoute, 10), /GUARD/);
  checks.get('/v1/health').approvalGuard = true;
  await assert.rejects(probeTrial(fetchRoute, 11), /HOST_IDENTITY/);
  for (const [route, value] of checks) {
    checks.set(route, {});
    await assert.rejects(probeTrial(fetchRoute, 10));
    checks.set(route, value);
  }
});

test('qualification binds reviewed recovery evidence to exactly one measured artifact', async () => {
  const {assess, requiredChecks} = await import('../scripts/qualify-components.mjs');
  const candidate = {
    id: 'a'.repeat(64),
    target: 'darwin-arm64',
    source: 'f'.repeat(40),
    artifactSha256: 'b'.repeat(64),
  };
  const review = {
    ...candidate,
    reviewer: 'release-reviewer',
    checks: Object.fromEntries(requiredChecks.map((key) => [key, 'passed'])),
    recovery: {milliseconds: 1200, sessions: 5, recovered: 5, duplicates: 0, lost: 0},
  };
  assert.equal(assess(candidate).status, 'candidate-only');
  assert.equal(assess(candidate, review).status, 'eligible-for-review');
  for (const field of Object.keys(candidate)) {
    assert.throws(() => assess(candidate, {...review, [field]: 'other'}), /EVIDENCE_MISMATCH/);
  }
  for (const patch of [{duplicates: 1}, {lost: 1}, {recovered: 4}, {milliseconds: -1}]) {
    assert.throws(
      () => assess(candidate, {...review, recovery: {...review.recovery, ...patch}}),
      /RECOVERY/,
    );
  }
  const partial = {
    ...review,
    checks: {...review.checks, waveform: 'skipped: no isolated simulator'},
    secret: 'never export',
  };
  const result = assess(candidate, partial);
  assert.equal(result.status, 'candidate-only');
  assert.deepEqual(result.missing, ['waveform']);
  assert.doesNotMatch(JSON.stringify(result), /never export/);
  assert.throws(
    () => assess(candidate, {...review, checks: {...review.checks, waveform: 'failed'}}),
    /FAILED/,
  );
  assert.throws(
    () => assess({...candidate, artifactSha256: null}, {...review, artifactSha256: null}),
    /EVIDENCE_MISMATCH/,
  );
});

test('reissuing a set advances the floor, including across an explicit previous-version trial', (t) => {
  const root = instance(t);
  const {openDesktopSet} = desktop();
  const a = record('a'),
    b = record('b', 6);
  openDesktopSet(root, a).close();
  openDesktopSet(root, record('a', 5)).close();
  assert.throws(() => openDesktopSet(root, record('b', 2)), /SEQUENCE/);
  assert.throws(() => openDesktopSet(root, a), /SEQUENCE/);
  const next = openDesktopSet(root, b);
  next.commit();
  next.close();
  put(root, 'settings.json', {value: 2});
  assert.throws(() => openDesktopSet(root, record('c', 1), {rollback: true}), /ROLLBACK/);
  const back = openDesktopSet(root, record('a', 5), {rollback: true});
  assert.equal(back.trial, true);
  back.commit();
  assert.equal(back.status().rolledBack, true);
  back.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'))).value, 2);
  openDesktopSet(root, record('a', 5)).close();
  assert.throws(() => openDesktopSet(root, record('c', 6)), /SEQUENCE/);
});

test('pre-activation histories and operation receipts are protected on first update', (t) => {
  const root = instance(t);
  const {openDesktopSet} = desktop();
  const file = put(root, 'dsh-home/eda-agent-api/operations/test.json', {status: 'running'});
  put(root, 'dsh-home/sessions/p/session-123456789/session.v4.jsonl.zstd', {});
  put(root, 'dsh-home/sessions/session-987654321/session.v4.jsonl.zstd', {});
  put(root, 'dsh-home/eda-agent-api/deleted-sessions/987654321.json', {});
  const trial = openDesktopSet(root, record('a'));
  assert.equal(trial.trial, true);
  assert.deepEqual(trial.expectedSessions, ['session-123456789']);
  fs.writeFileSync(file, '{}');
  trial.fail('test interruption');
  trial.close();
  assert.equal(JSON.parse(fs.readFileSync(file)).status, 'running');
});

test('trial Host exits on a lost parent IPC channel before it can orphan the profile', async (t) => {
  const {fork} = require('node:child_process');
  const file = path.join(instance(t), 'child.cjs');
  fs.writeFileSync(
    file,
    'require(' +
      JSON.stringify(require.resolve('../src/runtime/trial-gate.cjs')) +
      ");setInterval(()=>{},1000); process.send('ready');",
  );
  const child = fork(file, [], {env: {...process.env, CHIPGO_COMPONENT_TRIAL: 'trial'}});
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const {once} = require('node:events');
  await once(child, 'message', {signal: AbortSignal.timeout(5000)});
  const exited = once(child, 'exit', {signal: AbortSignal.timeout(5000)});
  child.disconnect();
  assert.equal((await exited)[0], 1);
});

test('installer handoff stops writes until its own cancellation and cannot unlock a trial', () => {
  const {installUpdateGate} = require('../src/runtime/trial-gate.cjs');
  const channel = new EventEmitter();
  const replies = [];
  channel.send = (m) => replies.push(m);
  let trial = true;
  const locked = installUpdateGate(channel, () => trial);
  channel.emit('message', {type: 'component-resume', id: 'first'});
  assert.equal(locked(), true);
  trial = false;
  channel.emit('message', {type: 'component-freeze', id: 'first'});
  assert.equal(locked(), true);
  channel.emit('message', {type: 'component-resume', id: 'another'});
  assert.equal(locked(), true);
  channel.emit('message', {type: 'component-resume', id: 'first'});
  assert.equal(locked(), false);
  assert.deepEqual(replies, [
    {type: 'component-frozen', id: 'first'},
    {type: 'component-resumed', id: 'first'},
  ]);
});

test('a trial that silently drops a prior task cannot commit', (t) => {
  const root = instance(t);
  const {openDesktopSet} = desktop();
  openDesktopSet(root, record('a')).close();
  const task = put(root, 'eda-environment/workspace/desktop/eda/.runtime/dsh/test/task/task.json', {
    task: 1,
  });
  const trial = openDesktopSet(root, record('b', 2));
  fs.writeFileSync(task, '{}');
  assert.throws(() => trial.commit(), /TRIAL_TASK_RECOVERY/);
  trial.fail('recovery');
  trial.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(task)), {task: 1});
});

test('the Host consumes its trial marker before spawning worker threads', async (t) => {
  const {fork} = require('node:child_process');
  const gate = require.resolve('../src/runtime/trial-gate.cjs');
  const file = path.join(instance(t), 'host.cjs');
  fs.writeFileSync(
    file,
    `
    const {Worker}=require('node:worker_threads');
    process.once('message',()=>{
      const worker=new Worker("if(process.env.CHIPGO_COMPONENT_TRIAL) process.exit(2)",{eval:true});
      worker.once('exit',code=>process.exit(code));
    });
  `,
  );
  const child = fork(file, [], {
    execArgv: ['--require', gate],
    env: {...process.env, CHIPGO_COMPONENT_TRIAL: 'candidate'},
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const exited = require('node:events').once(child, 'exit', {signal: AbortSignal.timeout(5000)});
  child.send({type: 'component-healthy', id: 'candidate'});
  assert.equal((await exited)[0], 0);
});

test('a DSH end-seed frame may be appended, but edits, truncation and business writes fail trial', (t) => {
  const {zstdCompressSync} = require('node:zlib');
  const {openDesktopSet} = desktop();
  const frame = (type) =>
    zstdCompressSync(JSON.stringify({type, seq: 6, time: 123, data: {}}) + '\n');
  const seed = frame('session/start');
  for (const [bytes, allowed] of [
    [Buffer.concat([seed, frame('session/end-seed')]), true],
    [Buffer.concat([seed, frame('session/message')]), false],
    [Buffer.concat([Buffer.alloc(seed.length), frame('session/end-seed')]), false],
    [seed.subarray(0, seed.length - 1), false],
    [Buffer.concat([seed, Buffer.alloc(5000)]), false],
  ]) {
    const root = instance(t);
    const file = put(root, 'dsh-home/sessions/p/session-123456789/session.v4.jsonl.zstd', {});
    fs.writeFileSync(file, seed);
    const trial = openDesktopSet(root, record('a'));
    try {
      if (allowed) {
        fs.writeFileSync(file, bytes);
        trial.commit();
      } else {
        fs.writeFileSync(file, bytes);
        assert.throws(() => trial.commit(), /TRIAL_HISTORY/);
        trial.fail('bad history');
        assert.deepEqual(fs.readFileSync(file), seed);
      }
    } finally {
      trial.close();
    }
  }
});

test('upgrade trial admits a single newer component on the same protocol and channel', async () => {
  const {checkPair} = await import('../scripts/test-component-upgrade.mjs');
  const initial = record('a');
  const next = record('b', 2);
  checkPair(initial, next, 'client');
  assert.throws(() => checkPair(next, initial, 'client'));
  assert.throws(() => checkPair(initial, next, 'shell'));
  assert.throws(() => checkPair(initial, next, 'host'));
  for (const change of [{channel: 'preview'}, {target: 'different'}, {protocols: {}}])
    assert.throws(() => checkPair(initial, {...next, ...change}, 'client'));
  next.components.core.sha256 = 'c'.repeat(64);
  assert.throws(() => checkPair(initial, next, 'client'));
});

test('only a fresh API seed may record the standard preset directly after end-seed', (t) => {
  const {zstdCompressSync} = require('node:zlib');
  const {openDesktopSet} = desktop();
  const event = (type, seq, data = {}) =>
    zstdCompressSync(JSON.stringify({type, seq, time: 100 + seq, data}) + '\n');
  const seed = Buffer.concat([
    event('session', -1),
    ...['permission/preset', 'sandbox/mode', 'approval/policy', 'team/mode'].map((type, i) =>
      event(type, i),
    ),
  ]);
  const end = event('session/end-seed', 4);
  const selected = event('agent-preset/selected', 5, {agentPreset: 'standard'});
  for (const [prefix, suffix, allowed] of [
    [seed, [end, selected], true],
    [seed, [selected], false],
    [seed, [end, event('agent-preset/selected', 5, {agentPreset: 'other'})], false],
    [seed, [end, event('agent-preset/selected', 5, {agentPreset: 'standard', extra: true})], false],
    [seed, [end, event('agent-preset/selected', 6, {agentPreset: 'standard'})], false],
    [seed, [end, selected, event('message', 6)], false],
    [Buffer.concat([seed, selected]), [end, selected], false],
  ]) {
    const root = instance(t);
    const file = put(root, 'dsh-home/sessions/p/session-123456789/session.v4.jsonl.zstd', {});
    fs.writeFileSync(file, prefix);
    const trial = openDesktopSet(root, record('a'));
    try {
      fs.appendFileSync(file, Buffer.concat(suffix));
      if (allowed) trial.commit();
      else {
        assert.throws(() => trial.commit(), /TRIAL_HISTORY/);
        trial.fail('unexpected session write');
        assert.deepEqual(fs.readFileSync(file), prefix);
      }
    } finally {
      trial.close();
    }
  }
});
