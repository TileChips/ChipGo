// The delayed summary is explicitly synthetic UI evidence. Product operations
// and screenshots use the native API; Playwright only observes rendered state.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const desktop=path.resolve(__dirname,'..');
test('opening a conversation warms its workbench and cached navigation revalidates in the background',async()=>{
  test.setTimeout(240000);
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-workbench-prefetch-'));
  const project=path.join(data,'SYNTHETIC_UI_FIXTURE');fs.mkdirSync(project);fs.writeFileSync(path.join(project,'chip.v'),'module chip; endmodule');
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_AUTO_LANDING:'1'};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});let api;
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:120000});
    api=await require('./helpers/native-api.cjs')(data);
    const native=async(m,a={})=>{const r=await api.native(m,a);return r.value??r;};
    const rpc=async(endpoint,args)=>{
      for(let attempt=0;attempt<3;attempt++){
        const r=await api.request('/v1/ui/call',{endpoint,args});
        if(r.ok)return r.value;
        if(endpoint!=='workspace/create'||!r.error?.message?.includes('EPERM')||attempt===2)throw Error(JSON.stringify(r.error));
        await new Promise(resolve=>setTimeout(resolve,300));
      }
    };
    await native('dismiss-dialog');
    const {workspace}=await rpc('workspace/create',{request:{path:project}});
    const sessions=[];for(let i=0;i<2;i++)sessions.push(await rpc('session/create',{request:{workspaceId:workspace.workspaceId}}));
    await app.evaluate(({ipcMain},{ids,root})=>{
      globalThis.prefetchFixture={calls:[],generation:1,hold:false,pending:[]};
      ipcMain.removeHandler('eda-desktop:read-workbench-summary');
      ipcMain.handle('eda-desktop:read-workbench-summary',async(_event,args)=>{
        const index=ids.indexOf(args.sessionId),generation=globalThis.prefetchFixture.generation;
        globalThis.prefetchFixture.calls.push({id:args.sessionId,progressOnly:args.progressOnly,at:Date.now()});
        if(generation===2 && globalThis.prefetchFixture.hold){
          await new Promise(resolve=>globalThis.prefetchFixture.pending.push(resolve));
        }else await new Promise(resolve=>setTimeout(resolve,1500));
        const row=g=>({id:`synthetic-run-${index}-g${g}`,tag:'SYNTHETIC_UI_FIXTURE',sessionId:args.sessionId,source:'dsh-durable',state:g===1?'running':'completed',currentStage:'route',verdictPassed:g>1,metrics:{area:100*(index+1)+g,setup:1,hold:.1,violations:0}});
        const rows=index<0?[]:generation===1?[row(1)]:[row(2),row(1)];
        return {ok:true,workspace:root,summary:{status:'ok',rows,sessions:[]}};
      });
    },{ids:sessions.map(s=>s.sessionId),root:path.dirname(desktop)});
    const timings=[];
    for(const [index,locale] of ['zh','en'].entries()){
      const sessionId=sessions[index].sessionId;
      await app.evaluate(()=>{globalThis.prefetchFixture.generation=1;});
      await native('set-locale',{locale});await native('navigate',{panel:'chat',sessionId});
      await expect.poll(async()=>{const v=await native('view-state');return v.workbenchPrefetch?.sessionId===sessionId&&v.workbenchPrefetch.ready;},{timeout:30000}).toBe(true);
      await expect(page.locator('[data-eda-workbench]')).toHaveCount(0);
      const before=await app.evaluate((_e,id)=>globalThis.prefetchFixture.calls.filter(c=>c.id===id&&!c.progressOnly).length,sessionId);
      expect(before).toBe(1);
      // Keep the new Host result blocked until navigation has shown the cache.
      // A wall-clock limit would also measure Electron IPC and window scheduling.
      await app.evaluate(()=>{globalThis.prefetchFixture.generation=2;globalThis.prefetchFixture.hold=true;});
      // The registered-panel route matches the sidebar's direct layout action;
      // the workbench route also covers the session-scoped native API entry.
      const started=Date.now();const navigated=await native('navigate',index?{panel:'eda-workbench'}:{panel:'workbench',sessionId});const elapsed=Date.now()-started;
      const initial=index?(await native('view-state')).workbench:navigated;
      timings.push({locale,sessionId,prefetchRequests:before,navigationMs:elapsed});
      expect(initial.metrics.area).toBe(100*(index+1)+1);
      await app.evaluate(()=>{
        const fixture=globalThis.prefetchFixture;
        fixture.hold=false;
        for(const resolve of fixture.pending.splice(0))resolve();
      });
      await expect.poll(async()=> (await native('view-state')).workbench?.metrics?.area,{timeout:30000}).toBe(100*(index+1)+2);
      await expect.poll(async()=> (await native('view-state')).workbench?.accepted).toBe(true);
      expect((await native('view-state')).workbench.runId).toBe(`synthetic-run-${index}-g2`);
      await native('dismiss-dialog');const shot=await api.native('capture');fs.writeFileSync(path.join(data,locale+'.png'),Buffer.from(shot.data,'base64'));
    }
    const [first,second]=sessions.map(s=>s.sessionId);
    const progress=page.locator('.eda-wb-header [data-eda-current-progress]');
    await expect(progress).toHaveAttribute('data-eda-current-progress','synthetic-run-1-g2');
    await native('workbench-action',{action:'select-option',control:'run',value:'synthetic-run-1-g1'});
    await expect(progress).toHaveAttribute('data-eda-current-progress','synthetic-run-1-g1');
    await native('workbench-action',{action:'select-option',control:'run',value:'synthetic-run-1-g2'});
    await expect(progress).toHaveAttribute('data-eda-current-progress','synthetic-run-1-g2');
    await expect(native('navigate',{panel:'workbench',sessionId:second,runId:'synthetic-run-0-g2'})).rejects.toThrow(/not owned/);
    expect((await native('view-state')).sessionId).toBe(second);
    await expect(native('workbench-action',{action:'select-open',control:'session'})).rejects.toThrow(/not available/);
    await native('navigate',{panel:'workbench',sessionId:first});
    const draft='SHARED_VIEW_DRAFT_ONLY';
    await native('workbench-action',{action:'task-prepare',task:{cwd:project,sessionId:first,prompt:draft}});
    const editor=page.locator('[contenteditable=true][role=textbox]').first();
    await expect(editor).toContainText(draft);
    await native('conversation-action',{action:'view',view:'workbench'});
    await native('navigate',{panel:'chat',sessionId:second});
    expect(await native('view-state')).toMatchObject({view:'chat',sessionId:second,workbench:null});
    await expect(editor).not.toContainText(draft);
    await native('navigate',{panel:'chat',sessionId:first});
    await expect(editor).toContainText(draft);
    await native('conversation-action',{action:'view',view:'workbench'});
    await expect.poll(async()=> (await native('view-state')).workbench?.runId).toBe('synthetic-run-0-g2');
    await native('delete-session',{sessionId:first});
    await expect.poll(async()=> (await native('view-state')).sessionId).toBeNull();
    // The delete operation may reload the isolated renderer to release a locked log.
    await native('navigate',{panel:'eda-workbench'});
    await expect(page.locator('[data-eda-empty-conversation]')).toBeVisible();
    expect((await native('view-state')).workbench.runId).toBeNull();
    await expect(native('navigate',{panel:'workbench',sessionId:first})).rejects.toThrow(/not visible/);
    const viewTabs=await native('conversation-action',{action:'open-view-menu'});
    expect(viewTabs.layout).toBe('tabs');
    expect(viewTabs.options.find(option=>option.id==='trajectory').disabled).toBe(true);
    await expect(page.locator('[data-eda-surface-tab=trajectory]')).toBeDisabled();
    await expect(native('conversation-action',{action:'view',view:'trajectory'})).rejects.toThrow(/Open a conversation/);
    await native('navigate',{panel:'workbench',sessionId:second});
    await rpc('workspace/archiveSession',{request:{sessionId:second}});
    await expect.poll(async()=> (await native('view-state')).sessionId).toBeNull();
    await native('navigate',{panel:'eda-workbench'});
    await expect(page.locator('[data-eda-empty-conversation]')).toBeVisible();
    await expect(native('navigate',{panel:'workbench',sessionId:second})).rejects.toThrow(/not visible/);
    fs.writeFileSync(path.join(data,'timings.json'),JSON.stringify(timings,null,2));expect(errors).toEqual([]);
    console.log('Workbench prefetch evidence: '+data+' '+JSON.stringify(timings));
  }finally{api?.close();await app.close();}
});
