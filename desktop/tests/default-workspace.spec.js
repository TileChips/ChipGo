const {expect,test,_electron:electron}=require('@playwright/test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const connect=require('./helpers/native-api.cjs');
const {readWorkspaceRegistry,workspaceRegistryFile}=require('../dsh-shell/workspace-detect.cjs');

test('fresh profiles include example and keep the default conversation directory configurable',async()=>{
  test.setTimeout(180000);
  const desktop=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-default-directory-'));
  const directory=path.join(data,'workspaces','default-workspace');
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_AUTO_LANDING:'1'};
  delete env.ELECTRON_RUN_AS_NODE;
  let app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
  let api;
  try {
    const page=await app.firstWindow();
    const dialogs=[];
    page.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.dismiss();});
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    const native=async(method,args={})=>{const result=await api.native(method,args);return result.value??result;};
    expect((await native('workbench-health')).ok).toBe(true);
    await native('model-setup',{action:'dismiss'});
    const registry=workspaceRegistryFile(path.join(data,'dsh-home'));
    const pico=path.join(data,'workspaces',require('../examples/starter.json').project);
    await expect.poll(()=>readWorkspaceRegistry(registry).map(row=>row.project)).toEqual([fs.realpathSync(pico)]);
    expect(fs.existsSync(path.join(data,'dsh-home','pico-example.pending'))).toBe(false);
    expect(fs.existsSync(path.join(data,'dsh-home','pico-example.initialized'))).toBe(true);
    const {projects}=await api.request('/v1/projects');
    const sample=projects.find(project=>project.path===fs.realpathSync(pico));
    expect(sample).toBeTruthy();
    expect(fs.existsSync(path.join(pico,'.chipgo'))).toBe(false);
    const config=JSON.parse(fs.readFileSync(path.join(pico,'orfs.json'),'utf8'));
    expect(config).toEqual(require('../examples/projects/'+require('../examples/starter.json').project+'/orfs.json'));
    const {needsPowerPreflight}=await import('../harness/power-preflight.mjs');
    expect(needsPowerPreflight(pico)).toBe(false);
    const created=await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId:sample.id}}});
    expect(created.ok,JSON.stringify(created.value)).toBe(true);
    const picoSession=created.value.sessionId;
    expect((await api.request('/v1/sessions/'+picoSession)).cwd).toBe(fs.realpathSync(pico));
    expect((await native('settings')).settings).toMatchObject({defaultWorkspace:'',defaultConversationDirectory:directory});
    const hero=page.locator('[data-phase="hero"] .wSkVaW_heroWorkspaceRow');
    const workspaceChip=hero.locator('button').first();
    const custom=fs.mkdtempSync(path.join(data,'customer-design-'));
    await native('save-settings',{defaultWorkspace:custom});
    await native('navigate',{panel:'chat'});
    await expect(workspaceChip).toHaveText(path.basename(custom));
    const call=async(endpoint,request)=>{
      const result=await api.request('/v1/ui/call',{endpoint,args:{request}});
      expect(result.ok,JSON.stringify(result)).toBe(true);
      return result.value;
    };
    const legacyFolder=path.join(data,'historical','deepseek-harness','default-workspace');
    fs.mkdirSync(legacyFolder,{recursive:true});
    const {workspace:legacy}=await call('workspace/create',{path:legacyFolder});
    const {sessionId}=await call('session/create',{workspaceId:legacy.workspaceId});
    await native('navigate',{panel:'chat',sessionId});
    await expect(workspaceChip).toHaveText('默认工作区');
    await native('navigate',{panel:'workbench',sessionId,tab:'overview'});
    const headerTitle=page.locator('.eda-wb-header .eda-surface-title');
    await expect(headerTitle).toHaveText('新会话');
    await native('set-locale',{locale:'en'});
    await expect(headerTitle).toHaveText('New Session');
    await native('set-locale',{locale:'zh'});
    await native('navigate',{panel:'chat',sessionId});
    expect((await api.request('/v1/sessions/'+sessionId)).cwd).toBe(fs.realpathSync(legacyFolder));
    await native('save-settings',{defaultWorkspace:''});
    for(const [locale,width] of [['zh',1440],['en',960]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:800,zoomFactor:1});
      await native('navigate',{panel:'chat'});
      await expect.poll(async()=>{
        const view=await native('view-state');
        return view.sessionId ? (await api.request('/v1/sessions/'+view.sessionId)).cwd : null;
      }).toBe(fs.realpathSync(directory));
      await expect(workspaceChip).toHaveText(locale==='zh'?'默认工作区':'Default workspace');
      await native('navigate',{panel:'chat',sessionId:picoSession});
      await expect(workspaceChip).toHaveText(require('../examples/starter.json').project);
      await page.screenshot({path:path.join(data,locale+'-example-conversation.png')});
      await native('navigate',{panel:'chat'});
      await page.screenshot({path:path.join(data,locale+'-new-conversation.png')});
      await native('settings-open');
      await expect(page.getByText(locale==='zh'?'新对话默认目录':'Default conversation directory',{exact:true}).first()).toBeVisible();
      await page.screenshot({path:path.join(data,locale+'-settings.png')});
      await native('dismiss-dialog');
    }
    expect(dialogs).toEqual([]);
    expect(readWorkspaceRegistry(registry).map(row=>row.project)).toEqual(expect.arrayContaining(
      [fs.realpathSync(custom),fs.realpathSync(directory),fs.realpathSync(legacyFolder)]));
    await call('workspace/delete',{workspaceId:sample.id});
    api.close();
    await app.close();
    app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
    const reopened=await app.firstWindow();
    await expect(reopened.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    expect((await api.request('/v1/projects')).projects.some(row=>row.path===fs.realpathSync(pico))).toBe(false);
    expect(fs.readdirSync(path.join(pico,'rtl')).some(name=>/\.s?v$/.test(name))).toBe(true);
    console.log('Default directory screenshots:',data);
  }finally{api?.close();await app.close();}
});

test('a reused profile with only the default workspace gets example once',async()=>{
  test.setTimeout(180000);
  const desktop=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-reused-profile-'));
  const defaultDirectory=path.join(data,'workspaces','ChipGO');
  const pico=path.join(data,'workspaces',require('../examples/starter.json').project);
  const registry=workspaceRegistryFile(path.join(data,'dsh-home'));
  fs.mkdirSync(defaultDirectory,{recursive:true});
  fs.mkdirSync(path.dirname(registry),{recursive:true});
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  const defaultId=require('node:crypto').randomUUID();
  const timestamp=new Date().toISOString();
  fs.writeFileSync(registry,JSON.stringify({
    unit:{name:'workspace',version:2},
    global:{initialized:true,workspaceIds:[defaultId],archivedSessionIds:[],pinnedSessionIds:[],defaultWorkspaceId:defaultId},
    tables:{workspaces:{[defaultId]:{path:fs.realpathSync(defaultDirectory),title:'ChipGO',sessionIds:[],createdAt:timestamp,updatedAt:timestamp}}},
  }));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data,EDA_STUDIO_AUTO_LANDING:'1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const launch=()=>electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
  let app=await launch();
  let api;
  try {
    const page=await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    const {projects}=await api.request('/v1/projects');
    expect(projects).toHaveLength(2);
    expect(projects).toContainEqual(expect.objectContaining({id:defaultId,path:fs.realpathSync(defaultDirectory)}));
    const sample=projects.find(row=>row.path===fs.realpathSync(pico));
    expect(sample).toBeTruthy();
    const removed=await api.request('/v1/ui/call',{endpoint:'workspace/delete',args:{request:{workspaceId:sample.id}}});
    expect(removed.ok,JSON.stringify(removed.value)).toBe(true);
    api.close();
    await app.close();
    fs.renameSync(pico,path.join(data,'saved-example-files'));
    app=await launch();
    const reopened=await app.firstWindow();
    await expect(reopened.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api=await connect(data);
    expect((await api.request('/v1/projects')).projects.map(row=>row.id)).toEqual([defaultId]);
    expect(fs.existsSync(pico)).toBe(false);
  }finally{api?.close();await app.close();}
});
