const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');

test('Chinese and English UI use the system font across ChipGO surfaces', async ({}, testInfo) => {
  // This check starts the application twice, including a cold profile.
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-system-font-'));
  const project = path.join(data, 'design');
  fs.mkdirSync(project);
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const launch = () => electron.launch({args:[path.join(desktop, 'src/main.cjs')], cwd:desktop, env});
  let app = await launch();
  let api;
  try {
    const page = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    await expect.poll(() => fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')), {timeout:120000}).toBe(true);
    api = await connect(data);
    const {native,request} = api;
    await expect(page.locator('body')).toHaveCSS('--dsh-content-font-size','16px');
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const session = await request('/v1/sessions',{cwd:project});
    for (const [locale,width,appearanceLabel] of [['zh',900,'界面材质'],['en',1280,'Interface material']]) {
      await native('set-window',{width,height:900,zoomFactor:1});
      await native('set-locale',{locale});
      await require('./helpers/surfaces.cjs').expectProductTitle(page,locale);
      await native('set-appearance',{theme:'glacier',colorScheme:'light'});
      await native('navigate',{panel:'workbench',sessionId:session.id,tab:'overview'});
      const tabs = page.locator('.eda-workbench-tabs');
      await expect(tabs).toBeVisible();
      await expect(tabs.locator('[role="tab"]').first()).toHaveCSS('font-family',/^system-ui/);
      const heading = page.locator('.eda-page-head h1');
      await expect(heading).toHaveCSS('font-size','22px');
      await expect(heading).toHaveCSS('letter-spacing',locale === 'zh' ? /^(normal|0px)$/ : '-0.44px');
      await page.locator('[data-eda-workspace-island]').screenshot({path:testInfo.outputPath('font-workbench-'+locale+'.png')});
      await native('settings-open');
      const appearance = page.locator('[data-eda-appearance-settings]');
      await expect(appearance.locator('h3')).toHaveText(appearanceLabel);
      await expect(appearance.locator('h3')).toHaveCSS('font-family',/^system-ui/);
      const labels = await appearance.locator('h3, legend').evaluateAll(nodes=>nodes.map(node=>{
        const style=getComputedStyle(node);
        return [style.fontSize,style.lineHeight,style.fontWeight];
      }));
      expect(labels).toEqual([['14px','22px','600'],['14px','22px','600']]);
      const current = page.locator('[data-shortcut-modal="settings"] nav button[aria-current=true]');
      await page.keyboard.press('Tab');
      await current.focus();
      await expect(current).toHaveCSS('outline-offset','-2px');
      const fontSizeStepper = page.getByRole('button',{name:locale==='zh'?'增大字号':'Increase font size',exact:true}).locator('../..');
      await expect(fontSizeStepper.getByText('16',{exact:true})).toBeVisible();
      if (locale === 'zh') {
        const window = await app.browserWindow(page);
        const fonts = await window.evaluate(async ({webContents}) => {
          const inspector = webContents.debugger;
          inspector.attach('1.3');
          try {
            await inspector.sendCommand('DOM.enable');
            await inspector.sendCommand('CSS.enable');
            const {root} = await inspector.sendCommand('DOM.getDocument');
            const {nodeId} = await inspector.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector:'#eda-appearance-title'});
            const {fonts} = await inspector.sendCommand('CSS.getPlatformFontsForNode',{nodeId});
            return fonts;
          } finally {
            inspector.detach();
          }
        });
        expect(fonts.some(font=>/YaHei|PingFang|Hiragino Sans GB|Noto Sans (?:CJK )?SC/i.test(font.familyName) && font.glyphCount>0)).toBe(true);
        expect(fonts.every(font=>!font.isCustomFont)).toBe(true);
        await testInfo.attach('Chinese system glyphs',{body:JSON.stringify(fonts),contentType:'application/json'});
      }
      expect(await appearance.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await appearance.screenshot({path:testInfo.outputPath('font-settings-'+locale+'.png')});
      await native('dismiss-dialog');
      await native('navigate',{panel:'chat',sessionId:session.id});
      const composer = page.locator('[contenteditable=true][role=textbox]').filter({visible:true}).first();
      await expect(composer).toHaveCSS('font-family',/^system-ui/);
      await expect(composer).toHaveCSS('font-size','16px');
      const capture = await native('capture');
      fs.writeFileSync(testInfo.outputPath('font-chat-'+locale+'.png'),Buffer.from(capture.data,'base64'));
      await native('set-window',{width:900,height:900,zoomFactor:1.25});
      await native('set-appearance',{theme:'glacier',colorScheme:'dark'});
      await native('navigate',{panel:'workbench',sessionId:session.id,tab:'overview'});
      await expect(heading).toBeVisible();
      const island = page.locator('[data-eda-workspace-island]');
      await expect.poll(() => island.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return bounds.left >= -1 && bounds.right <= innerWidth+1 && node.scrollWidth <= node.clientWidth+1;
      })).toBe(true);
      const darkCapture = await native('capture');
      fs.writeFileSync(testInfo.outputPath('font-workbench-dark-'+locale+'.png'),Buffer.from(darkCapture.data,'base64'));
    }
    const changed = await request('/v1/ui/call',{endpoint:'settings/update',args:{ns:'ui-theme',patch:{fontSize:18}}});
    expect(changed.ok,JSON.stringify(changed.value)).toBe(true);
    api.close();
    await app.close();
    app = await launch();
    const reopened = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(reopened);
    await expect(reopened.locator('body')).toHaveCSS('--dsh-content-font-size','18px');
  } finally {
    api?.close();
    await app.close();
  }
});

test('glass themes persist, preserve workbench geometry and operate in both locales', async () => {
  test.setTimeout(300000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-glass-ui-'));
  fs.writeFileSync(path.join(desktop, '.runtime/glass-profile-path.txt'), data);
  const project = path.join(data, 'design'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'chip.v'), '// SYNTHETIC UI FIXTURE\nmodule chip(input clk, output q); assign q=clk; endmodule');
  fs.writeFileSync(path.join(project, 'pnr.sdc'), 'create_clock -name clk -period 20 [get_ports clk]\n'+
    '# '+ 'constraint_path/'.repeat(28)+'\n'+'# Constraint fixture\n'.repeat(120));
  fs.writeFileSync(path.join(project, 'tb_chip.sv'), 'module tb_chip; endmodule\n');
  fs.writeFileSync(path.join(project, 'orfs.json'), '{}\n');
  fs.writeFileSync(path.join(project, 'sources.f'), 'chip.v\n');
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args:[path.join(desktop, 'src/main.cjs')], cwd:desktop, env});
  try {
    const page = await app.firstWindow();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await expect.poll(() => fs.existsSync(path.join(data, 'dsh-home/eda-agent-api/connection.json')), {timeout:120000}).toBe(true);
    const api = await connect(data);
    const native = async (method,args={}) => {const result=await api.native(method,args); return result.value ?? result;};
    const rpc = async (endpoint,args) => {
      for(let attempt=0;attempt<3;attempt++){
        const result=await api.request('/v1/ui/call',{endpoint,args});
        if(result.ok)return result.value;
        // Workspace creation is keyed by its path. Retry only a transient
        // Windows storage rename lock; all other API failures remain failures.
        if(endpoint!=='workspace/create'||!result.error?.message?.includes('EPERM')||attempt===2)throw Error(JSON.stringify(result));
        await new Promise(resolve=>setTimeout(resolve,300));
      }
    };
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:15000});
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const workspace=(await rpc('workspace/create',{request:{path:project}})).workspace;
    const session=(await rpc('session/create',{request:{workspaceId:workspace.workspaceId}}));
    await rpc('session/rename',{request:{sessionId:session.sessionId,title:'Glass UI · SYNTHETIC visual check'}});
    // Read-only presentation fixture. No EDA run/model call is created by this test.
    const row={id:'glass-ui-fixture',tag:'SYNTHETIC_UI_FIXTURE',sessionId:session.sessionId,source:'dsh-durable',state:'completed',currentStage:'verification',verdictPassed:true,attempts:1,benchmark:'chip',metrics:{area:43050,setup:3.6594,hold:.2204,violations:0},power:{totalW:.001,measurementType:'vectorless'},engineering:{steps:[{name:'SYNTHETIC_YOSYS',status:'output-recorded',seconds:12}]},
      evidenceDir:'desktop/eda/.runtime',
      artifacts:Object.fromEntries(['gds','def','lef','nl','odb','sdc'].map(kind=>[kind,{path:`output/chip.${kind}`,bytes:4096}]))};
    await app.evaluate(({ipcMain},{root,row})=>{ipcMain.removeHandler('eda-desktop:read-workbench-summary');ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',rows:[row],sessions:[]}}));},{root:path.dirname(desktop),row});
    await native('navigate',{panel:'workbench',sessionId:session.sessionId,tab:'overview'});
    // The conversation prefetch may already hold an empty snapshot from before
    // the fixture handler was installed. Revalidate through the product API.
    await native('workbench-action',{action:'refresh'});
    await expect(page.locator('[data-eda-status-action="delivery"]')).toBeVisible();
    await expect(page.locator('[data-eda-status-action="delivery"] svg')).toHaveCount(0);
    await expect(page.locator('#eda-page-overview .eda-kpi-value').first()).toHaveCSS('font-size','24px');
    await expect(page.locator('#eda-page-overview .eda-kpi-value').first()).toHaveCSS('font-weight','700');
    await expect(page.locator('#eda-page-overview .eda-heading-progress[role=progressbar]')).toHaveCount(2);
    const passedStage=page.locator('[data-eda-pipeline] [data-eda-badge-state=pass]').first();
    const expectResultPill=async(pill,paths)=>{
      await expect(pill).toHaveCSS('border-radius','999px');
      await expect(pill).toHaveCSS('font-weight','600');
      await expect(pill).not.toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      const icon=pill.locator('.eda-status-mark svg');
      await expect(icon).toHaveCSS('stroke-width','3.5px');
      await expect(icon.locator('path')).toHaveCount(paths);
    };
    await expectResultPill(passedStage,1);
    await expect(page.locator('[data-eda-acceptance-rail] [data-eda-badge-state=unknown] .eda-status-dot').first()).toBeVisible();
    const capture=async name=>{if(!name.startsWith('settings-')&&!name.startsWith('loading-')) {await native('dismiss-dialog'); await expect(page.locator('[role=dialog]')).toHaveCount(0);}const c=await api.native('capture');fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(c.data,'base64'));};
    const geometry=()=>page.locator('.eda-workbench').evaluate(el=>({x:el.getBoundingClientRect().x,width:el.getBoundingClientRect().width,panels:[...el.querySelectorAll('.eda-stage-record')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height];})}));
    await native('set-window',{width:1440,height:940,zoomFactor:1});
    await native('set-locale',{locale:'en'});
    await native('set-appearance',{theme:'classic',colorScheme:'light'});
    await expect(page.locator('.eda-stage-record')).toHaveCount(2,{timeout:30000});
    await capture('classic-en');
    expect((await native('appearance-state')).surfaceStyle).toBe('classic');
    for(const colorScheme of ['light','dark']){
      let base;
      const palettes = {canvas:new Set(),sidebar:new Set(),workbench:new Set(),startup:new Set(),reading:new Set(),semantics:new Set()};
      const accents = new Set();
      for(const theme of ['glacier','jade','amber','iris']){
        const result=await native('set-appearance',{theme,colorScheme});
        expect(result.theme).toBe(theme);
        expect(result.colorScheme).toBe(colorScheme);
        expect(result.surfaceStyle).toBe('glass');
        await expect(page.locator('body')).toHaveAttribute('data-eda-appearance',theme);
        const colors=await page.evaluate(()=>{
          const background=(selector, lowerIsland=false)=>{
            const node=document.querySelector(selector);
            const style=getComputedStyle(node,lowerIsland || node.hasAttribute('data-cm-liquid')?'::before':null);
            return `${style.backgroundColor} ${style.backgroundImage} ${style.boxShadow}`;
          };
          const tokens=getComputedStyle(document.body);
          const card=getComputedStyle(document.querySelector('.eda-workbench .eda-card'));
          const semantics=['--eda-ok-text','--eda-warn-text','--eda-bad-text','--cm-info','--cm-ink'].map(key=>tokens.getPropertyValue(key)).join('/');
          return {ground:tokens.backgroundImage,reading:card.backgroundColor,blur:card.backdropFilter,semantics,accent:tokens.getPropertyValue('--cm-action-fill'),canvas:background('body'),sidebar:background('.pI_x6G_sidebarCol'),header:background('.eda-wb-header'),workbench:background('.eda-wb-workspace',true)};
        });
        for(const surface of ['canvas','sidebar','workbench','reading','semantics'])palettes[surface].add(colors[surface]);
        expect(colors.ground).toContain('radial-gradient');
        expect(colors.blur).toBe('none');
        expect(colors.reading).toMatch(/^rgb\(/);
        accents.add(colors.accent);
        expect(colors.workbench).toBe(colors.sidebar);
        expect(colors.workbench).toBe(colors.header);
        await capture(theme+'-'+colorScheme+'-en');
        if(theme==='glacier'){
          await native('set-window',{width:1440,height:940,zoomFactor:1.25});
          await capture('glacier-'+colorScheme+'-zoom125-en');
          await native('set-window',{width:1440,height:940,zoomFactor:1});
        }
        await native('workbench-action',{action:'focus-section',section:'top'});
        const measured=await geometry();
        if(base)expect(measured).toEqual(base);
        else base=measured;
        await native('loading-preview',{visible:true});
        await expect(page.locator('#eda-boot-card')).toBeVisible();
        const startup=await page.locator('#eda-boot-overlay').evaluate(e=>getComputedStyle(e).backgroundImage);
        expect(startup).toContain('radial-gradient');
        palettes.startup.add(startup);
        expect(await page.locator('#eda-boot-card').evaluate(e=>getComputedStyle(e).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
        expect(await page.locator('#eda-boot-progress').evaluate(e=>getComputedStyle(e).backdropFilter)).toContain('blur');
        await capture('loading-'+theme+'-'+colorScheme+'-en');
        await native('loading-preview',{visible:false});
        await expect(page.locator('#eda-boot-overlay')).toHaveCount(0);
      }
      expect(accents.size).toBe(4);
      for(const [surface,variants] of Object.entries(palettes))expect(variants.size,`${surface} in ${colorScheme}`).toBe(surface==='semantics'?1:4);
    }
    const rowHeights=[];
    for (const density of ['compact','standard','comfortable']){
      expect((await native('set-appearance',{density})).density).toBe(density);
      await expect(page.locator('body')).toHaveAttribute('data-eda-density',density);
      const row=page.locator('.eda-stage-record-row').first();
      rowHeights.push(await row.evaluate(e=>e.getBoundingClientRect().height));
      await expect(page.locator('#eda-page-overview .eda-kpi-value').first()).toHaveCSS('font-size','24px');
    }
    expect(rowHeights[0]).toBeLessThan(rowHeights[1]);
    expect(rowHeights[1]).toBeLessThan(rowHeights[2]);
    await native('set-appearance',{theme:'jade',colorScheme:'dark',density:'standard'});
    for(const locale of ['zh','en']){
      await native('set-locale',{locale});
      await native('loading-preview',{visible:true});
      await expect(page.locator('#eda-boot-hint')).toHaveCount(0);
      await expect(page.locator('#eda-boot-progress')).toHaveAccessibleName(locale==='zh'?'启动进度':'Startup progress');
      await capture('loading-'+locale);
      await native('loading-preview',{visible:false});
      await expect(page.locator('#eda-boot-overlay')).toHaveCount(0);
      await native('settings-open');
      await expect(page.locator('[data-eda-appearance-settings]')).toBeVisible();
      await expect(page.locator('#eda-density')).toHaveAccessibleName(locale==='zh'?'信息密度':'Information density');
      await expect(page.locator('#eda-density option')).toHaveText(locale==='zh'?['舒适','标准','紧凑']:['Comfortable','Standard','Compact']);
      await expect(page.locator('.eda-accent-options legend')).toHaveText(locale==='zh'?'全局配色':'App color preset');
      await expect(page.locator('[data-eda-theme]')).toHaveCount(2);
      await expect(page.locator('[data-eda-theme=glass], [data-eda-accent=jade]')).toHaveCount(2);
      await expect(page.locator('[data-eda-accent=jade]')).toHaveAttribute('aria-pressed','true');
      await expect(page.locator('._8HJdBW_themeCube[aria-pressed=true]')).toHaveText(locale==='zh'?'深色':'Dark');
      await capture('settings-'+locale);
      await native('dismiss-dialog');
      await native('navigate',{panel:'workbench',sessionId:session.sessionId,runId:row.id,tab:'overview'});
      for(const tab of ['issues','flow','ppa','spec','history']){
        await native('navigate',{panel:'workbench',tab});
        const panel=page.locator('#eda-page-'+tab);
        await expect(panel).toBeVisible();
        await expect(panel.locator('h1')).toHaveText(await page.locator(`[data-eda-tab=${tab}] span`).textContent());
        if(tab==='flow'){
          const placeholders=panel.locator('[data-eda-flow] .eda-empty > strong');
          await expect(placeholders).toHaveCount(3);
          const styles=await placeholders.evaluateAll(nodes=>nodes.map(node=>{
            const style=getComputedStyle(node);
            return [style.fontFamily,style.fontSize,style.fontWeight,style.color,style.lineHeight];
          }));
          expect(styles[1]).toEqual(styles[0]);
          expect(styles[2]).toEqual(styles[0]);
          const [activity,log]=await panel.locator('.eda-flow-evidence .eda-empty').evaluateAll(nodes=>
            nodes.map(node=>node.getBoundingClientRect().top));
          expect(Math.abs(activity-log)).toBeLessThan(1);
        }
        if(tab==='ppa'){
          const ledger=panel.locator('.eda-opt-ledger');
          await expect(ledger.getByRole('columnheader',{name:'WNS (ns)',exact:true})).toBeVisible();
          const selected=ledger.locator('tr[aria-selected=true]');
          await expect(selected.locator(':scope > :first-child')).toHaveCSS('box-shadow','none');
          await expect(selected.locator('th[scope=row] strong')).toHaveText('#1');
          const bottomGap=await ledger.evaluate(table=>{
            const card=table.closest('.eda-opt-section');
            const region=table.closest('.eda-table-region');
            return card.getBoundingClientRect().bottom-region.getBoundingClientRect().bottom;
          });
          expect(bottomGap).toBeGreaterThanOrEqual(8);
          await native('workbench-action',{action:'focus-section',section:'comparison'});
          const qor=page.locator('[data-eda-opt-matrix=empty]');
          await expect(qor.locator('[data-eda-evidence-empty]')).toBeVisible();
          await expect(qor.locator('table')).toHaveCount(0);
          await expect(panel.locator('[data-eda-opt-targets] .eda-kpi')).toHaveCount(6);
          await expect(panel.locator('[data-eda-opt-targets] .eda-kpi-label').first()).toHaveCSS('font-size','12px');
          const value=panel.locator('[data-eda-opt-targets] .eda-kpi-value').first();
          await expect(value).toHaveCSS('font-size','24px');
          await expect(value).toHaveCSS('font-weight','700');
        }
        await capture(tab+'-'+locale);
      }
      await native('navigate',{panel:'workbench',tab:'overview'});
      await expect(page.locator('#eda-page-overview .eda-page-head')).not.toContainText(/(?:尝试|Attempt)\s*#/);
      const version=require('../package.json').version;
      await expect(page.locator('.eda-workbench-status .eda-version-number')).toHaveText(`v${version}`);
      const channel=page.locator('.eda-workbench-status .eda-version-channel');
      if(version.includes('-')) await expect(channel).toHaveText(locale==='zh'?'测试版':'Test build');
      else await expect(channel).toHaveCount(0);
      await native('workbench-action',{action:'focus-section',section:'artifacts'});
      const artifactCard=page.locator('[data-eda-workbench-artifacts]');
      await expect(artifactCard.locator('.eda-card-extra')).toHaveCount(0);
      const {rows:artifactRows}=await artifactCard.evaluate(card=>({
        rows:[...card.querySelectorAll('[data-eda-artifact]')].map(row=>row.getBoundingClientRect().toJSON())}));
      expect(artifactRows).toHaveLength(6);
      expect(artifactRows.every((row,index)=>row.left===artifactRows[0].left && (!index || row.top>=artifactRows[index-1].bottom))).toBe(true);
      const pair=page.locator('[data-eda-delivery-pair]');
      const geometry=()=>pair.evaluate(node=>{
        const rect=element=>element.getBoundingClientRect();
        const [layout,artifacts]=[...node.children].map(rect);
        const viewport=rect(node.querySelector('[data-eda-layout-viewport]'));
        const [header]=[...node.querySelectorAll('.eda-layout-header-actions')].map(rect);
        return {alignment:Math.max(Math.abs(layout.top-artifacts.top),Math.abs(layout.bottom-artifacts.bottom)),
          viewportWidth:viewport.width,layoutWidth:layout.width,headerAbove:header.bottom<=viewport.top};
      });
      await expect(pair.locator('.eda-layout-modes button')).toHaveCount(2);
      await expect(pair.locator('[data-eda-layout-expand]')).toBeDisabled();
      const aligned=await geometry();
      expect(aligned.alignment).toBeLessThanOrEqual(1);
      expect(aligned.viewportWidth).toBeGreaterThan(aligned.layoutWidth-48);
      expect(aligned.headerAbove).toBe(true);
      await capture('artifacts-'+locale);
      await native('workbench-action',{action:'detail-open',detail:'artifact-gds'});
      const details=page.getByRole('dialog',{name:'chip.gds',exact:true});
      await expect(details.getByRole('button',{name:locale==='zh'?'定位文件':'Reveal file',exact:true})).toBeEnabled();
      await expect(details.getByRole('button',{name:locale==='zh'?'在关联应用中打开':'Open in associated app',exact:true})).toBeEnabled();
      await native('workbench-action',{action:'detail-close'});
      await native('workbench-action',{action:'focus-section',section:'top'});
      const tabs=page.locator('.eda-workbench-tabs [data-eda-tab]');
      expect(await tabs.evaluateAll(nodes=>nodes.map(node=>node.dataset.edaTab))).toEqual(['overview','spec','flow','issues','ppa','history']);
      await expect(tabs.nth(1)).toHaveAttribute('aria-keyshortcuts','Alt+2');
      for(const width of [1920,1440,1000,840]){
        await native('set-window',{width,height:860,zoomFactor:1});
        await expect(page.locator('.hHd-Xa_fading')).toHaveCount(0);
        await native('dismiss-dialog');
        await capture('overview-'+locale+'-'+width);
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
        expect(overflow).toBe(false);
        const clippedIcons=await page.locator('.pI_x6G_sidebarCol').evaluate(panel=>{
          const r=panel.getBoundingClientRect();
          return [...panel.querySelectorAll('svg')].filter(e=>{
            const b=e.getBoundingClientRect();return b.width>0 && b.height>0 && (b.left<r.left-1 || b.right>r.right+1);
          }).length;
        });
        expect(clippedIcons).toBe(0);
        const footer=page.locator('.eda-workbench-status');
        await expect(footer).toBeInViewport({ratio:1});
        const footerBefore=await footer.boundingBox();
        await native('workbench-action',{action:'focus-section',section:'layout'});
        const footerAfter=await footer.boundingBox();
        expect(footerAfter.y).toBeCloseTo(footerBefore.y,0);
        const chrome=await page.locator('.eda-wb-chrome').evaluate(node=>{
          const root=node.closest('[data-eda-workbench]');
          const header=root.querySelector('.eda-wb-header'),tabs=node.querySelector('.eda-workbench-tabs');
          const sidebar=document.querySelector('.pI_x6G_sidebarCol').getBoundingClientRect();
          const island=root.querySelector('.eda-wb-workspace').getBoundingClientRect();
          const scroller=root.querySelector('[data-eda-workbench-scroll]');
          const footer=root.querySelector('.eda-workbench-status').getBoundingClientRect();
          const h=header.getBoundingClientRect(),t=tabs.getBoundingClientRect();
          const captionBottom=document.getElementById('chipgo-caption')?.getBoundingClientRect().bottom || 0;
          return {scroll:scroller.scrollTop,rootScroll:root.scrollTop,
            gaps:[h.top-captionBottom,innerHeight-sidebar.bottom,h.left-sidebar.right,island.top-h.bottom,innerWidth-h.right,innerHeight-island.bottom],
            railHeight:h.height,aligned:Math.abs(h.top-sidebar.top)<1,
            footerPinned:Math.abs(scroller.getBoundingClientRect().bottom-footer.top)<=1 && Math.abs(island.bottom-footer.bottom)<=1,
            masked:!!document.elementFromPoint(t.left+30,t.top+t.height/2)?.closest('.eda-wb-chrome'),
            radius:getComputedStyle(header).borderRadius};
        });
        expect(chrome.scroll).toBeGreaterThan(0);
        expect(chrome.rootScroll).toBe(0);
        expect(chrome.gaps.every(gap=>Math.abs(gap-10)<=1),JSON.stringify(chrome)).toBe(true);
        expect(chrome.aligned).toBe(true);
        expect(chrome.footerPinned).toBe(true);
        expect(chrome.railHeight).toBeGreaterThanOrEqual(64);
        expect(chrome.masked).toBe(true);
        expect(chrome.radius).toBe('20px');
        await capture('sticky-'+locale+'-'+width);
        await native('workbench-action',{action:'focus-section',section:'top'});
        const overview=page.locator('#eda-page-overview');
        await expect(overview.locator('[data-eda-spec-studio], [data-eda-design-inputs]')).toHaveCount(0);
        if(width===1440 || width===840){
          await native('navigate',{panel:'workbench',tab:'spec'});
          const spec=page.locator('#eda-page-spec');
          await expect(spec.getByRole('heading',{name:locale==='zh'?'设计规格':'Design spec',exact:true})).toBeVisible();
          await expect(spec.getByRole('heading',{name:locale==='zh'?'设计要求':'Design requirements',exact:true})).toHaveCount(0);
          const inputRows=spec.locator('[data-eda-design-inputs] .eda-file-row');
          for(const [file,kind] of [['chip.v','RTL'],['tb_chip.sv','TB'],['pnr.sdc','SDC'],['orfs.json','CFG'],['sources.f','F']]){
            await expect(inputRows.filter({hasText:file}).getByText(kind,{exact:true})).toHaveCount(1);
          }
          await native('workbench-action',{action:'select-option',control:'constraintSource',value:'pnr.sdc'});
          await expect(spec.locator('.eda-sdc-lines')).toContainText('create_clock');
          expect(await spec.locator('[data-eda-spec-field="top"]').evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Cascadia Mono');
          await expect(spec.locator('[data-eda-spec-field="sources"]')).toHaveAccessibleName(locale==='zh'?'源文件':'Source files');
          await expect(spec.locator('[data-eda-spec-action="save-task"]')).toHaveCSS('font-weight','600');
          const field=await spec.locator('.eda-spec-form').evaluate(form=>{
            const labelStyle=node=>{
              const style=getComputedStyle(node);
              return [style.fontFamily,style.fontSize,style.fontWeight,style.color];
            };
            return {
              top:labelStyle(form.querySelector('[data-eda-spec-field="top"]').previousElementSibling),
              sources:labelStyle(form.querySelector('label[for="eda-spec-sources"]')),
              button:form.querySelector('[data-eda-spec-action="choose-sources"]').getBoundingClientRect().right,
              input:form.querySelector('[data-eda-spec-field="sources"]').getBoundingClientRect().right,
            };
          });
          expect(field.sources).toEqual(field.top);
          expect(Math.abs(field.button-field.input)).toBeLessThan(1);
          const layout=await spec.locator('[data-eda-spec-studio]').evaluate(studio=>{
            const form=studio.querySelector('.eda-spec-form').getBoundingClientRect();
            const aside=studio.querySelector('.eda-spec-aside').getBoundingClientRect();
            const inputs=studio.querySelector('.eda-spec-inputs-card').getBoundingClientRect();
            const sdc=studio.querySelector('.eda-constraint-view').getBoundingClientRect();
            return {first:studio.firstElementChild.matches('.eda-spec-form'),
              parallel:Math.abs(form.top-inputs.top)<1 && inputs.left>form.left,
              equalWidths:Math.abs(form.width-aside.width)<1,
              equalCardHeights:Math.abs(inputs.height-sdc.height)<1,
              sameRightEdges:[inputs,sdc].every(card=>Math.abs(card.left-aside.left)<1 && Math.abs(card.right-aside.right)<1),
              rightOrder:inputs.bottom<=sdc.top, rightBottom:Math.abs(aside.bottom-sdc.bottom)<1,
              bottomAligned:Math.abs(form.bottom-sdc.bottom)<1, stacked:form.bottom<=inputs.top};
          });
          expect(layout).toEqual({first:true,equalWidths:true,equalCardHeights:true,sameRightEdges:true,rightOrder:true,rightBottom:true,
            parallel:width===1440,bottomAligned:width===1440,stacked:width===840});
          const scroll=await native('workbench-action',{action:'scroll-section',section:'constraints',top:10000});
          expect(scroll.top).toBeGreaterThan(0);
          await native('workbench-action',{action:'focus-section',section:'top'});
          await capture('spec-inputs-'+locale+'-'+width);
          if(width===1440){
            await native('workbench-action',{action:'scroll-section',section:'design-requirements',top:10000});
            await capture('spec-bottom-'+locale);
          }
          await native('workbench-action',{action:'detail-open',detail:'input:spec:chip.v'});
          await expect(page.locator('[data-eda-input-preview]')).toContainText('module chip');
          await native('dismiss-dialog');
          await native('navigate',{panel:'workbench',tab:'overview'});
        }
        if(width===1440){
          await native('sidebar-toggle');
          await expect(page.locator('.hHd-Xa_fading')).toHaveCount(0);
          const gap=await page.evaluate(()=>document.querySelector('.eda-wb-header').getBoundingClientRect().left-document.querySelector('.pI_x6G_sidebarCol').getBoundingClientRect().right);
          expect(gap).toBeCloseTo(10,0);
          await native('workbench-action',{action:'select-open',control:'run'});
          const menu=await page.locator('.eda-context-select-menu').evaluate(node=>{
            const r=node.getBoundingClientRect(),p=node.closest('[data-eda-workspace-island]').getBoundingClientRect();
            const trigger=node.parentElement.querySelector('.eda-context-select-trigger').getBoundingClientRect();
            return {inside:r.left>=p.left && r.right<=p.right && r.top>=p.top && r.bottom<=p.bottom,
              aligned:Math.abs(r.left-trigger.left)<1 && Math.abs(r.right-trigger.right)<1};
          });
          expect(menu).toEqual({inside:true,aligned:true});
          await native('workbench-action',{action:'select-close'});
          await native('sidebar-toggle');
        }
        if(width===840){
          await native('workbench-action',{action:'focus-section',section:'layout'});
          const stacked=await pair.evaluate(node=>{
            const [layout,artifacts]=[...node.children].map(card=>card.getBoundingClientRect());
            return {stacked:artifacts.top>=layout.bottom,aligned:Math.abs(artifacts.left-layout.left)<=1,viewport:document.documentElement.scrollWidth<=innerWidth};
          });
          expect(stacked).toEqual({stacked:true,aligned:true,viewport:true});
          await capture('layout-narrow-'+locale);
          await native('navigate',{panel:'workbench',tab:'ppa'});
          await native('workbench-action',{action:'focus-section',section:'comparison'});
          const ledger=page.locator('.eda-opt-ledger');
          await expect(ledger.getByRole('columnheader',{name:'WNS (ns)',exact:true})).toBeVisible();
          expect(await ledger.evaluate(table=>document.documentElement.scrollWidth<=innerWidth &&
            getComputedStyle(table.parentElement).overflowX==='auto')).toBe(true);
          await capture('ledger-narrow-'+locale);
          await native('navigate',{panel:'workbench',tab:'overview'});
          await native('settings-open');
          await expect(page.locator('[data-eda-appearance-settings]')).toBeVisible();
          await capture('settings-'+locale+'-840');
          await native('dismiss-dialog');
          await native('dismiss-dialog');
        }
      }
      await native('set-window',{width:1440,height:940,zoomFactor:1});
    }
    // Exercise the changed scroll/entry boundaries without creating real runs.
    for(const locale of ['zh','en']){
      await native('set-locale',{locale});
      for(const state of ['running','failed','empty']){
        const projected={...row,state,live:state==='running',currentStage:'synthesis',verdictPassed:null,lastError:state==='failed'?'SYNTHETIC: synthesis failed; inspect the timing report.':null};
        await app.evaluate(({ipcMain},{root,rows})=>{ipcMain.removeHandler('eda-desktop:read-workbench-summary');ipcMain.handle('eda-desktop:read-workbench-summary',()=>({ok:true,workspace:root,summary:{status:'ok',rows,sessions:[]}}));},{root:path.dirname(desktop),rows:state==='empty'?[]:[projected]});
        await native('workbench-action',{action:'refresh'});
        await native('workbench-action',{action:'focus-section',section:'top'});
        if(state==='running'){
          const overview=page.locator('#eda-page-overview');
          await expect(overview.locator('[data-eda-environment-check]')).toHaveCount(0);
          await native('set-window',{width:locale==='zh'?1440:1000,height:860,zoomFactor:1});
          await native('navigate',{panel:'workbench',tab:'flow'});
          await native('workbench-action',{action:'focus-section',section:'top'});
          const flow=page.locator('#eda-page-flow');
          await expect(flow.locator('[data-eda-flow]')).toHaveAttribute('data-eda-flow-state','running');
          await expect(flow.locator('.eda-status-banner')).toHaveCount(0);
          await expect(flow.locator('[data-eda-flow] > [data-eda-execution-timeline]:first-child')).toBeInViewport();
          await expect(flow.locator('[data-eda-engineering]')).toHaveCount(0);
          await capture('flow-running-top-'+locale);
          const stop=await native('workbench-action',{action:'flow-next'});
          expect(stop).toMatchObject({confirmationRequired:true,submitted:false});
          await expect(flow.locator('[data-eda-flow] > [role=alert]')).toBeInViewport();
          await native('workbench-action',{action:'flow-cancel-stop'});
          await native('workbench-action',{action:'focus-section',section:'engineering'});
          const history=page.locator('#eda-page-history');
          await expect(history.getByRole('heading',{name:locale==='zh'?'配置':'Configuration',level:1})).toBeVisible();
          await expect(history.locator('[data-eda-workbench-runs]')).toHaveCount(0);
          await expect(history.locator('[data-eda-engineering]')).toContainText('SYNTHETIC_YOSYS');
          await expect(history.locator('[data-eda-environment-check]')).toBeVisible();
          const sources=history.locator('[data-eda-run-sources]');
          await expect(sources.locator('.eda-card-head-icon svg')).toBeVisible();
          await expect(sources.getByRole('heading',{name:locale==='zh'?'详细信息':'Details',exact:true})).toBeInViewport();
          await expect(sources).toContainText(row.id);
          await expect(sources.locator('summary')).toHaveCount(0);
          await capture('history-runtime-'+locale);
          await native('workbench-action',{action:'detail-open',detail:'runtime-tools'});
          await expect(page.locator('[data-eda-detail=runtime-tools]')).toBeVisible();
          await native('dismiss-dialog');
          await native('navigate',{panel:'workbench',tab:'overview'});
          await native('set-window',{width:1440,height:940,zoomFactor:1});
        }
        if(state==='failed'){
          const overview=page.locator('#eda-page-overview .eda-status-body');
          await expect(overview).toContainText(locale==='zh'?'需处理 1 个问题分组':'Resolve 1 issue group');
          await expect(overview).not.toContainText(projected.lastError);
          await expect(page.locator('[data-eda-pipeline]')).not.toContainText(projected.lastError);
          const failedStage=page.locator('[data-eda-pipeline] [data-eda-badge-state=fail]');
          await expect(failedStage).toHaveText(locale==='zh'?'未通过':'Fail');
          await expectResultPill(failedStage,2);
          const failedRing=page.locator('.eda-progress-card .eda-heading-progress.is-bad[role=progressbar]');
          await expect(failedRing.locator('circle.eda-stage-progress-track')).toHaveCount(1);
          await expect(failedRing).toHaveAttribute('aria-valuetext',locale==='zh'?/^未通过/:/^Fail/);
          await native('navigate',{panel:'workbench',tab:'issues'});
          await expect(page.locator('#eda-page-issues [data-eda-issue=execution] .eda-issue-detail')).toContainText(projected.lastError);
          await native('navigate',{panel:'workbench',tab:'overview'});
          const failedOverview=page.locator('#eda-page-overview');
          await expect(failedOverview.getByRole('heading',{name:locale==='zh'?'待处理':'Open issues',exact:true})).toHaveCount(0);
          await expect(failedOverview.locator('[data-eda-workbench-evidence]')).toHaveCount(0);
          await native('workbench-action',{action:'focus-section',section:'artifacts'});
          await expect(failedOverview.locator('[data-eda-environment-check]')).toHaveCount(0);
          await capture('overview-bottom-failed-'+locale);
          await native('workbench-action',{action:'focus-section',section:'top'});
        }
        const geometry=await page.evaluate(()=>{
          const cards=[...document.querySelectorAll('.eda-engineering-checks > .eda-card')].map(e=>e.getBoundingClientRect());
          return {overflow:document.documentElement.scrollWidth>innerWidth,aligned:cards.length<2||Math.abs(cards[0].top-cards[1].top)>1||Math.abs(cards[0].bottom-cards[1].bottom)<=1};
        });
        expect(geometry).toEqual({overflow:false,aligned:true});
        await capture('state-'+state+'-'+locale);
      }
    }
    for(const tab of ['flow','history','issues','ppa','spec','overview'])await native('navigate',{panel:'workbench',tab});
    await page.waitForTimeout(200);
    await native('workbench-action',{action:'refresh'});
    expect(await page.locator('#eda-page-overview').evaluate(e=>e.getAnimations().filter(a=>a.playState==='running').length)).toBe(0);
    await page.emulateMedia({reducedMotion:'reduce'});
    await native('navigate',{panel:'workbench',tab:'flow'});
    expect(await page.locator('#eda-page-flow').evaluate(e=>getComputedStyle(e).animationName)).toBe('none');
    await native('workbench-action',{action:'select-open',control:'run'});
    expect(await page.locator('.eda-context-select-menu').evaluate(e=>getComputedStyle(e).animationName)).toBe('none');
    await native('workbench-action',{action:'select-close'});
    await page.emulateMedia({reducedMotion:'no-preference'});
    await native('navigate',{panel:'workbench',tab:'overview'});
    await native('set-appearance',{reduceTransparency:true});
    expect(await page.locator('.pI_x6G_sidebarCol').evaluate(e=>getComputedStyle(e).backdropFilter)).toBe('none');
    expect(await page.locator('.pI_x6G_sidebarCol').evaluate(e=>getComputedStyle(e).backgroundColor)).not.toContain('rgba');
    expect(await page.locator('.eda-wb-workspace').evaluate(e=>getComputedStyle(e,'::before').backdropFilter)).toBe('none');
    await capture('opaque-jade');
    await native('set-appearance',{theme:'glacier',reduceTransparency:false,colorScheme:'light',density:'compact'});
    const preferences=JSON.parse(fs.readFileSync(path.join(data,'settings.json'),'utf8'));
    expect(preferences.appearanceTheme).toBe('glacier');expect(preferences.reduceTransparency).toBe(false);
    // Reload through the application's own Electron reload lifecycle only in this
    // isolated test, to verify durable theme adoption after a renderer restart.
    await native('reload-ui');
    await page.waitForEvent('domcontentloaded');
    await expect(page.locator('body')).toHaveAttribute('data-eda-appearance','glacier',{timeout:45000});
    expect((await native('appearance-state')).theme).toBe('glacier');
    expect((await native('appearance-state')).density).toBe('compact');
    expect((await native('workbench-health')).ok).toBe(true);
    expect(errors).toEqual([]);
    console.log('GLASS_ARTIFACTS='+data);
  } finally {await app.close();}
});
