// Real pinned host, real ToolRuntime and persisted session, no GUI interaction or LLM call.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');
test('external HTTP API creates a visible session and enforces human task confirmation', async () => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'api-native-'));
  const project = path.join(data, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'design.v'), 'module design; endmodule');
  const env = {
    ...process.env,
    EDA_WORKSPACE: path.dirname(desktop),
    EDA_STUDIO_TEST_DATA: data,
    EDA_STUDIO_ACCESS: 'full-access',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  let createdSessionId;
  const app = await electron.launch({
    ...(process.env.EDA_TEST_EXE
      ? {executablePath: process.env.EDA_TEST_EXE, args: ['--api-only']}
      : {args: [path.join(desktop, 'dsh-shell/main.cjs'), '--api-only']}),
    env,
  });
  try {
    const dir = path.join(data, 'dsh-home/eda-agent-api');
    await expect
      .poll(() => fs.existsSync(path.join(dir, 'connection.json')), {timeout: 120000})
      .toBe(true);
    const connection = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
    expect(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length)).toBe(0);
    const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
    const approval = fs.readFileSync(path.join(dir, 'approval-token'), 'utf8');
    const cli = await require('node:util').promisify(require('node:child_process').execFile)(
      process.execPath,
      [
        path.join(desktop, 'scripts/agent-api.mjs'),
        '--connection',
        path.join(dir, 'connection.json'),
        '--path',
        '/v1/health',
      ],
    );
    expect(JSON.parse(cli.stdout).apiVersion).toBe(1);
    expect(cli.stdout).not.toContain(token);
    const req = async (route, body, headers = {}) => {
      const response = await fetch(connection.url + '/v1/' + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body ? {'Content-Type': 'application/json'} : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const value = await response.json();
      expect(response.ok, JSON.stringify(value)).toBe(true);
      return value;
    };
    const session = await req('sessions', {cwd: project}, {'Idempotency-Key': 'project'});
    const id = session.id;
    createdSessionId = id;
    expect((await req('projects')).projects.some((p) => p.sessionIds.includes(id))).toBe(true);
    const call = async (name, args, key) =>
      req('sessions/' + id + '/tools', {name, arguments: args}, {'Idempotency-Key': key});
    const wait = async (op, status) => {
      await expect
        .poll(async () => (await req('operations/' + op.id)).status, {timeout: 30000})
        .toBe(status);
      return req('operations/' + op.id);
    };
    const blocked = await wait(
      await call('project_write', {path: 'blocked.v', text: 'no'}, 'blocked'),
      'failed',
    );
    expect(JSON.stringify(blocked)).toContain('TASK_CONFIRMATION_REQUIRED');
    const proposal = await call(
      'task_propose',
      {
        definition: {
          functionalSpec: 'Keep this fixture design',
          interfaceSpec: 'none',
          period: null,
        },
      },
      'proposal',
    );
    const pending = await wait(proposal, 'waiting_for_user');
    expect((await req('sessions/' + id)).task.requirementsStatus).toBe('draft');
    await req(
      'operations/' + proposal.id + '/answer',
      {
        questionId: pending.question.id,
        humanConfirmed: true,
        answer: {answers: [{id: 'requirements', selected: ['Confirm and run']}]},
      },
      {'X-EDA-Approval-Token': approval},
    );
    await wait(proposal, 'succeeded');
    expect((await req('sessions/' + id)).task.requirementsStatus).toBe('confirmed');
    const read = await wait(await call('task_memory', {}, 'memory'), 'succeeded');
    expect(read.result.value).toBeTruthy();
    expect(
      (await req('sessions/' + id + '/events')).events.some(
        (e) => e.type === 'plugin:eda-api/call',
      ),
    ).toBe(true);
    const revision = await req(
      'sessions/' + id + '/tools',
      {
        name: 'task_revise',
        arguments: {
          expected_version: 1,
          changes: {period: 10},
          reason: 'User changed clock',
          user_quote: 'Change the period to 10 ns',
        },
        humanRequest: 'Change the period to 10 ns',
        humanConfirmed: true,
      },
      {'Idempotency-Key': 'revision', 'X-EDA-Approval-Token': approval},
    );
    await wait(revision, 'succeeded');
    expect((await req('sessions/' + id)).task.version).toBe(2);
  } finally {
    await app.close();
  }
  // Delete only this isolated fixture's official log, retaining the EDA vault
  // exactly as the product does. It must not reappear after a fresh GUI boot.
  const evidence = path.join(desktop, 'eda/.runtime/dsh', createdSessionId, 'task/task.json');
  expect(fs.existsSync(evidence)).toBe(true);
  expect(
    require('../dsh-shell/session-store.cjs').deleteSession({
      dshHome: path.join(data, 'dsh-home'),
      sessionId: createdSessionId,
    }).ok,
  ).toBe(true);
  const gui = await electron.launch({
    ...(process.env.EDA_TEST_EXE
      ? {executablePath: process.env.EDA_TEST_EXE, args: []}
      : {args: [path.join(desktop, 'dsh-shell/main.cjs')]}),
    env: {...env, EDA_STUDIO_AUTO_LANDING: '1'},
  });
  try {
    const page = await gui.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute(
      'data-eda-workbench-status',
      'ready',
      {timeout: 120000},
    );
    await expect(
      page.locator(`[data-eda-scope="session"] option[value="${createdSessionId}"]`),
    ).toHaveCount(0);
    expect(fs.existsSync(evidence)).toBe(true);
    const dir = path.join(data, 'dsh-home/eda-agent-api');
    const connection = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
    const retry = await fetch(connection.url + '/v1/sessions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + fs.readFileSync(path.join(dir, 'token'), 'utf8'),
        'Content-Type': 'application/json',
        'Idempotency-Key': 'project',
      },
      body: JSON.stringify({cwd: project}),
    });
    expect(retry.status).toBe(410);
    expect((await retry.json()).error.code).toBe('SESSION_DELETED');
  } finally {
    await gui.close();
  }
});
