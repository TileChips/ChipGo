const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('operator project listing resolves the main folder of each live workspace environment', async () => {
  const {createApiAdapter} = await import('../../plugins/dsh/agent/src/api-host.mjs');
  const directory = path.join(os.tmpdir(), 'project');
  const project = {id: 'w', title: 'Project', defaultEnvironmentId: 'env', sessionIds: ['s']};
  const workspaceRegistry = {
    list: () => [project],
    environments: {mainDirectory: (id) => {
      assert.equal(id, 'env');
      return directory;
    }},
  };
  const adapter = createApiAdapter({ctx: {workspaceRegistry}, store: {}, toolsInventory: []});
  assert.deepEqual(adapter.projects(), [{id: 'w', path: directory, title: 'Project', sessionIds: ['s']}]);
});

test('operator reattachment restores current and historical ChipGO modes through the preset service', async () => {
  const {createApiAdapter} = await import('../../plugins/dsh/agent/src/api-host.mjs');
  const agentCtx = {};
  const presets = new Map([
    ['existing', 'chipgo-backend'],
    ['historical', 'chipmind-frontend'],
    ['foreign', 'custom'],
    ['unrecorded', null],
  ]);
  const mounts = [];
  const ctx = {
    workspaceRegistry: {archivedSessionIds: []},
    agentDefaultModel: {currentSelection: () => ({provider: 'test', model: 'test'})},
    agentPresets: {
      presetForSession: (session) => presets.get(session.id),
      mount: (context, preset) => {
        assert.equal(context, agentCtx);
        mounts.push(preset);
      },
    },
    agents: {
      get: () => undefined,
      async resume({resumeSessionId, setup}) {
        const agent = {
          session: {id: resumeSessionId},
          runMaintenance: (task) => task(new AbortController().signal),
        };
        await setup(agentCtx, agent);
        return {agent};
      },
    },
  };
  const adapter = createApiAdapter({ctx, store: {}, toolsInventory: []});
  for (const sessionId of presets.keys()) {
    const signal = AbortSignal.abort();
    await assert.rejects(adapter.execute({sessionId, signal}), {name: 'AbortError'});
  }
  assert.deepEqual(mounts, ['chipgo-backend', 'chipgo-frontend']);
});

async function fixture(t) {
  const {startAgentApi} = await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-api-'));
  let executions = 0;
  const adapter = {
    tools: () => [{name: 'probe'}, {name: 'ask'}, {name: 'slow'}],
    projects: () => [],
    sessions: () => ({sessions: []}),
    session: async (id) => ({id}),
    createSession: async (args) => args,
    events: async () => ({events: []}),
    async execute({name, ask, signal}) {
      executions++;
      if (name === 'ask')
        return {
          value: await ask({
            questions: [
              {
                id: 'requirements',
                question: 'Confirm?',
                options: [{label: 'confirm'}, {label: 'adjust'}],
              },
            ],
          }),
        };
      if (name === 'slow')
        await new Promise((resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), {once: true}),
        );
      return {value: 42};
    },
  };
  let server = await startAgentApi({directory, adapter});
  const token = fs.readFileSync(path.join(directory, 'token'), 'utf8');
  const approval = fs.readFileSync(path.join(directory, 'approval-token'), 'utf8');
  async function request(route, body, extra = {}) {
    if (extra.Host)
      return new Promise((resolve, reject) => {
        const req = require('node:http').get(
          server.connection.url + '/v1/' + route,
          {headers: {Authorization: 'Bearer ' + token, ...extra}},
          (res) => {
            let text = '';
            res.on('data', (chunk) => (text += chunk));
            res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(text)}));
          },
        );
        req.on('error', reject);
      });
    const response = await fetch(server.connection.url + '/v1/' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {status: response.status, body: await response.json()};
  }
  async function settled(id, state) {
    for (let i = 0; i < 100; i++) {
      const r = await request('operations/' + id);
      if (
        state
          ? r.body.status === state
          : ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(r.body.status)
      )
        return r.body;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error('Operation did not settle');
  }
  t.after(async () => {
    await server.close();
    fs.rmSync(directory, {recursive: true, force: true, maxRetries: 5});
  });
  return {
    directory,
    request,
    settled,
    approval,
    executions: () => executions,
    restart: async () => {
      await server.close();
      server = await startAgentApi({directory, adapter});
    },
  };
}
test('replaces a stale discovery record before binding the local API', async (t) => {
  const {startAgentApi} = await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-api-stale-'));
  fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(
    path.join(directory, 'connection.json'),
    JSON.stringify({apiVersion: 1, url: 'http://127.0.0.1:49721', pid: 0}),
  );
  const oldCredential = '0'.repeat(64);
  const operatorFile = path.join(directory, 'operator-token');
  if (process.platform === 'win32') fs.writeFileSync(operatorFile, oldCredential);
  const server = await startAgentApi({
    directory,
    adapter: {
      tools: () => [],
      projects: () => [],
      sessions: () => ({sessions: []}),
      session: async (id) => ({id}),
      createSession: async (args) => args,
      events: async () => ({events: []}),
      execute: async () => ({value: true}),
    },
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(directory, {recursive: true, force: true, maxRetries: 5});
  });
  const discovery = JSON.parse(fs.readFileSync(path.join(directory, 'connection.json'), 'utf8'));
  assert.equal(discovery.url, server.connection.url);
  assert.equal(discovery.pid, process.pid);
  if (process.platform === 'win32') {
    assert.notEqual(fs.readFileSync(operatorFile,'utf8'), oldCredential);
    assert.equal(require('../../plugins/dsh/agent/src/windows-api-acl.cjs').protectWindowsApiDirectory(directory), false);
  }
});
test('recovers a Windows lock whose PID was reused and preserves a live owner', {skip:process.platform!=='win32'}, async t => {
  const {startAgentApi}=await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'eda-api-reused-pid-'));
  const lock=path.join(directory,'server.lock');
  fs.writeFileSync(lock,String(process.pid));
  const beforeThisProcess=new Date(Date.now()-86400000);
  fs.utimesSync(lock,beforeThisProcess,beforeThisProcess);
  const server=await startAgentApi({directory,adapter:{}});
  t.after(async()=>{await server.close();fs.rmSync(directory,{recursive:true,force:true,maxRetries:5});});
  await assert.rejects(startAgentApi({directory,adapter:{}}),/already owned by a live host/);
  const discovered=JSON.parse(fs.readFileSync(path.join(directory,'connection.json'),'utf8'));
  assert.equal(discovered.url,server.connection.url);
});
test('local API requires auth, rejects browser/host attacks and validates request boundaries', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('health', undefined, {Authorization: 'Bearer wrong'})).status, 401);
  assert.equal(
    (await f.request('health', undefined, {Origin: 'https://evil.example'})).status,
    403,
  );
  assert.equal((await f.request('health', undefined, {Host: 'evil.example'})).status, 403);
  assert.equal((await f.request('health')).body.apiVersion, 1);
  assert.equal((await f.request('sessions?limit=-1')).status, 400);
  assert.equal((await f.request('sessions/a/tools', {name: 'probe', arguments: {}})).status, 400);
  assert.equal(
    (
      await f.request(
        'sessions/a/tools',
        {name: 'run_code', arguments: {}},
        {'Idempotency-Key': 'forbidden'},
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await f.request(
        'sessions/a/tools',
        {name: 'probe', arguments: {text: 'x'.repeat(270000)}},
        {'Idempotency-Key': 'large'},
      )
    ).status,
    413,
  );
  assert.equal(f.executions(), 0);
});
test('operation idempotency survives reconnect/restart and rejects changed arguments', async (t) => {
  const f = await fixture(t),
    body = {name: 'probe', arguments: {a: 1}};
  const responses = await Promise.all(
    Array.from({length: 4}, () => f.request('sessions/a/tools', body, {'Idempotency-Key': 'once'})),
  );
  assert.ok(responses.every((r) => r.status === 202));
  const id = responses[0].body.id;
  assert.equal(new Set(responses.map((r) => r.body.id)).size, 1);
  assert.equal((await f.settled(id)).status, 'succeeded');
  assert.equal(f.executions(), 1);
  assert.equal(
    (
      await f.request(
        'sessions/a/tools',
        {name: 'probe', arguments: {a: 2}},
        {'Idempotency-Key': 'once'},
      )
    ).status,
    409,
  );
  await f.restart();
  assert.equal(
    (await f.request('sessions/a/tools', body, {'Idempotency-Key': 'once'})).body.id,
    id,
  );
  assert.equal(f.executions(), 1);
});
test('question is asynchronous, requires a separate human credential, and cannot be answered twice', async (t) => {
  const f = await fixture(t);
  const op = (
    await f.request(
      'sessions/a/tools',
      {name: 'ask', arguments: {}},
      {'Idempotency-Key': 'question'},
    )
  ).body;
  const waiting = await f.settled(op.id, 'waiting_for_user');
  assert.equal(
    (
      await f.request(
        'sessions/a/tools',
        {name: 'probe', arguments: {}},
        {'Idempotency-Key': 'concurrent'},
      )
    ).status,
    409,
  );
  const answer = {
    questionId: waiting.question.id,
    humanConfirmed: true,
    answer: {answers: [{id: 'requirements', selected: ['confirm']}]},
  };
  assert.equal((await f.request('operations/' + op.id + '/answer', answer)).status, 403);
  const headers = {'X-EDA-Approval-Token': f.approval};
  assert.equal(
    (await f.request('operations/' + op.id + '/answer', {...answer, questionId: 'stale'}, headers))
      .status,
    409,
  );
  assert.equal(
    (
      await f.request(
        'operations/' + op.id + '/answer',
        {...answer, answer: {answers: [{id: 'wrong', selected: ['confirm']}]}},
        headers,
      )
    ).status,
    400,
  );
  assert.equal((await f.request('operations/' + op.id + '/answer', answer, headers)).status, 200);
  assert.equal((await f.settled(op.id)).result.value.answers[0].selected[0], 'confirm');
  assert.equal((await f.request('operations/' + op.id + '/answer', answer, headers)).status, 409);
});
test('cancellation releases pending questions without inventing success', async (t) => {
  const f = await fixture(t);
  const op = (
    await f.request('sessions/a/tools', {name: 'ask', arguments: {}}, {'Idempotency-Key': 'cancel'})
  ).body;
  await f.settled(op.id, 'waiting_for_user');
  await f.request('operations/' + op.id + '/cancel', {});
  assert.equal((await f.settled(op.id)).status, 'cancelled');
});
test('unsettled disk records become interrupted after restart, never replayed', async (t) => {
  const f = await fixture(t),
    id = 'a'.repeat(64);
  fs.writeFileSync(
    path.join(f.directory, 'operations', id + '.json'),
    JSON.stringify({id, status: 'waiting_for_user', question: {id: 'stale'}}),
  );
  await f.restart();
  const op = (await f.request('operations/' + id)).body;
  assert.equal(op.status, 'interrupted');
  assert.equal(op.question, undefined);
  assert.equal(f.executions(), 0);
});
test('session creation retries are stable within a profile and isolated across profiles', async (t) => {
  const a = await fixture(t),
    b = await fixture(t);
  const create = (f) =>
    f.request('sessions', {cwd: process.cwd()}, {'Idempotency-Key': 'same-client-key'});
  const first = await create(a);
  assert.equal(
    require('../src/session-store.cjs').SESSION_ID_PATTERN.test(first.body.id),
    true,
    'API sessions must support native deletion and trajectory export',
  );
  assert.equal(first.body.id, (await create(a)).body.id);
  assert.notEqual(first.body.id, (await create(b)).body.id);
  assert.equal(
    (
      await a.request(
        'sessions/a/tools',
        {name: 'task_revise', arguments: {}, humanRequest: 'Change clock', humanConfirmed: true},
        {'Idempotency-Key': 'change'},
      )
    ).status,
    403,
  );
});

test('Unix credential restoration rotates exposed tokens and rejects linked credentials', {skip:process.platform==='win32'}, async t=>{
  const {startAgentApi}=await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eda-restored-api-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const names=['token','approval-token','operator-token'];
  for (const name of names) fs.writeFileSync(path.join(dir,name),'a'.repeat(64),{mode:0o644});
  fs.chmodSync(dir,0o755);
  const api=await startAgentApi({directory:dir,adapter:{}});
  try {
    assert.equal(fs.statSync(dir).mode&0o777,0o700);
    for (const name of names) {
      assert.notEqual(fs.readFileSync(path.join(dir,name),'utf8'),'a'.repeat(64));
      assert.equal(fs.statSync(path.join(dir,name)).mode&0o777,0o600);
    }
  } finally { await api.close(); }
  fs.linkSync(path.join(dir,'operator-token'),path.join(dir,'linked'));
  await assert.rejects(startAgentApi({directory:dir,adapter:{}}),/Unsafe API credential file/);
});

test('Unix API reports which writable parent blocks credential discovery', {skip:process.platform==='win32'}, async (t) => {
  const {startAgentApi} = await import('../../plugins/dsh/agent/src/agent-api.mjs');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eda-api-parent-')));
  t.after(() => fs.rmSync(parent, {recursive:true, force:true}));
  const directory = path.join(parent, 'eda-agent-api');
  fs.mkdirSync(directory, {mode:0o700});
  fs.chmodSync(parent, 0o777);

  await assert.rejects(startAgentApi({directory, adapter:{}}), (error) => {
    assert.match(error.message, /Unsafe parent of local API credential directory/);
    assert.ok(error.message.includes(parent));
    assert.match(error.message, /0777/);
    assert.ok(error.message.includes(`uid ${process.getuid()}`));
    return true;
  });
  assert.deepEqual(fs.readdirSync(directory), []);

  fs.chmodSync(parent, 0o700);
  const api = await startAgentApi({directory, adapter:{}});
  try {
    const token = fs.readFileSync(path.join(directory, 'token'), 'utf8');
    const response = await fetch(new URL('/v1/health', api.connection.url), {
      headers:{Authorization:`Bearer ${token}`},
    });
    assert.equal(response.status, 200);
  } finally {
    await api.close();
  }
});
