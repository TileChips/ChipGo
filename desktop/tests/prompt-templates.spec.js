const {expect, test, _electron:electron} = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');

test('new chat templates fill the current draft in both languages', async () => {
  test.setTimeout(150000);
  const desktop = path.resolve(__dirname, '..');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-templates-'));
  const project = fs.mkdtempSync(path.join(data, 'design-'));
  fs.writeFileSync(path.join(data,'settings.json'), JSON.stringify({useProjectKey:false}));
  const env = {...process.env, EDA_WORKSPACE:path.dirname(desktop), EDA_STUDIO_TEST_DATA:data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
  let api;
  try {
    const page = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    api = await connect(data);
    const native = async (method,args) => {
      const result = await api.native(method,args);
      return result.value ?? result;
    };
    const call = async (endpoint,request) => {
      const result = await api.request('/v1/ui/call',{endpoint,args:{request}});
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.value;
    };
    const apply = template => native('conversation-action',{action:'apply-prompt-template',template});
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    expect((await native('workbench-health')).ok).toBe(true);
    await native('set-locale',{locale:'zh'});
    await native('navigate',{panel:'chat'});
    const initialHero = page.locator('[data-phase="hero"]');
    await expect(initialHero.getByRole('button',{name:'提示词模板'})).toBeVisible();
    const wafer = initialHero.locator('canvas.eda-hero-wafer');
    await expect(wafer).toBeVisible();
    for (const [theme,scheme] of [['glacier','light'],['jade','dark'],['iris','light'],['amber','dark'],['classic','light']]) {
      await native('set-appearance',{theme,colorScheme:scheme});
      await expect(wafer).toHaveAttribute('data-renderer',/^(webgl|canvas)$/);
      await page.screenshot({path:path.join(data,'wafer-'+theme+'.png')});
    }
    for(const [theme,locale,colorScheme] of [['jade','zh','light'],['iris','en','dark']]){
      await native('set-appearance',{theme,colorScheme});
      await native('set-locale',{locale});
      await native('settings-open');
      const swatches=page.locator('[data-eda-accent] .eda-accent-swatch');
      await expect(page.locator('.eda-accent-options legend')).toHaveText(locale==='zh'?'全局配色':'App color preset');
      await expect(swatches).toHaveCount(4);
      const fills=await swatches.evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundImage));
      expect(new Set(fills).size).toBe(4);
      expect(fills.every(fill=>fill.startsWith('linear-gradient('))).toBe(true);
      await expect(page.locator('[data-eda-accent="'+theme+'"]')).toHaveAttribute('aria-pressed','true');
      await page.screenshot({path:path.join(data,'palette-'+locale+'.png')});
      await native('dismiss-dialog');
    }
    await native('set-locale',{locale:'zh'});
    if(!await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches)){
      const frame=async()=>(await wafer.screenshot()).toString('base64');
      const first=await frame();
      // After the opening animation the wafer rests until a pointer wakes it.
      const pulse=await native('material-preview',{surface:'wafer',state:'hover',x:.5,y:.5});
      expect(pulse.waves).toBeGreaterThan(0);
      await expect.poll(async()=>await frame()!==first).toBe(true);
      await expect(wafer).toHaveAttribute('data-waves','0');
      const cadence=await wafer.evaluate(async el=>{
        const times=[];
        for(let i=0;i<51;i++)times.push(await new Promise(resolve=>requestAnimationFrame(resolve)));
        const gaps=times.slice(1).map((at,i)=>at-times[i]).sort((a,b)=>a-b);
        return {renderer:el.dataset.renderer,median:gaps[24],p95:gaps[47]};
      });
      console.log('Wafer frame intervals (ms)',cadence);
      await native('material-preview',{surface:'wafer',state:'dismiss'});
    }
    await native('settings-open');
    await expect(page.getByRole('checkbox',{name:'减少透明效果'})).not.toBeChecked();
    await native('set-appearance',{reduceTransparency:true});
    await expect(wafer).toHaveCount(0);
    await expect(page.getByRole('checkbox',{name:'减少透明效果'})).toBeChecked();
    await native('dismiss-dialog');
    expect(JSON.parse(fs.readFileSync(path.join(data,'settings.json'),'utf8')).reduceTransparency).toBe(true);
    await native('set-appearance',{theme:'glacier',reduceTransparency:false});
    await expect(wafer).toBeVisible();
    if (await initialHero.locator('[contenteditable=true][role=textbox]').count() === 0) {
      await expect(initialHero.getByRole('button',{name:'提示词模板'})).toBeDisabled();
    }
    const {workspace} = await call('workspace/create',{path:project});
    const make = () => call('session/create',{workspaceId:workspace.workspaceId,agentPreset:'chipgo-frontend'});
    let sessionId;
    const hero = page.locator('[data-phase="hero"]');
    const picker = hero.locator('[data-eda-prompt-templates]');
    const draft = hero.locator('[contenteditable=true][role=textbox]');
    for (const [locale,width,title,mode,options] of [
      ['zh',1440,'提示词模板','前端设计',['RTL 设计','功能验证','后端实现','时序分析','功耗分析']],
      ['en',960,'Prompt templates','Front-end Design',['RTL design','Functional verification','Physical implementation','Timing analysis','Power analysis']],
    ]) {
      ({sessionId} = await make());
      await native('navigate',{panel:'chat',sessionId});
      await native('set-locale',{locale});
      await native('set-window',{width,height:820,zoomFactor:1});
      await expect(picker).toHaveAccessibleName(title);
      const modeButton = hero.getByRole('button',{name:mode,exact:true});
      expect(await picker.getAttribute('class')).toBe(await modeButton.getAttribute('class'));
      await expect.poll(async () => {
        const [trigger, preset] = await Promise.all([picker.boundingBox(), modeButton.boundingBox()]);
        if (!trigger || !preset) return false;
        const gap = trigger.x - preset.x - preset.width;
        return Math.abs(trigger.y - preset.y) < 3 && gap >= -1 && gap < 12;
      }, `${locale} prompt and mode buttons align after resizing`).toBe(true);
      const menu = await native('conversation-action',{action:'open-prompt-templates'});
      expect(menu.options.map(row=>row.label)).toEqual(options);
      const rows = page.getByRole('menu').getByRole('menuitem');
      await expect(rows.locator('[data-eda-template-name]')).toHaveText(options);
      const visible = await rows.evaluateAll(nodes => nodes.every(node => {
        const box = node.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1 &&
          node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
      }));
      expect(visible).toBe(true);
      await expect(picker).toHaveAttribute('aria-expanded','true');
      await page.screenshot({path:path.join(data,locale+'.png')});
      const {promptTemplates} = await import('../../plugins/dsh/workbench/src/prompt-template-catalog.mjs');
      for (const template of promptTemplates) {
        expect(/\p{Script=Han}/u.test(template[locale].prompt)).toBe(locale === 'zh');
        expect((await apply(template.id)).applied).toBe(true);
        await expect(draft).toHaveText(template[locale].prompt,{useInnerText:true});
        const lines = await draft.evaluate(editor => Array.from(editor.children, paragraph => paragraph.textContent));
        expect(lines).toEqual(template[locale].prompt.split('\n'));
        expect(lines.every(line => line === line.trimStart())).toBe(true);
        await expect(draft).toBeFocused();
        if(template.id==='implementation'){
          await page.screenshot({path:path.join(data,locale+'-draft.png')});
        }
      }
      await expect(hero.getByRole('button',{name:mode,exact:true})).toBeVisible();
    }
    const second = await make();
    await native('navigate',{panel:'workbench',sessionId:second.sessionId});
    await native('workbench-action',{action:'task-prepare',task:{cwd:project,sessionId:second.sessionId,prompt:'Use a 10 ns clock.'}});
    await apply('timing');
    await expect(draft).toContainText('Use a 10 ns clock.');
    await expect(draft).toContainText('worst path');
    await native('navigate',{panel:'chat',sessionId});
    await expect(draft).toContainText('VCD/SAIF');
    await expect(draft).not.toContainText('10 ns');
    console.log('Prompt template captures:',data);
  } finally {
    api?.close();
    await app.close();
  }
});

test('personal templates persist locally, update the menu and only edit the draft', async ({}, testInfo) => {
  test.setTimeout(180000);
  const desktop=path.resolve(__dirname,'..');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-personal-'));
  const project=fs.mkdtempSync(path.join(data,'project-'));
  fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({useProjectKey:false}));
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data};
  delete env.ELECTRON_RUN_AS_NODE;
  const launch=()=>electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
  let app, api, page;
  const native = async (method,args) => {
    const result = await api.native(method,args);
    return result.value ?? result;
  };
  const start = async () => {
    app=await launch();
    page=await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    api=await connect(data);
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    await native('set-window',{width:980,height:720,zoomFactor:1});
  };
  const settings=async locale=>{
    await native('set-locale',{locale});
    await native('settings-open',{section:'prompt-templates'});
    const section=page.locator('[data-eda-template-settings]');
    await expect(section).toBeVisible();
    return section;
  };
  try {
    await start();
    const {workspace}=(await api.request('/v1/ui/call',{endpoint:'workspace/create',args:{request:{path:project}}})).value;
    const {sessionId}=(await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{
      workspaceId:workspace.workspaceId,agentPreset:'chipgo-frontend'}}})).value;
    await native('navigate',{panel:'chat',sessionId});
    let section=await settings('zh');
    await expect(section.getByRole('heading')).toHaveText('我的模板');
    await section.locator('[data-eda-template-new]').click();
    const save=section.locator('[data-eda-template-save]');
    await expect(save).toBeDisabled();
    const label='我的检查清单';
    const text='保留接口并检查约束。\n\nShow the worst path <clk> & the evidence.';
    await section.locator('[data-eda-template-label]').fill(label);
    await section.locator('[data-eda-template-text]').fill(text);
    await page.screenshot({path:testInfo.outputPath('templates-zh.png')});
    await save.click();
    const entry=section.locator('[data-eda-template-edit]');
    await expect(entry).toContainText(label);
    const id=await entry.getAttribute('data-eda-template-edit');
    await native('dismiss-dialog');
    const menu=await native('conversation-action',{action:'open-prompt-templates'});
    expect(menu.options.at(-1)).toEqual({id,label});
    await page.locator('[data-eda-prompt-template="'+id+'"]').click();
    await expect(page.locator('[data-phase=hero] [contenteditable=true][role=textbox]')).toHaveText(text,{useInnerText:true});
    await expect(page.locator('[data-eda-workbench]')).toHaveCount(0);
    api.close();
    await app.close();
    await start();
    section=await settings('en');
    await expect(section.getByRole('heading')).toHaveText('My templates');
    await section.locator('[data-eda-template-edit]').click();
    await expect(section.locator('[data-eda-template-text]')).toHaveValue(text);
    await section.locator('[data-eda-template-label]').fill('Review the design');
    await section.locator('[data-eda-template-text]').fill('Updated prompt');
    await section.locator('[data-eda-template-save]').click();
    await expect(section.locator('[data-eda-template-edit]')).toContainText('Review the design');
    await page.screenshot({path:testInfo.outputPath('templates-en.png')});
    await section.locator('[data-eda-template-edit]').click();
    await section.locator('[data-eda-template-delete]').click();
    await section.locator('[data-eda-template-delete-confirm]').click();
    await expect(section.locator('[data-eda-template-edit]')).toHaveCount(0);
    await expect(section).toContainText('No custom templates yet');
    await native('dismiss-dialog');
    await native('navigate',{panel:'chat',sessionId});
    const final=await native('conversation-action',{action:'open-prompt-templates'});
    expect(final.options).toHaveLength(5);
    expect(final.options.some(item=>item.id===id)).toBe(false);
  } finally {
    api?.close();
    await app?.close();
  }
});
