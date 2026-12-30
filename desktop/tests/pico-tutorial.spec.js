const {expect, test} = require('@playwright/test');
const launchWithCredentials = require('./helpers/credential-launch.cjs');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');

async function launch(data, enableTour = true) {
  const env = {...process.env, EDA_WORKSPACE:path.dirname(desktop), EDA_STUDIO_TEST_DATA:data, EDA_STUDIO_PICO_TUTORIAL:enableTour?'1':'0'};
  for (const key of ['ELECTRON_RUN_AS_NODE','HTTP_PROXY','HTTPS_PROXY','NODE_USE_ENV_PROXY']) delete env[key];
  return launchWithCredentials({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
}

function operators(api) {
  const native = async (method, args) => {
    const result = await api.native(method, args);
    return result.value ?? result;
  };
  return {native, guide:action => native('pico-tutorial', {action})};
}

// Allow compositor rounding at fractional zoom, but require the same 3px inset
// on all sides of the painted control, not its full-width layout wrapper.
async function expectSpotlight(page, target) {
  await expect.poll(async () => {
    const [box, ring] = await Promise.all([target.boundingBox(),
      page.locator('[data-eda-tour-spotlight]').boundingBox()]);
    if (!box || !ring) return Infinity;
    return Math.max(Math.abs(box.x - ring.x - 3), Math.abs(box.y - ring.y - 3),
      Math.abs(ring.width - box.width - 6), Math.abs(ring.height - box.height - 6));
  }).toBeLessThan(1);
}

test('first model setup returns to default Chat and offers the example walkthrough', async ({}, info) => {
  test.setTimeout(180000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-pico-skip-'));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({useProjectKey:false}));
  let app = await launch(data);
  let api;
  try {
    const page = await app.firstWindow();
    page.on('pageerror',error=>console.log('Tutorial renderer error:',error.message));
    const tour = page.locator('[data-eda-pico-tour]');
    const connection = path.join(data,'dsh-home','eda-agent-api','connection.json');
    await expect.poll(()=>fs.existsSync(connection),{timeout:90000}).toBe(true);
    api = await connect(data);
    const {native,guide} = operators(api);
    const setup = page.locator('[data-shortcut-modal="settings"]');
    await expect(setup).toBeVisible({timeout:90000});
    expect(await native('model-setup',{action:'state'})).toMatchObject({open:true,readiness:'unconfigured'});
    await expect(tour).toHaveCount(0);
    await expect(page.locator('[data-eda-workbench]')).toHaveCount(0);
    const stateFile = path.join(data,'pico-tutorial.json');
    expect(JSON.parse(fs.readFileSync(stateFile,'utf8'))).toEqual({offered:true});
    // v1.10.9 could record an unfinished walkthrough as seen before model setup.
    fs.writeFileSync(stateFile, JSON.stringify({offered:true,seen:true,status:'seen'}));
    const {settings} = await native('save-settings',{endpoint:'http://127.0.0.1:9/v1/chat/completions',
      model:'test-model',apiKey:'sk-local-pico-fixture-only',useProjectKey:false});
    expect(settings).toMatchObject({keySource:'stored',model:'test-model'});
    const restart = await api.request('/v1/ui/desktop',{method:'restart-host',arguments:{}});
    await expect.poll(async()=>{
      try { return (await api.request(restart.poll)).status; }
      catch { return 'reconnecting'; }
    },{timeout:90000}).toBe('succeeded');
    await expect(tour).toHaveAttribute('data-eda-pico-tour','project',{timeout:100000});
    await expect(page.locator('[data-phase="hero"]')).toBeVisible();
    await expect(page.locator('[data-eda-workbench]')).toHaveCount(0);
    expect((await native('workbench-health')).ok).toBe(true);
    expect(await native('model-setup',{action:'state'})).toMatchObject({open:false,readiness:'configured'});
    await expect.poll(async()=>{
      const {sessionId} = await native('view-state');
      return sessionId && (await api.request('/v1/sessions/'+sessionId)).cwd;
    }).toBe(fs.realpathSync(path.join(data,'workspaces','default-workspace')));
    for (const [locale,width,zoomFactor] of [['zh',1440,1],['en',840,1.25]]) {
      await native('set-locale',{locale});
      await native('set-window',{width,height:880,zoomFactor});
      await expect(tour.getByRole('heading',{name:locale==='zh'?'从内置示例开始':'Start with the built-in example'})).toBeVisible();
      await expect(tour.getByRole('button',{name:locale==='zh'?'打开示例':'Open example'})).toBeInViewport();
      if (locale==='zh') {
        await expect(tour.locator('[data-eda-tour-spotlight]')).toBeVisible();
        await expect(tour.locator('svg.eda-tour-arrow')).toBeVisible();
      } else {
        await expect(page.locator('[data-sidebar-collapsed]').first()).toBeAttached();
        await expect(tour.locator('[data-eda-tour-spotlight]')).toHaveCount(0);
      }
      const shot = await native('capture');
      fs.writeFileSync(info.outputPath('welcome-'+locale+'.png'), Buffer.from(shot.data,'base64'));
    }
    expect(JSON.parse(fs.readFileSync(stateFile,'utf8')).status).toBe('seen');
    await guide('skip');
    await expect(tour).toHaveCount(0);
    expect(JSON.parse(fs.readFileSync(stateFile,'utf8')).status).toBe('skipped');
    api.close(); api = null;
    await app.close();
    app = await launch(data);
    const next = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(next);
    api = await connect(data);
    expect((await operators(api).guide('state')).active).toBe(false);
    await expect(next.locator('[data-eda-pico-tour], [data-eda-pico-tutorial]')).toHaveCount(0);
    console.log('example welcome screenshot:', info.outputPath('welcome-zh.png'));
  } finally { api?.close(); await app.close(); }
});

test('walkthrough follows the template, live question, and session-scoped results', async ({}, info) => {
  test.setTimeout(220000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-pico-flow-'));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({useProjectKey:false}));
  const question = {id:'spec', question:'Confirm the synthetic example test task?', options:[{label:'Confirm test task'},{label:'Cancel'}]};
  const model = http.createServer(async (req,res) => {
    if (req.method === 'GET') {res.end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model'}]})); return;}
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const ask = input.tools?.some(tool => tool.function?.name==='ask_user_question') && !input.messages.some(m=>m.role==='tool');
    const delta = ask ? {role:'assistant',tool_calls:[{index:0,id:'call_pico_test',type:'function',function:{
      name:'ask_user_question',arguments:JSON.stringify({questions:[question]}),
    }}]} : {role:'assistant',content:'Fixture finished.'};
    const frame = (delta, finish_reason) => 'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,
      model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(frame(delta,null)+frame({},ask?'tool_calls':'stop')+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  let app, api;
  try {
    // Configure a local mock provider in the isolated profile before presenting its once-only tour.
    app = await launch(data,false);
    const setup = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(setup);
    api = await connect(data);
    await operators(api).native('save-settings',{endpoint:`http://127.0.0.1:${model.address().port}/v1/chat/completions`,
      model:'fixture',apiKey:'sk-local-pico-fixture-only',useProjectKey:false,thinking:false});
    api.close(); api=null;
    await app.close();
    app = await launch(data);
    const page = await app.firstWindow();
    const tour = page.locator('[data-eda-pico-tour]');
    const step = name => expect(tour).toHaveAttribute('data-eda-pico-tour',name,{timeout:60000});
    await step('project');
    api = await connect(data);
    const {native,guide} = operators(api);
    const call = async (endpoint,args) => api.request('/v1/ui/call',{endpoint,args});
    const capture = async name => {
      const shot = await native('capture');
      fs.writeFileSync(info.outputPath(name+'.png'),Buffer.from(shot.data,'base64'));
    };
    await native('set-locale',{locale:'en'});
    await native('set-appearance',{theme:'iris',colorScheme:'dark'});
    await native('set-window',{width:840,height:900,zoomFactor:1.25});
    const {sessionId} = await guide('project');
    expect(sessionId).toBeTruthy();
    await step('templates');
    const pico = fs.realpathSync(path.join(data,'workspaces',require('../examples/starter.json').project));
    expect((await api.request('/v1/sessions/'+sessionId)).cwd).toBe(pico);
    await guide('templates');
    await step('template');
    await expect(tour.locator('[data-eda-tour-spotlight]')).toBeVisible();
    await expectSpotlight(page, page.getByRole('menuitem').filter({has:page.locator('[data-eda-prompt-template="implementation"]')}));
    await capture('template-en');
    await guide('template');
    await step('send');
    const {text} = await native('conversation-action',{action:'draft-state'});
    expect(text).toContain('Complete frozen RTL-to-GDSII implementation and physical signoff');
    expect(fs.existsSync(path.join(pico,'.chipgo'))).toBe(false);
    const selected = await call('session/selectModel',{request:{sessionId,provider:'eda-gateway',model:'fixture'}});
    expect(selected.ok,JSON.stringify(selected)).toBe(true);
    const sent = await call('session/prompt',{request:{sessionId,requestId:'pico-guide-test',mode:'queue',content:[{type:'text',text}]}});
    expect(sent.ok,JSON.stringify(sent)).toBe(true);
    await step('question');
    await expect(page.getByRole('region',{name:question.question})).toBeVisible();
    await expect(tour.getByRole('heading',{name:'Answer ChipGO’s question',exact:true})).toBeVisible();
    await native('set-locale',{locale:'zh'});
    await expect(tour.getByRole('heading',{name:'回答 ChipGO 的问题',exact:true})).toBeVisible();
    const panel = page.getByRole('region',{name:question.question});
    await expectSpotlight(page, panel);
    await capture('question-zh');
    await native('set-locale',{locale:'en'});
    await expect(tour.locator('[data-eda-tour-spotlight]')).toBeVisible();
    await expect(page.getByRole('button',{name:'Submit',exact:true})).toBeInViewport();
    await expectSpotlight(page, panel);
    // Position-only changes do not trigger ResizeObserver.
    await panel.evaluate(node => { node.style.translate = '0 -12px'; });
    await expectSpotlight(page, panel);
    await panel.evaluate(node => { node.style.removeProperty('translate'); });
    await expectSpotlight(page, panel);
    await capture('question-en');
    await guide('workbench');
    await step('answer');
    await guide('answer');
    await step('question');
    const cancelled = await call('session/cancel',{request:{sessionId}});
    expect(cancelled.ok, JSON.stringify(cancelled)).toBe(true);
    await expect(page.getByRole('region',{name:question.question})).toHaveCount(0);
    // Synthetic read-model receipts exercise the rest of the UI without launching an EDA process.
    await app.evaluate(({ipcMain},{sessionId,pico,workspace}) => {
      globalThis.picoReceipt = 'running';
      ipcMain.removeHandler('eda-desktop:read-workbench-summary');
      ipcMain.handle('eda-desktop:read-workbench-summary',(_event,args) => ({ok:true, workspace,summary:{status:'ok',sessions:[],
        rows:args.sessionId===sessionId?[{id:'pico-tour-fixture',sessionId,cwd:pico,tag:'example',state:globalThis.picoReceipt,
          currentStage:globalThis.picoReceipt==='running'?'route':'verify',
          verdictPassed:globalThis.picoReceipt==='completed'?true:undefined,metrics:{setup:0.2,hold:0.03}}]:[]}}));
    },{sessionId,pico,workspace:path.dirname(desktop)});
    await step('workbench');
    await guide('workbench');
    await step('flow');
    await guide('flow');
    await step('running');
    expect((await native('view-state')).workbench).toMatchObject({tab:'flow',sessionId,runId:'pico-tour-fixture'});
    await app.evaluate(()=>{globalThis.picoReceipt='completed';});
    await native('workbench-action',{action:'refresh'});
    await step('results');
    await guide('results');
    await step('accepted');
    await expect(tour.locator('[data-eda-tour-spotlight]')).toBeVisible();
    expect((await native('view-state')).workbench).toMatchObject({tab:'overview',sessionId,accepted:true});
    await capture('result-en');
    await guide('finish');
    await expect(tour).toHaveCount(0);
    expect(JSON.parse(fs.readFileSync(path.join(data,'pico-tutorial.json'),'utf8')).status).toBe('finished');
    console.log('example walkthrough screenshots:', info.outputDir);
  } finally { api?.close(); await app?.close(); await new Promise(resolve=>model.close(resolve)); }
});
