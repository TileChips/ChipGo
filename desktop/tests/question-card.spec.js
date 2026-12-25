const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');

test('Rerun questions use the shared glass popup style in both languages', async ({}, info) => {
  test.setTimeout(150000);
  const desktop = path.resolve(__dirname, '..');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-question-card-'));
  const project = fs.mkdtempSync(path.join(data, 'design-'));
  const question = {
    id:'rerun', header:'重跑 / Rerun', question:'是否开始这一次物理重跑？ / Start this physical rerun?',
    options:[{label:'确认重跑 / Confirm rerun (Recommended)'},{label:'取消 / Cancel'}],
  };
  const model = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model',owned_by:'local'}]}));
      return;
    }
    let body = '';
    for await (const part of req) body += part;
    const input = JSON.parse(body);
    const ask = input.tools?.some(tool => tool.function?.name === 'ask_user_question') &&
      !input.messages?.some(message => message.role === 'tool');
    const delta = ask ? {role:'assistant',tool_calls:[{
      index:0,id:'call_rerun_question',type:'function',function:{
        name:'ask_user_question',arguments:JSON.stringify({questions:[question]}),
      },
    }]} : {role:'assistant',content:'Fixture finished.'};
    const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
      id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}],
    }) + '\n\n';
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.end(chunk(delta,null) + chunk({},ask?'tool_calls':'stop') + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_AUTO_LANDING:'1'};
  for(const key of ['ELECTRON_RUN_AS_NODE','HTTP_PROXY','HTTPS_PROXY','NODE_USE_ENV_PROXY'])delete env[key];
  let api, app;
  try {
    app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
    const page=await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    const native=async(...args)=>{const result=await api.native(...args);return result.value??result;};
    const call=async(endpoint,request)=>{
      const result=await api.request('/v1/ui/call',{endpoint,args:{request}});
      expect(result.ok,endpoint).toBe(true);
      return result.value;
    };
    await native('save-settings',{endpoint:`http://127.0.0.1:${model.address().port}/v1/chat/completions`,
      model:'fixture',apiKey:'sk-question-fixture-only',useProjectKey:false,thinking:false});
    const restart=await api.request('/v1/ui/desktop',{method:'restart-host'});
    await expect.poll(async()=>{
      try {return (await api.request(restart.poll)).status;}
      catch(error){
        if(['ECONNRESET','ECONNREFUSED','ENOENT'].includes(error.code)||error.message==='Invalid or missing local API discovery record')return 'restarting';
        throw error;
      }
    },{timeout:90000}).toBe('succeeded');
    await native('model-setup',{action:'dismiss'});
    const {workspace}=await call('workspace/create',{path:project});
    const {sessionId}=await call('session/create',{workspaceId:workspace.workspaceId});
    await call('session/selectModel',{sessionId,provider:'eda-gateway',model:'fixture'});
    await native('navigate',{panel:'chat',sessionId});
    await call('session/prompt',{sessionId,requestId:'question-card-fixture',mode:'queue',
      content:[{type:'text',text:'Ask the synthetic rerun question.'}]});

    const card=page.getByRole('region',{name:question.question});
    await expect(card).toBeVisible({timeout:40000});
    for(const [locale,width,scheme,submit,skip] of [['zh',1440,'light','提交','跳过'],['en',900,'dark','Submit','Skip']]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:scheme,reduceTransparency:locale==='en'});
      await native('set-window',{width,height:800,zoomFactor:locale==='en'?1.25:1});
      await expect(card.getByRole('radio',{name:/Confirm rerun/})).toHaveAttribute('aria-checked','true');
      await expect(card.getByRole('radio',{name:/Cancel/})).toHaveAttribute('aria-checked','false');
      await expect(card.getByRole('heading')).toHaveCSS('font-weight','600');
      await expect(card.locator(':scope > header')).toHaveCSS('background-image','none');
      const submitButton=card.getByRole('button',{name:submit,exact:true});
      await expect(submitButton).toBeEnabled();
      await expect(submitButton).toHaveCSS('background-image',/^linear-gradient/);
      await expect(submitButton).toBeInViewport({ratio:0.99});
      await expect(card.getByRole('button',{name:skip,exact:true})).toBeVisible();
      expect(await card.evaluate(node=>node.scrollWidth <= node.clientWidth+1)).toBe(true);
      const capture=await native('capture');
      fs.writeFileSync(info.outputPath(`question-card-${locale}.png`),Buffer.from(capture.data,'base64'));
    }
  } finally {
    api?.close();
    await app?.close();
    await new Promise(resolve=>model.close(resolve));
  }
});
