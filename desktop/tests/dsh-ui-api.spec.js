const {test, expect} = require('@playwright/test');
const launchWithCredentials = require('./helpers/credential-launch.cjs');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');

for (const confirmation of [
  {locale: 'en', header: 'Confirm design requirements', sdc: 'SDC: Adjustable for closure', approve: 'Confirm and run', revise: 'Request changes'},
  {locale: 'zh', header: '确认设计要求', sdc: 'SDC：跑通优先，可调整', approve: '确认并执行', revise: '需要调整'},
]) {
  test(`full UI API uses live Harness projects, sessions, events and native actions without a window (${confirmation.locale})`, () =>
    exerciseUi(confirmation));
}

async function exerciseUi({locale, header, sdc, approve, revise}) {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-ui-api-'));
  const project = path.join(data, 'project');
  fs.mkdirSync(project);
  let modelCalls = 0;
  let advertisedSkills = '';
  let standardPrompt = '';
  let loadedSkill = '';
  let optimizationRead = '';
  const model = require('node:http').createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    modelCalls++;
    const results = input.messages.filter(m => m.role === 'tool');
    const answered = results.length >= 2;
    if (!results.length && input.tools?.length) {
      advertisedSkills = JSON.stringify(input.messages);
      standardPrompt = input.messages.filter(message=>message.role==='system'||message.role==='developer').map(message=>message.content).join('\n');
    }
    if (results.length === 1) loadedSkill = JSON.stringify(results[0].content);
    const optimization = /Approved optimization request ([a-f\d]{64})/.exec(JSON.stringify(input.messages));
    const structured = optimization && results.find(result => JSON.stringify(result.content).includes('PLACE_DENSITY'));
    if (structured) optimizationRead = String(structured.content);
    const delta = optimization ? structured ? {role:'assistant',content:'OPTIMIZATION_PARAMETERS_RECEIVED'} : {
      role:'assistant',tool_calls:[{index:0,id:'call_optimization',type:'function',function:{
        name:'eda_optimization_request',arguments:JSON.stringify({request_id:optimization[1]})}}],
    } : answered
      ? {role: 'assistant', content: 'API_MODEL_FINISHED'}
      : {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: results.length ? 'call_fixture' : 'call_skill',
              type: 'function',
              function: {
                name: results.length ? 'task_propose' : 'skill',
                arguments: JSON.stringify(results.length ? {
                  definition: {
                    functionalSpec: 'API fixture design',
                    interfaceSpec: 'none',
                    period: null,
                  },
                } : {name:'floorplan-routability'}),
              },
            },
          ],
        };
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    const chunk = (delta, reason = null) =>
      'data: ' +
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'api-fixture',
        choices: [{index: 0, delta, finish_reason: reason}],
      }) +
      '\n\n';
    res.end(chunk(delta) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    EDA_WORKSPACE: path.dirname(desktop),
    EDA_STUDIO_TEST_DATA: data,
    EDA_STUDIO_ACCESS: 'full-access',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY']) delete env[key];
  env.NO_PROXY = '127.0.0.1,localhost';
  // Playwright supplies a mock keychain for source Electron, but skips its loader
  // when executablePath points at a packaged app. Keep fixture keys out of login.
  const packagedArgs = ['--api-only'];
  if (process.platform === 'darwin') packagedArgs.push('--use-mock-keychain');
  const app = await launchWithCredentials({
    ...(process.env.EDA_TEST_EXE
      ? {executablePath: process.env.EDA_TEST_EXE, args: packagedArgs}
      : {args: [path.join(desktop, 'src/main.cjs'), '--api-only']}),
    env,
  });
  try {
    const dir = path.join(data, 'dsh-home/eda-agent-api');
    await expect
      .poll(() => fs.existsSync(path.join(dir, 'connection.json')), {timeout: 120000})
      .toBe(true);
    const headers = {
      Authorization: 'Bearer ' + fs.readFileSync(path.join(dir, 'token'), 'utf8'),
      'X-EDA-Operator-Token': fs.readFileSync(path.join(dir, 'operator-token'), 'utf8'),
      'Content-Type': 'application/json',
    };
    let n = 0;
    const req = async (route, body, options = {}) => {
      const connection = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
      const response = await fetch(connection.url + '/v1/' + route, {
        method: options.method || (body === undefined ? 'GET' : 'POST'),
        headers: {...headers, 'Idempotency-Key': options.key || 'req-' + ++n, ...options.headers},
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const value = await response.json();
      expect(response.status, JSON.stringify(value)).toBe(
        options.status || (route === 'ui/streams' ? 201 : route === 'ui/desktop' ? 202 : 200),
      );
      return value;
    };
    const denied = await req('ui/capabilities', undefined, {
      headers: {'X-EDA-Operator-Token': ''},
      status: 403,
    });
    expect(denied.error.code).toBe('OPERATOR_REQUIRED');
    let catalog;
    await expect
      .poll(
        async () => {
          catalog = await req('ui/capabilities');
          return catalog.methods.length;
        },
        {timeout: 60000},
      )
      .toBeGreaterThan(50);
    fs.writeFileSync(
      path.join(desktop, '.runtime/ui-capabilities.json'),
      JSON.stringify(catalog, null, 2),
    );
    expect(catalog.methods.length).toBeGreaterThan(50);
    expect(catalog.desktop.available).toBe(true);
    for (const endpoint of [
      'workspace/create',
      'workspace/delete',
      'session/create',
      'session/prompt',
      'session/updateQueue',
      'session/cancel',
      'session/follow',
    ])
      expect(catalog.methods.some((m) => m.endpoint === endpoint)).toBe(true);
    const rpc = async (endpoint, args, key) => {
      const result = await req('ui/call', {endpoint, args}, {key});
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.value;
    };
    const workspace = (await rpc('workspace/create', {request: {path: project}})).workspace;
    const renamed = await rpc('workspace/rename', {
      request: {workspaceId: workspace.workspaceId, title: 'API project'},
    });
    expect(renamed.workspace.title).toBe('API project');
    const created = await rpc(
      'session/create',
      {request: {workspaceId: workspace.workspaceId}},
      'create-session',
    );
    expect(
      await rpc(
        'session/create',
        {request: {workspaceId: workspace.workspaceId}},
        'create-session',
      ),
    ).toEqual(created);
    const sessionId = created.sessionId;
    function evidence(id, tag) {
      const runtime = path.join(desktop,'eda/.runtime');
      const state = path.join(runtime,'dsh',id);
      const engine = path.join(runtime,'runs',tag);
      const runId = 'run-'+id.replace(/^session-/,'');
      const run = path.join(state,'runs',runId);
      const published = path.join(project,'.chipgo','runs',runId);
      for (const dir of [run,engine,published]) fs.mkdirSync(dir,{recursive:true});
      const put = (dir,name,value) => fs.writeFileSync(path.join(dir,name),JSON.stringify(value));
      put(state,'session.json',{sessionId:id,workspace:path.dirname(desktop)});
      put(run,'run.json',{runId,tag,sessionId:id,projectFolder:path.join(state,'task','work-v1'),
        begin:{projectArtifacts:{runId,root:project}}});
      put(run,'state.json',{status:'closed'});
      put(engine,'desktop-task.json',{sessionId:id});
      put(published,'run.json',{run_id:runId,backend_run:tag});
      return [state,engine,published];
    }
    const title = await rpc('session/rename', {request: {sessionId, title: 'API conversation'}});
    expect(title.title).toBe('API conversation');
    await rpc('workspace/archiveSession', {request: {sessionId}});
    expect((await req('sessions/' + sessionId)).archived).toBe(true);
    await rpc('workspace/unarchiveSession', {request: {sessionId}});
    expect((await req('sessions/' + sessionId)).archived).toBe(false);
    const history = await req('sessions/' + sessionId + '/events?limit=200');
    expect(history.events).toContainEqual(expect.objectContaining({
      type: 'session/title', seq: title.seq, data: expect.objectContaining({title: title.title}),
    }));
    const stream = await req('ui/streams', {endpoint: '$events'});
    let eventFrames;
    await expect
      .poll(async () => {
        eventFrames = await req('ui/streams/' + stream.id);
        return eventFrames.frames.length;
      })
      .toBeGreaterThan(0);
    expect(eventFrames.frames[0].value.type).toBe('ready');
    await req('ui/streams/' + stream.id, undefined, {method: 'DELETE'});
    const follow = await req('ui/streams', {
      endpoint: 'session/follow',
      args: {request: {address: {kind: 'session', sessionId}, assistantStream: true}},
    });
    await expect
      .poll(async () => (await req('ui/streams/' + follow.id)).frames.length)
      .toBeGreaterThan(0);
    await req('ui/streams/' + follow.id, undefined, {method: 'DELETE'});
    const native = async (method, args) => {
      const job = await req('ui/desktop', {method, arguments: args});
      let result;
      await expect
        .poll(
          async () => {
            result = await req('ui/desktop/jobs/' + job.jobId);
            return result.status;
          },
          {timeout: 120000},
        )
        .toBe('succeeded');
      return result.result;
    };
    expect((await native('settings')).ok).toBe(true);
    // Real model-turn admission with a deterministic local provider; no external
    // model calls or cost. Its task_propose must still wait for a human answer.
    await native('save-settings', {
      endpoint: `http://127.0.0.1:${model.address().port}/v1/chat/completions`,
      model: 'api-fixture',
      thinking: false,
      useProjectKey: false,
      apiKey: 'sk-api-fixture-test-only',
    });
    // The UI event stream receives localized questions from the model turn.
    // Persist the profile preference before restarting the Host.
    const language = await rpc('settings/update', {ns: 'locale', patch: {preference: locale}});
    expect(language.value.preference).toBe(locale);
    const restart = await req('ui/desktop', {method: 'restart-host'});
    await expect
      .poll(
        async () => {
          try {
            return (await req('ui/desktop/jobs/' + restart.jobId)).status;
          } catch {
            return 'restarting';
          }
        },
        {timeout: 120000},
      )
      .toBe('succeeded');
    const questions = await req('ui/streams', {endpoint: '$events'});
    let questionsCursor = 0,
      clientId,
      pending;
    const pollQuestions = async () => {
      const page = await req('ui/streams/' + questions.id + '?cursor=' + questionsCursor);
      questionsCursor = page.nextCursor;
      for (const frame of page.frames) {
        if (frame.value.type === 'ready') clientId = frame.value.clientId;
        if (frame.value.type === 'waterfall') pending = frame.value;
      }
      return pending;
    };
    await expect
      .poll(async () => {
        await pollQuestions();
        return !!clientId;
      })
      .toBe(true);
    await rpc(
      'session/prompt',
      {
        request: {
          sessionId,
          requestId: 'api-fixture-message',
          mode: 'queue',
          content: [
            {
              type: 'text',
              text: 'Plan a larger core area and wider macro channels to relieve congestion. Propose the API fixture task, wait for confirmation, and finish.',
            },
          ],
        },
      },
      'prompt-once',
    );
    await expect
      .poll(
        async () => {
          await pollQuestions();
          return pending?.event;
        },
        {timeout: 60000},
      )
      .toBe('user-questions/request');
    expect(pending.request.questions).toMatchObject([{
      id: 'requirements',
      header,
      detail: expect.stringContaining(sdc),
      options: [{label: approve}, {label: revise}],
    }]);
    expect((await req('sessions/' + sessionId)).task.requirementsStatus).toBe('draft');
    const answer = await req('ui/call', {
      endpoint: '$events/result',
      humanConfirmed: true,
      args: {
        clientId,
        eventId: pending.eventId,
        outcome: {
          kind: 'result',
          value: {answers: [{id: 'requirements', selected: [approve]}]},
        },
      },
    });
    expect(answer.ok).toBe(true);
    await expect
      .poll(
        async () =>
          JSON.stringify((await req('sessions/' + sessionId + '/events?limit=200')).events),
        {timeout: 60000},
      )
      .toContain('API_MODEL_FINISHED');
    expect(modelCalls).toBeGreaterThanOrEqual(2);
    expect(standardPrompt).toContain('ChipGO');
    expect(standardPrompt).not.toMatch(/DeepSeek Harness|inspect or extend DSH/);
    expect(advertisedSkills).toContain('<available_skills>');
    const skillsRoot = path.join(desktop,'builtin-skills');
    for (const entry of fs.readdirSync(skillsRoot,{withFileTypes:true})) {
      if (!entry.isDirectory()) continue;
      expect(fs.existsSync(path.join(skillsRoot,entry.name,'SKILL.md'))).toBe(true);
      expect(advertisedSkills).toContain(entry.name);
    }
    expect(loadedSkill).toContain('Floorplan routability');
    expect(loadedSkill).toContain('DIE_AREA');
    expect((await req('sessions/' + sessionId)).task.requirementsStatus).toBe('confirmed');
    await req('ui/streams/' + questions.id, undefined, {method: 'DELETE'});
    // File upload and download share the UI's real persistence and codecs.
    const upload = await rpc('fileUploads/upload', {
      agentId: sessionId,
      request: {name: 'fixture.txt', data: Buffer.from('fixture file').toString('base64')},
    });
    expect(upload.receiptId).toBeTruthy();
    fs.writeFileSync(path.join(project, 'download.txt'), 'fixture download');
    const connection = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json')));
    const download = await fetch(
      connection.url + '/v1/ui/file?path=' + encodeURIComponent(path.join(project, 'download.txt')),
      {headers},
    );
    expect(await download.text()).toBe('fixture download');
    // Actual PTY stream input/output and provider acknowledgements.
    const terminal = await rpc('terminal/create', {
      agentId: sessionId,
      request: {id: 'api-fixture-terminal', cols: 80, rows: 24},
    });
    expect(terminal.state).toBe('running');
    const terminalStream = await req('ui/streams', {
      endpoint: 'terminal/attach',
      args: {agentId: sessionId, id: terminal.id},
    });
    await expect
      .poll(
        async () => {
          const state = await req('ui/streams/' + terminalStream.id);
          expect(state.status, JSON.stringify(state.error)).toBe('open');
          return state.frames[0]?.value.type;
        },
        {timeout: 30000},
      )
      .toBe('snapshot');
    await req('ui/streams/' + terminalStream.id + '/input', {
      value: {type: 'write', sequence: 1, data: 'echo API_TERMINAL_OK\r'},
    });
    await expect
      .poll(async () => JSON.stringify((await req('ui/streams/' + terminalStream.id)).frames), {
        timeout: 20000,
      })
      .toContain('API_TERMINAL_OK');
    await rpc('terminal/close', {agentId: sessionId, id: terminal.id});
    await req('ui/streams/' + terminalStream.id, undefined, {method: 'DELETE'});
    const exported = await native('export-trajectory', {sessionId, format: 'jsonl'});
    expect(exported.content).toContain('API conversation');
    const tags = [Date.now(),Date.now()+1,Date.now()+2].map((n,i)=>'dsh-'+n+'-'+(10+i).toString(16));
    const extra = [];
    const single = evidence(sessionId,tags[0]);
    const [sessionDir,engine] = single;
    const runId = 'run-'+sessionId.replace(/^session-/,'');
    const attempt = path.join(engine,'attempt-01');
    const put = (file,value) => {fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
    const task = JSON.parse(fs.readFileSync(path.join(sessionDir,'task','task.json'),'utf8'));
    task.requirementHash ??= 'optimization-transport-fixture';
    put(path.join(sessionDir,'task','task.json'),task);
    put(path.join(sessionDir,'session.json'),{sessionId,cwd:project,workspace:path.dirname(desktop),currentRunId:runId});
    put(path.join(sessionDir,'runs',runId,'state.json'),{status:'completed',engineState:{attempt:1,current_verdict:{passed:true}}});
    put(path.join(attempt,'input','config.json'),{DESIGN_NAME:'fixture',CLOCK_PERIOD:5,PLACE_DENSITY:.3});
    put(path.join(attempt,'input','task-requirements.json'),{id:task.id,version:task.version,requirementHash:task.requirementHash});
    put(path.join(attempt,'verdict.json'),{passed:true,result_status:'PASS'});
    const planArgs={sessionId,cwd:project,runId,attempt:1,changes:{PLACE_DENSITY:.38},reason:'Validate placement density'};
    const preview=(await native('optimization-plan',{...planArgs,action:'preview'})).plan;
    expect(preview).toMatchObject({changes:{PLACE_DENSITY:.38},earliestStage:'placement',nextStage:'synthesis',checkpoint:null});
    const submitted=await native('optimization-plan',{...planArgs,action:'submit',revision:preview.revision});
    expect(submitted).toMatchObject({submitted:true,requestId:preview.revision});
    await expect.poll(()=>optimizationRead,{timeout:45000}).toMatch(/PLACE_DENSITY.+0\.38/);
    for (const tag of tags.slice(1)) {
      const {sessionId:id} = await rpc('session/create',{request:{workspaceId:workspace.workspaceId}});
      extra.push({id,paths:evidence(id,tag)});
    }
    await rpc('workspace/archiveSession',{request:{sessionId:extra[0].id}});
    const source = path.join(project,'source.v');
    fs.writeFileSync(source,'module original; endmodule');
    // Native deletion can restart the Host to release Windows file locks.
    const job = await req('ui/desktop', {method: 'delete-session', arguments: {sessionId}});
    let deletion;
    await expect
      .poll(
        async () => {
          try {
            deletion = await req('ui/desktop/jobs/' + job.jobId);
            return ['succeeded', 'failed', 'interrupted'].includes(deletion.status);
          } catch {
            return false;
          }
        },
        {timeout: 120000},
      )
      .toBe(true);
    expect(deletion.status, JSON.stringify(deletion.error || deletion.result)).toBe('succeeded');
    expect(deletion.result.ok).toBe(true);
    expect(single.every(dir=>!fs.existsSync(dir))).toBe(true);
    expect(extra.every(row=>row.paths.every(dir=>fs.existsSync(dir)))).toBe(true);
    expect((await req('sessions')).sessions.some((s) => s.id === sessionId)).toBe(false);
    await req(
      'ui/call',
      {endpoint: 'workspace/unarchiveSession', args: {request: {sessionId}}},
      {status: 410},
    );
    await rpc('workspace/delete', {request: {workspaceId: workspace.workspaceId}});
    expect(extra.every(row=>row.paths.every(dir=>!fs.existsSync(dir)))).toBe(true);
    expect(fs.readFileSync(source,'utf8')).toBe('module original; endmodule');
    expect((await req('sessions')).sessions.some(s=>extra.some(row=>row.id===s.id))).toBe(false);
    expect((await req('projects')).projects.some((p) => p.id === workspace.workspaceId)).toBe(
      false,
    );
    const previousConnection = fs.readFileSync(path.join(dir,'connection.json'),'utf8');
    await req('ui/desktop',{method:'restart-host',arguments:{}});
    await expect.poll(async () => {
      try {
        if (fs.readFileSync(path.join(dir,'connection.json'),'utf8')===previousConnection) return false;
        const sessions = (await req('sessions')).sessions;
        return !sessions.some(s=>s.id===sessionId || extra.some(row=>row.id===s.id));
      } catch {
        return false;
      }
    },{timeout:60000}).toBe(true);
    expect(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length)).toBe(0);
  } finally {
    await app.close();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
  }
}
