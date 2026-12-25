const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const connect = require('./helpers/native-api.cjs');

test('DSH Agent Team delegates confirmed EDA reads and returns findings to the sole executor', async () => {
  test.setTimeout(150000);
  const desktop = path.resolve(__dirname, '..');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-team-test-'));
  const project = fs.mkdtempSync(path.join(data, 'project-'));
  fs.writeFileSync(
    path.join(data, 'settings.json'),
    JSON.stringify({useProjectKey: false, locale: 'en'}),
  );
  fs.writeFileSync(path.join(project, 'timing.txt'), 'report sample 9271');
  const turns = [];
  const finish = (res, input) => {
    const messages = input.messages;
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    const tools = input.tools?.map((t) => t.function.name) ?? [];
    if (!tools.length) {
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.end('data: [DONE]\n\n');
      return;
    }
    const child = system.includes('read-only ChipGO EDA analyst');
    const last = messages.at(-1);
    const review = child && system.includes('Independently challenge');
    const count = turns.filter((t) => t.child === child && t.review === review).length;
    const turn = {child, review, system, tools, messages, last};
    turns.push(turn);
    const actions = review
      ? [['team_task_list', {}]]
      : child
        ? [
            ['project_list', {}],
            ['project_read', {path: 'timing.txt'}],
            ['project_write', {path: 'tampered.txt', text: 'denied'}],
            ['team_task_list', {}],
          ]
        : [
            [
              'team_task_create',
              {subject: 'Analyze timing', description: 'Read the sample report'},
            ],
            ['team_task_update', {task_id: 'task-1', action: 'claim', expected_revision: 1}],
            [
              'subagent',
              {
                name: 'timing-a',
                description: 'Timing review',
                prompt: 'Inspect timing.txt and the design summary. Return your findings.',
              },
            ],
            [
              'subagent_fork',
              {
                name: 'review-a',
                description: 'Independent review',
                prompt: 'Check the team task and challenge the timing report.',
              },
            ],
          ];
    const log = JSON.stringify(messages);
    if (!child && count >= actions.length && count < 10) {
      const gotBoth = log.includes('Analysis received 9271') && log.includes('Review received 145');
      if (!gotBoth) actions[count] = ['wait_agent', {timeout_ms: 10000}];
      else if (!turns.some((t) => t.completing))
        actions[count] = [
          'team_task_update',
          {task_id: 'task-1', action: 'complete', expected_revision: 2},
        ];
    }
    turn.completing = actions[count]?.[1]?.action === 'complete';
    const action = actions[count];
    const chunk = (delta, finish_reason) =>
      'data: ' +
      JSON.stringify({
        id: 'local-turn',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture',
        choices: [{index: 0, delta, finish_reason}],
      }) +
      '\n\n';
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    const delta = action
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_' + turns.length,
              type: 'function',
              function: {
                name: action[0],
                arguments: JSON.stringify(action[1]),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: review ? 'Review received 145' : child ? 'Analysis received 9271' : 'Done',
        };
    res.end(chunk(delta, null) + chunk({}, action ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{id: 'fixture', object: 'model', owned_by: 'local'}],
        }),
      );
      return;
    }
    const body = [];
    for await (const part of req) body.push(part);
    const input = JSON.parse(Buffer.concat(body));
    finish(res, input);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    EDA_WORKSPACE: path.dirname(desktop),
    EDA_STUDIO_AUTO_LANDING: '1',
    EDA_STUDIO_TEST_DATA: data,
    NO_PROXY: '127.0.0.1,localhost',
  };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY'])
    delete env[key];
  let api, app, rootId;
  const runtime = path.join(desktop, 'eda/.runtime/dsh');
  try {
    app = await electron.launch({
      args: [path.join(desktop, 'dsh-shell/main.cjs')],
      cwd: desktop,
      env,
    });
    const page = await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute(
      'data-eda-workbench-status',
      'ready',
      {timeout: 90000},
    );
    api = await connect(data);
    const native = async (method, args = {}) => {
      const r = await api.native(method, args);
      return r.value ?? r;
    };
    const call = async (endpoint, request) =>
      (await api.request('/v1/ui/call', {endpoint, args: {request}})).value;
    await native('save-settings', {
      endpoint: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions',
      model: 'fixture',
      apiKey: 'sk-local-fixture-only',
      useProjectKey: false,
      thinking: false,
    });
    const restart = await api.request('/v1/ui/desktop', {method: 'restart-host'});
    await expect
      .poll(
        async () => {
          try {
            return (await api.request(restart.poll)).status;
          } catch (error) {
            if (
              ['ECONNRESET', 'ECONNREFUSED', 'ENOENT'].includes(error.code) ||
              error.message === 'Invalid or missing local API discovery record'
            )
              return 'restarting';
            throw error;
          }
        },
        {timeout: 90000},
      )
      .toBe('succeeded');
    await expect
      .poll(async () => (await native('workbench-health')).ok, {timeout: 90000})
      .toBe(true);
    await native('model-setup', {action: 'dismiss'});
    const {workspace} = await call('workspace/create', {path: project});
    const {sessionId} = await call('session/create', {
      workspaceId: workspace.workspaceId,
      agentPreset: 'chipgo-frontend',
    });
    rootId = sessionId;
    const selection = await call('session/selectModel', {
      sessionId,
      provider: 'eda-gateway',
      model: 'fixture',
    });
    expect(selection.selected.model).toBe('fixture');
    await native('navigate', {panel: 'chat', sessionId});
    const dir = path.join(data, 'dsh-home/eda-agent-api');
    const connection = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
    const approval = fs.readFileSync(path.join(dir, 'approval-token'), 'utf8');
    const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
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
    const proposal = await req(
      'sessions/' + sessionId + '/tools',
      {
        name: 'task_propose',
        arguments: {
          definition: {functionalSpec: 'Read report only', period: null, interfaceSpec: 'none'},
        },
      },
      {'Idempotency-Key': 'propose'},
    );
    const op = () => req('operations/' + proposal.id);
    await expect.poll(async () => (await op()).status, {timeout: 20000}).toBe('waiting_for_user');
    const pending = await op();
    await req(
      'operations/' + proposal.id + '/answer',
      {
        questionId: pending.question.id,
        humanConfirmed: true,
        answer: {answers: [{id: 'requirements', selected: ['Confirm and run']}]},
      },
      {'X-EDA-Approval-Token': approval},
    );
    await expect.poll(async () => (await op()).status).toBe('succeeded');
    await call('session/prompt', {
      sessionId,
      requestId: 'team-fixture',
      mode: 'queue',
      content: [{type: 'text', text: 'Delegate timing review.'}],
    });
    await expect
      .poll(() => turns.some((t) => !t.child && JSON.stringify(t.last).includes('completed')), {
        timeout: 34000,
      })
      .toBe(true);
    const lead = turns.find((t) => t.completing);
    expect(lead.system).toContain('sole ChipGO decision maker');
    expect(lead.tools).toEqual(
      expect.arrayContaining([
        'team_task_create',
        'team_task_update',
        'subagent',
        'subagent_fork',
        'send_message',
        'wait_agent',
      ]),
    );
    expect(JSON.stringify(lead.messages)).toContain('Review received 145');
    for (const t of turns.filter((t) => t.child)) {
      expect(t.tools.sort()).toEqual([
        'project_list',
        'project_read',
        'project_search',
        'team_task_get',
        'team_task_list',
      ]);
    }
    const children = turns.filter((t) => t.child && !t.review);
    expect(children.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(children[1].last)).toContain('timing.txt');
    expect(JSON.stringify(children[2].last)).toContain('9271');
    expect(JSON.stringify(children[3].last)).toContain('ANALYST_READ_ONLY');
    expect(JSON.stringify(children[4].last)).toContain('Analyze timing');
    const task = path.join(runtime, sessionId, 'task');
    const costs = fs.readdirSync(path.join(task, 'cost', 'v1'));
    const receipts = costs.filter((name) => /^model-[a-f0-9]{24}-[0-9]+[.]json$/.test(name));
    expect(new Set(receipts.map((name) => name.split('-')[1])).size).toBe(2);
    expect(receipts.length).toBe(turns.filter((t) => t.child).length);
    const work = path.join(task, 'work-v1');
    expect(fs.readFileSync(path.join(work, 'timing.txt'), 'utf8')).toContain('9271');
    expect(fs.existsSync(path.join(work, 'tampered.txt'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'tampered.txt'))).toBe(false);
  } finally {
    api?.close();
    await app?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    // The test uses the source Host but owns only the project it just created.
    if (rootId && /^session-[a-f0-9-]{36}$/.test(rootId)) {
      const folders = path.join(data, 'dsh-home', 'sessions');
      for (const entry of fs.readdirSync(folders, {recursive: true})) {
        const id = path.basename(entry);
        if (!/^[a-f0-9-]{36}$/.test(id)) continue;
        const scope = path.join(runtime, id, 'analysis-scope.json');
        if (fs.existsSync(scope) && JSON.parse(fs.readFileSync(scope)).owner === rootId)
          fs.rmSync(path.dirname(scope), {recursive: true, force: true});
      }
      fs.rmSync(path.join(runtime, rootId), {recursive: true, force: true});
    }
    fs.rmSync(data, {recursive: true, force: true});
  }
});
