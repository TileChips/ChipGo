// Drive the source instance through its built-in API and observe the real renderer.
const {test, expect} = require('@playwright/test');
const launchWithCredentials = require('./helpers/credential-launch.cjs');
const fs = require('node:fs');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');

test('First-run model setup opens the native Models settings section', async () => {
  // The scenario starts two real Hosts, each with its own 120s startup budget,
  // plus discovery, renderer loading and the bilingual settings checks.
  test.setTimeout(420000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-model-setup-'));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({useProjectKey:false}));
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await launchWithCredentials({args:[path.join(desktop, 'dsh-shell/main.cjs')], cwd:desktop, env});
  let api;
  try {
    const page = await app.firstWindow();
    const connection = path.join(data, 'dsh-home', 'eda-agent-api', 'connection.json');
    await expect.poll(()=>fs.existsSync(connection), {timeout:150000}).toBe(true);
    api = await connect(data);
    const setup = page.locator('[role=dialog][data-shortcut-modal=settings]');
    const official = page.getByRole('dialog').filter({hasText:/预览版说明|Preview notice|preview stage|登录 DeepSeek|Sign in to DeepSeek|Add an API key to get started|添加一个 API Key 开始使用/i});
    const state = async action => (await api.native('model-setup', {action})).value;
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:90000});
    await expect(page.locator('[data-cm-defer-model]')).toBeVisible();
    await expect.poll(()=>state('state'),{timeout:15000}).toMatchObject({open:true,readiness:'unconfigured'});
    await expect(setup).toBeVisible();
    await expect(official).toHaveCount(0);
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0);
    expect((await api.native('workbench-health')).ok).toBe(true);
    expect(await state('state')).toMatchObject({open:true});
    for (const [locale,colorScheme,width,zoomFactor] of [['zh','light',1440,1],['en','dark',840,1.25]]) {
      await api.native('set-locale',{locale});
      await api.native('set-appearance',{theme:'glacier',colorScheme});
      await api.native('set-window',{width,height:860,zoomFactor});
      await api.native('settings-open');
      await expect(setup).toHaveCount(1);
      const nativeDialog = await setup.elementHandle();
      await state('open');
      expect(await setup.evaluate((node, previous)=>node===previous,nativeDialog)).toBe(true);
      await expect(setup.getByRole('button',{name:locale==='zh'?'添加模型提供商':'Add model provider',exact:true})).toBeVisible();
      await expect(setup.getByRole('button',{name:/配置 ChipGO 模型|Configure a ChipGO model/i})).toHaveCount(0);
      await expect(page.locator('.eda-model-setup')).toHaveCount(0);
      expect(await setup.evaluate(node=>{
        const {left,right,top,bottom}=node.getBoundingClientRect();
        return left>=0 && right<=innerWidth+1 && top>=0 && bottom<=innerHeight+1
          && node.scrollWidth<=node.clientWidth+1;
      })).toBe(true);
      await expect.poll(()=>setup.evaluate(node=>node.parentElement.getAnimations({subtree:true})
        .every(animation=>animation.playState==='finished' || !Number.isFinite(animation.effect?.getTiming().iterations)))).toBe(true);
      const shot=await api.native('capture');
      fs.writeFileSync(path.join(data,`model-setup-${locale}.png`),Buffer.from(shot.data,'base64'));
      expect(await state('dismiss')).toMatchObject({open:false});
      await expect(setup).toHaveCount(0);
      // At compact zoom the native sidebar collapses and makes its subtree inert.
      if(locale==='en')await expect(page.locator('[data-eda-sidebar-version]')).toBeHidden();
      await api.native('set-window',{width:1440,height:860,zoomFactor:1});
      const launcher = page.locator('[data-eda-settings-launcher]');
      await expect(launcher).toHaveAccessibleName(locale==='zh'?'设置':'Settings');
      await expect(launcher).toHaveAttribute('aria-haspopup','dialog');
      await expect(page.locator('.yHnPSG_root [aria-haspopup="menu"]')).toHaveCount(0);
      const version = page.locator('[data-eda-sidebar-version]');
      if (locale==='zh') {
        await expect(version).toBeVisible();
        expect(await version.evaluate(node=>{
          const [number, tag]=node.children;
          const first=number.getBoundingClientRect(), last=tag?.getBoundingClientRect();
          return !last || (first.right<=last.left && Math.abs((first.top+first.bottom)-(last.top+last.bottom))<=2);
        })).toBe(true);
      } else {
        await expect(version).toBeVisible();
        await expect(launcher).toBeVisible();
      }
      const sidebarShot=await api.native('capture');
      fs.writeFileSync(path.join(data,`settings-sidebar-${locale}.png`),Buffer.from(sidebarShot.data,'base64'));
      await api.native('settings-open',{section:'account'});
      await expect(setup.getByRole('button',{name:locale==='zh'?'登录':'Sign in',exact:true})).toBeVisible();
      const sections=(await api.native('settings-state')).value.sections;
      expect(sections).not.toContain('remote-connection');
      expect(sections).not.toContain('plugins');
      await expect(setup.getByRole('button',{name:/^(远程连接|Remote connections?|已加载组件|Loaded components)$/i})).toHaveCount(0);
      const feedback=setup.getByRole('button',{name:locale==='zh'?'意见反馈':'Feedback',exact:true});
      const navIcon=feedback.locator('svg[data-eda-feedback-icon]');
      await expect(navIcon).toBeVisible();
      expect(await navIcon.evaluate(icon=>{
        const box=icon.getBoundingClientRect();
        const other=icon.closest('nav').querySelector('button:not([aria-current="true"]) svg').getBoundingClientRect();
        return Math.abs(box.width-other.width)<1 && Math.abs(box.height-other.height)<1 && Math.abs(box.left-other.left)<1;
      })).toBe(true);
      await expect(launcher).toHaveAttribute('aria-expanded','true');
      await page.evaluate(()=>{
        window.testFeedbackLinks=[];
        window.open=(...args)=>{window.testFeedbackLinks.push(args);return null;};
      });
      await feedback.click();
      await expect(setup.getByRole('button',{name:locale==='zh'?'登录':'Sign in',exact:true})).toBeVisible();
      await api.native('settings-open',{section:'feedback'});
      const target=['https://github.com/TileChips/ChipGO/issues','_blank','noopener,noreferrer'];
      expect(await page.evaluate(()=>window.testFeedbackLinks)).toEqual([target,target]);
      await api.native('dismiss-dialog');
      await expect(setup).toHaveCount(0);
    }

    // Use a local endpoint and a synthetic credential. The test needs no model request.
    const key = 'synthetic-model-setup-key';
    const {settings} = await api.native('save-settings',{endpoint:'http://127.0.0.1:9/v1/chat/completions',model:'test-model',apiKey:key});
    expect(settings).toMatchObject({keySource:'stored',model:'test-model',providerMode:'custom'});
    expect(JSON.stringify(settings)).not.toContain(key);
    expect(fs.readFileSync(path.join(data,'settings.json'),'utf8')).not.toContain(key);
    const oldHost=(await api.request('/v1/health')).hostPid;
    const restart=await api.request('/v1/ui/desktop',{method:'restart-host',arguments:{}});
    let job;
    await expect.poll(async()=>{
      try {
        job=await api.request(restart.poll);
        return job.status;
      } catch (error) {
        // The old socket and discovery file disappear during replacement.
        if (['ENOENT','ECONNRESET','ECONNREFUSED','EPIPE'].includes(error.code) ||
            error.message==='Invalid or missing local API discovery record') return 'reconnecting';
        throw error;
      }
    },{timeout:180000}).toMatch(/^(succeeded|failed|interrupted)$/);
    expect(job.status,job.error?.message).toBe('succeeded');
    const current=(await api.request('/v1/health')).hostPid;
    expect(current).not.toBe(oldHost);
    expect(job.result.hostPid).toBe(current);
    expect(job.result.url).toBe(new URL(job.result.url).origin);
    const {encryptedKey}=JSON.parse(fs.readFileSync(path.join(data,'settings.json'),'utf8'));
    expect(await app.evaluate(({safeStorage},{encryptedKey,key})=>
      safeStorage.decryptString(Buffer.from(encryptedKey,'base64'))===key,
    {encryptedKey,key})).toBe(true);
    const catalog=await api.request('/v1/ui/call',{endpoint:'models/catalog',args:{}});
    expect(catalog.value.groups.find(group=>group.id==='eda-gateway')?.models).toEqual(expect.arrayContaining([expect.objectContaining({id:'test-model'})]));
    await require('./helpers/surfaces.cjs').home(page);
    await expect(official).toHaveCount(0);
    await expect(setup).toHaveCount(0);
    await state('open');
    await expect(setup.getByRole('button',{name:'Add model provider',exact:true})).toBeVisible();
    await expect(setup).not.toContainText(key);
    await state('dismiss');
    await api.native('conversation-action',{action:'view',view:'chat'});
    await expect(page.locator('[data-eda-model-selector]')).toBeVisible();
    for (const [locale, colorScheme, width, zoomFactor] of [['zh','light',1440,1], ['en','dark',840,1.25]]) {
      await api.native('set-locale',{locale});
      await api.native('set-appearance',{theme:'glacier',colorScheme});
      await api.native('set-window',{width,height:860,zoomFactor});
      const modelMenu = expanded => api.native('conversation-action',{action:'model-menu',expanded});
      expect((await modelMenu(true)).value).toEqual({expanded:true});
      const menu = page.locator('[data-eda-model-menu]');
      const list = menu.locator('[data-eda-model-list]');
      const row = list.getByRole('menuitemradio',{name:/test-model/});
      await expect(row).toBeVisible();
      const radii = await menu.evaluate(node=>{
        const viewport=node.querySelector('[data-eda-model-list]');
        const item=viewport.querySelector('[role=menuitemradio]');
        const {left,right,top,bottom}=node.getBoundingClientRect();
        const style=getComputedStyle(viewport);
        return {outer:parseFloat(getComputedStyle(node).borderTopLeftRadius), item:parseFloat(getComputedStyle(item).borderTopLeftRadius),
          background:style.backgroundImage, shadow:style.boxShadow, filter:style.backdropFilter,
          withinWindow:left>=0 && right<=innerWidth+1 && top>=0 && bottom<=innerHeight+1};
      });
      expect(radii).toMatchObject({background:'none',shadow:'none',filter:'none',withinWindow:true});
      expect(radii.outer).toBeGreaterThan(0);
      expect(radii.item).toBeGreaterThan(0);
      const shot=await api.native('capture');
      fs.writeFileSync(path.join(data,`model-picker-${locale}.png`),Buffer.from(shot.data,'base64'));
      expect((await modelMenu(false)).value).toEqual({expanded:false});
      await expect(menu).toHaveCount(0);
    }
    console.log('Model setup screenshots: '+data);
  } finally {
    api?.close();
    await app.close();
  }
});
