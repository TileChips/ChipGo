const {test,expect}=require('@playwright/test');
const launchWithCredentials = require('./helpers/credential-launch.cjs');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const connect=require('./helpers/native-api.cjs');

test('running chat shows a rotating wafer with localized elapsed time',async ({},info)=>{
  test.setTimeout(150000);
  const desktop=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-thinking-'));
  const project=fs.mkdtempSync(path.join(data,'project-'));
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  fs.writeFileSync(path.join(project,'timing.txt'),'old timing report\n');
  require('node:child_process').execFileSync('git',['init','--quiet',project]);
  const pending=new Map();
  let released=false;
  const finish=(res,input)=>{
    const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'local-turn',object:'chat.completion.chunk',
      created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const inspect=input.tools?.some(tool=>tool.function?.name==='eda_flow_profiles') && !input.messages?.some(message=>message.role==='tool');
    const delta=inspect?{role:'assistant',tool_calls:[{index:0,id:'call_timing_report',type:'function',function:{
      name:'eda_flow_profiles',arguments:'{}'}}]}:{role:'assistant',content:'Done'};
    res.end(chunk(delta,null)+chunk({},inspect?'tool_calls':'stop')+'data: [DONE]\n\n');
  };
  const server=http.createServer(async(req,res)=>{
    if(req.method==='GET'){
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model',owned_by:'local'}]}));
      return;
    }
    const body=[];for await(const part of req)body.push(part);
    const input=JSON.parse(Buffer.concat(body));
    if(released)finish(res,input);
    else {pending.set(res,input);res.on('close',()=>pending.delete(res));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,NO_PROXY:'127.0.0.1,localhost'};
  for(const key of ['ELECTRON_RUN_AS_NODE','HTTP_PROXY','HTTPS_PROXY','NODE_USE_ENV_PROXY'])delete env[key];
  let api,app;
  try{
    app=await launchWithCredentials({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
    const page=await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    api=await connect(data);
    const native=async(method,args={})=>{const r=await api.native(method,args);return r.value??r;};
    const call=async(endpoint,request)=>(await api.request('/v1/ui/call',{endpoint,args:{request}})).value;
    await native('save-settings',{endpoint:'http://127.0.0.1:'+server.address().port+'/v1/chat/completions',
      model:'fixture',apiKey:'sk-local-fixture-only',useProjectKey:false,thinking:false});
    const restart=await api.request('/v1/ui/desktop',{method:'restart-host'});
    await expect.poll(async()=>{
      try{return (await api.request(restart.poll)).status;}
      catch(error){
        if(['ECONNRESET','ECONNREFUSED','ENOENT'].includes(error.code) || error.message==='Invalid or missing local API discovery record')return 'restarting';
        throw error;
      }
    },{timeout:90000}).toBe('succeeded');
    await expect.poll(async()=>(await native('workbench-health')).ok,{timeout:90000}).toBe(true);
    await native('model-setup',{action:'dismiss'});
    const {workspace}=await call('workspace/create',{path:project});
    const {sessionId}=await call('session/create',{workspaceId:workspace.workspaceId});
    const selection=await call('session/selectModel',{sessionId,provider:'eda-gateway',model:'fixture'});
    expect(selection.selected.model).toBe('fixture');
    await native('navigate',{panel:'chat',sessionId});
    const prompt='Check the running indicator.';
    await call('session/prompt',{sessionId,requestId:'running-indicator-fixture',mode:'queue',content:[{type:'text',text:prompt}]});
    // The queue acknowledges before the Host assembles the first model request.
    // Wait for this turn at the gateway, independently of the UI assertions.
    await expect.poll(()=>[...pending.values()].some(input=>input.messages?.some(
      message=>message.role==='user' && JSON.stringify(message.content)?.includes(prompt)
    )),{timeout:30000,message:'The model gateway must receive the queued user message'}).toBe(true);
    const status=page.locator('[data-chat-running]');
    for(const [locale,width,colorScheme,label,timed] of [
      ['zh',1440,'light','ChipGO 正在思考',/ChipGO 正在思考，用时\s*\d/],
      ['en',960,'dark','ChipGO is thinking',/ChipGO is thinking for\s*\d/],
    ]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:820});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await expect(status.getByRole('status')).toHaveText(label);
      await expect(status).toContainText(timed);
      const icon=status.locator('.eda-thinking-wafer');
      await expect(icon).toBeVisible();
      const mode=await icon.evaluate(el=>[matchMedia('(prefers-reduced-motion: reduce)').matches,getComputedStyle(el,'::before').animationName]);
      expect(mode[1]).toBe(mode[0]?'none':'eda-thinking-wafer-spin');
      const before=await status.innerText();
      await expect.poll(()=>status.innerText()).not.toBe(before);
      await status.screenshot({path:info.outputPath('thinking-'+locale+'.png')});
    }
    // Simulate an external EDA process updating an artifact during this tool turn.
    fs.writeFileSync(path.join(project,'timing.txt'),'new timing report\n');
    released=true;
    for(const [res,input] of pending)finish(res,input);
    await expect.poll(async()=>{
      const record=await api.request('/v1/sessions/'+sessionId+'/events?limit=200');
      return record.events.map(row=>row.type);
    },{timeout:60000}).toContain('turn/end');
    await expect(status).toHaveCount(0);
    await expect.poll(()=>fs.readFileSync(path.join(project,'timing.txt'),'utf8')).toContain('new timing report');
    const card=page.locator('[data-eda-turn-changes]').last();
    await expect(card.locator('.eda-chat-change-row')).toContainText('timing.txt');
    const seq=Number(await card.getAttribute('data-eda-turn-changes'));
    for(const [locale,width,colorScheme] of [['zh',1440,'light'],['en',960,'dark']]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:820});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await expect(card.locator('header')).toContainText(locale==='zh'?'文件改动':'File changes');
      await card.screenshot({path:info.outputPath('changes-'+locale+'.png')});
      await native('right-sidebar',{action:'open-change',seq,index:0});
      const reader=page.locator('[data-eda-file-sidebar]');
      await expect(reader.locator('[data-diff=added]')).toContainText('new timing report');
      await expect(reader.locator('[data-diff=removed]')).toContainText('old timing report');
      await expect(reader.getByRole('tab')).toHaveCount(1);
      await expect(page.locator('[data-dockkit-strip]')).toHaveCount(0);
      await reader.screenshot({path:info.outputPath('review-'+locale+'.png')});
      await native('right-sidebar',{action:'close'});
    }
  }finally{
    for(const res of pending.keys())res.destroy();
    api?.close();await app?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});
