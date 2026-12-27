const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const connect=require('./helpers/native-api.cjs');

test('main window integrates the caption with the workspace and native controls',async({},info)=>{
  test.skip(!['win32','linux'].includes(process.platform),'Uses the system title bar on this platform');
  test.setTimeout(120000);
  const cwd=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-caption-'));
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(cwd)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({cwd,env,args:[path.join(cwd,'dsh-shell/main.cjs')]});
  let api;
  try {
    const page=await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    api=await connect(data);
    const native=async(method,args={})=>{const result=await api.native(method,args);return result.value??result;};
    await native('model-setup',{action:'dismiss'});
    const bar=page.locator('#chipgo-caption');
    const caption=(action, extra={})=>native('caption-menu',{action,...extra});
    const call=async(endpoint,request)=>(await api.request('/v1/ui/call',{endpoint,args:{request}})).value;
    const project=path.join(data,'design');
    fs.mkdirSync(project);
    const {workspace}=await call('workspace/create',{path:project});
    const {sessionId}=await call('session/create',{workspaceId:workspace.workspaceId});
    await native('navigate',{panel:'chat',sessionId});
    const menu=page.locator('#chipgo-caption-menu');
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Control+Shift+Digit3');
    await expect.poll(()=>native('view-state')).toMatchObject({view:'workbench',sessionId});
    await page.keyboard.press('Control+Shift+Digit1');
    await expect.poll(()=>native('view-state')).toMatchObject({view:'chat',sessionId});
    await caption('open',{menu:'view'});
    await expect(menu).toHaveAttribute('role','menu');
    await page.keyboard.press('Control+Shift+Digit3');
    expect(await native('view-state')).toMatchObject({view:'chat',sessionId});
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Control+Shift+Digit3');
    await expect.poll(()=>native('view-state')).toMatchObject({view:'workbench',sessionId});
    await page.keyboard.press('Control+Shift+Digit1');
    await expect.poll(()=>native('view-state')).toMatchObject({view:'chat',sessionId});
    await caption('run',{command:'trajectory'});
    await expect.poll(()=>native('view-state')).toMatchObject({view:'trajectory',sessionId});
    await expect(bar.locator('[data-command=back]')).toBeEnabled();
    await caption('run',{command:'back'});
    await expect.poll(()=>native('view-state')).toMatchObject({view:'chat',sessionId});
    await expect(bar.locator('[data-command=forward]')).toBeEnabled();
    await caption('run',{command:'forward'});
    await expect.poll(()=>native('view-state')).toMatchObject({view:'trajectory',sessionId});
    await caption('run',{command:'settings'});
    await expect(page.locator('[data-shortcut-modal=settings]')).toBeVisible();
    await native('dismiss-dialog');
    await caption('run',{command:'shortcuts'});
    await expect(page.locator('[data-shortcut-modal=shortcuts]')).toBeVisible();
    await native('dismiss-dialog');
    await caption('run',{command:'new-chat'});
    await expect.poll(async()=>{const state=await native('view-state');return state.view==='chat'&&state.sessionId!==sessionId;}).toBe(true);
    await expect(page.locator('.wSkVaW_root[data-phase=hero]')).toBeVisible();

    for(const [locale,colorScheme,theme,width,zoomFactor] of [
      ['zh','light','glacier',1440,1],['en','dark','iris',1000,1.25],
      ['zh','light','jade',1000,1],['en','dark','amber',1000,1],['en','dark','classic',1000,1],
    ]) {
      await native('set-locale',{locale});
      await native('set-appearance',{theme,colorScheme,reduceTransparency:theme==='amber'});
      await native('set-window',{state:'normal',width,height:840,zoomFactor,focus:true});
      await expect(bar).toBeVisible();
      const labels=locale==='zh'?['文件','编辑','视图','帮助']:['File','Edit','View','Help'];
      await expect(bar.locator('[aria-haspopup=menu]')).toHaveText(labels);
      for(const [name,command] of [['file','open-project'],['edit','paste'],['help','shortcuts']]){
        expect(await caption('open',{menu:name})).toEqual({open:true});
        await expect(page.locator('#chipgo-caption-menu').locator(`[data-command="${command}"]`)).toBeVisible();
      }
      expect(await caption('open',{menu:'view'})).toEqual({open:true});
      await expect(menu).toBeVisible();
      await expect(menu.locator('[data-command=trajectory]')).toBeVisible();
      expect(await menu.evaluate(el=>el.getBoundingClientRect().right<innerWidth)).toBe(true);
      if(theme==='glacier'||theme==='iris'){
        const capture=await native('capture');
        fs.writeFileSync(info.outputPath(theme+'-menu.png'),Buffer.from(capture.data,'base64'));
      }
      expect(await caption('close')).toEqual({open:false});
      await expect(menu).toHaveCount(0);
      const geometry=await bar.evaluate(b=>{
        const r=navigator.windowControlsOverlay.getTitlebarAreaRect();
        return {safe:r.right,viewport:innerWidth,mark:b.lastChild.getBoundingClientRect().right,
          top:document.querySelector('.pI_x6G_frame').getBoundingClientRect().top,height:b.getBoundingClientRect().height,
          drag:getComputedStyle(b).getPropertyValue('app-region'),fill:getComputedStyle(b).backgroundImage};
      });
      expect(geometry.safe).toBeLessThan(geometry.viewport);
      expect(geometry.mark).toBeLessThan(geometry.safe);
      expect(geometry.drag).toBe('drag');
      expect(Math.abs(geometry.top-geometry.height)).toBeLessThan(1.1);
      expect(geometry.fill==='none').toBe(['amber','classic'].includes(theme));
      expect(await bar.evaluate(b=>getComputedStyle(b,'::after').content)).toBe('none');
      if(theme==='glacier'||theme==='iris'){
        await bar.screenshot({path:info.outputPath(theme+'.png')});
        if(process.platform==='win32'){
          // A compositor capture includes the system buttons omitted by capturePage.
          const png=await app.evaluate(async({BrowserWindow,desktopCapturer})=>{
            const window=BrowserWindow.getAllWindows().find(w=>w.isVisible());
            const [width,height]=window.getSize();
            const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width,height},fetchWindowIcons:false});
            const source=sources.find(s=>s.id===window.getMediaSourceId());
            if(!source || source.thumbnail.isEmpty())return null;
            const image=source.thumbnail;
            return image.crop({x:0,y:0,width:image.getSize().width,height:Math.min(image.getSize().height,75)}).toPNG().toString('base64');
          });
          if(png)fs.writeFileSync(info.outputPath(theme+'-window.png'),Buffer.from(png,'base64'));
        }
      }
    }
    await caption('run',{command:'zoom-in'});
    expect((await native('window-state')).zoomFactor).toBeCloseTo(1.2);
    await caption('run',{command:'zoom-reset'});
    expect((await native('window-state')).zoomFactor).toBeCloseTo(1);
    // A resize sent immediately after maximize must restore the native window
    // before it acknowledges the requested content bounds.
    expect((await native('set-window',{state:'maximized'})).maximized).toBe(true);
    const restored=await native('set-window',{width:1000,height:720});
    expect(restored).toMatchObject({maximized:false,contentBounds:{width:1000,height:720}});
    expect(await native('window-state')).toMatchObject({maximized:false,contentBounds:{width:1000,height:720}});
    for(const [state,flag] of [['maximized','maximized'],['normal',null],['minimized','minimized'],['normal',null],['fullscreen','fullScreen'],['normal',null]]){
      await native('set-window',{state});
      await expect.poll(async()=>{const w=await native('window-state');return flag?w[flag]:!w.maximized&&!w.minimized&&!w.fullScreen;}).toBe(true);
      if(state==='fullscreen')await expect(bar).toBeHidden();
      if(state==='normal')await expect(bar).toBeVisible();
    }
  }finally{api?.close();await app.close();}
});
