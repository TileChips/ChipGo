// Product actions use the built-in HTTP API. Playwright also exercises pointer hit testing.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path');
const desktop=path.resolve(__dirname,'..');
const {stages}=require('../../plugins/dsh/shared/startup-stages.cjs');

async function checkBootWafer(page, locale) {
  const overlay=page.locator('#eda-boot-overlay');
  const wafer=overlay.locator(':scope > canvas.eda-boot-wafer');
  await expect(wafer).toBeVisible();
  await expect(wafer).toHaveAttribute('data-renderer',/^(webgl|canvas)$/);
  await expect(wafer).toHaveCSS('pointer-events','none');
  await expect(wafer).toHaveCSS('mask-image',/radial-gradient/);
  await expect(overlay.getByRole('status')).toHaveText(locale==='zh'?stages.images.zh:stages.images.text);
  await expect(overlay.getByRole('progressbar')).toHaveAttribute('aria-valuenow',String(stages.images.percent));
  await expect(overlay.locator('#eda-boot-progress-label')).toHaveText(stages.images.percent+'%');
  const bounds=await wafer.boundingBox();
  expect(await overlay.boundingBox()).toEqual(bounds);
  expect(await overlay.evaluate(root=>['wordmark','progress','stage','progress-label'].every(id=>{
    const node=root.querySelector('#eda-boot-'+id);
    const rect=node.getBoundingClientRect();
    return rect.left>=0 && rect.right<=innerWidth && rect.top>=0 && rect.bottom<=innerHeight &&
      node.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
  }))).toBe(true);
  const waves=async()=>Number(await wafer.getAttribute('data-waves')??0);
  const x=bounds.x+bounds.width/2, y=bounds.y+bounds.height/2;
  // Cross the visible wafer beside the title once its renderer is ready.
  await expect.poll(async()=>{
    await page.mouse.move(x-120,y);
    await page.mouse.move(x+120,y);
    return waves();
  }).toBeGreaterThan(0);
  if(locale==='zh'){
    await page.emulateMedia({reducedMotion:'reduce'});
    await expect(wafer).toHaveAttribute('data-waves','0');
    await page.mouse.move(x-120,y);
    await expect(wafer).toBeVisible();
    expect(await waves()).toBe(0);
    await page.emulateMedia({reducedMotion:'no-preference'});
  }
}

test('blank conversation stays centered inside the main pane',async()=>{
  test.setTimeout(240000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-conversation-layout-'));
  const project=path.join(data,'TestDesign');fs.mkdirSync(project);
  const env={...process.env,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_TEST_DATA:data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({...(process.env.EDA_TEST_EXE?{executablePath:process.env.EDA_TEST_EXE,args:[]}:{args:[path.join(desktop,'src/main.cjs')]}),cwd:desktop,env});
  try{
    const page=await app.firstWindow(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await expect.poll(()=>fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')),{timeout:120000}).toBe(true);
    const api=await require('./helpers/native-api.cjs')(data);
    await require('./helpers/surfaces.cjs').home(page);
    await api.native('dismiss-dialog');
    const rpc=async(endpoint,args)=>{const r=await api.request('/v1/ui/call',{endpoint,args});expect(r.ok,JSON.stringify(r.error)).toBe(true);return r.value;};
    const {workspace}=await rpc('workspace/create',{request:{path:project}});
    const session=await rpc('session/create',{request:{workspaceId:workspace.workspaceId}});
    await api.native('navigate', {panel:'workbench', sessionId:session.sessionId, tab:'history'});
    await api.native('set-window', {width:1440, height:960, zoomFactor:0.8});
    await expect(page.locator('#eda-boot-wordmark')).toBeHidden();
    await api.native('dismiss-dialog');
    const footer = page.locator('.eda-workbench-status-version');
    for (const [locale, colorScheme] of [['zh', 'light'], ['en', 'dark']]) {
      await api.native('set-locale', {locale});
      await api.native('set-appearance', {theme: 'glacier', colorScheme});
      const wordmark = footer.getByRole('img', {name: 'ChipGO'});
      await expect(wordmark).toBeVisible();
      await expect(wordmark).toBeInViewport();
      await expect(footer.locator('.eda-brand-name')).toHaveCount(1);
      await expect(footer).toContainText(require('../package.json').version);
      await expect.poll(() => wordmark.evaluate(node =>
        getComputedStyle(node).content.startsWith('url('))).toBe(colorScheme === 'dark');
      const shot = await api.native('capture');
      fs.writeFileSync(path.join(data, `workbench-brand-${locale}-${colorScheme}.png`), Buffer.from(shot.data, 'base64'));
    }
    await api.native('navigate',{panel:'chat',sessionId:session.sessionId});
    await expect(page.locator('.eda-hero-brand')).toBeVisible();
    await api.native('navigate',{panel:'chat'});
    await expect(page.locator('.eda-hero-brand')).toBeVisible();
    await expect(page.locator('.eda-surface-tabs:visible')).toHaveCount(0);
    await expect.poll(()=>page.locator('.wSkVaW_root .wSkVaW_body').evaluate(node=>{
      const css=getComputedStyle(node);
      return {border:css.borderTopWidth,radius:css.borderTopLeftRadius,shadow:css.boxShadow};
    })).toEqual({border:'0px',radius:'0px',shadow:'none'});
    await api.native('navigate',{panel:'chat',sessionId:session.sessionId});
    await page.emulateMedia({reducedMotion:'no-preference'});
    const matrix=[];
    for(const locale of ['zh','en']){
      await api.native('set-locale',{locale});
      await api.native('set-window',{width:1440,height:960,zoomFactor:1});
      for (const [theme,colorScheme] of [['glacier','light'],['glacier','dark'],['classic','dark']]){
        await api.native('set-appearance',{theme,colorScheme});
        const checkInk=()=>page.locator('.eda-brand-wordmark:visible').evaluateAll(async (nodes,dark)=>Promise.all(nodes.map(async node=>{
          const badge=node.querySelector('.eda-brand-name');
          const replacement=getComputedStyle(badge).content.match(/^url\((".+")\)$/)?.[1];
          if (Boolean(replacement)!==dark) return false;
          const painted=replacement ? JSON.parse(replacement) : badge.src;
          const svg=new DOMParser().parseFromString(await (await fetch(painted)).text(),'image/svg+xml');
          const ink=svg.querySelector('g[fill]').getAttribute('fill').toLowerCase();
          const brand=node.closest('.eda-hero-brand, .hHd-Xa_brandIdentity');
          if (!node.isConnected || !brand) return false;
          const bounds=badge.getBoundingClientRect();
          const logo=brand.querySelector('.eda-product-mark').getBoundingClientRect();
          return badge.alt==='ChipGO' && badge.naturalWidth>0 && logo.width>0 &&
            logo.right < bounds.left && bounds.right <= brand.getBoundingClientRect().right+1 &&
            ink===(dark?'#ffffff':'#101624') && svg.querySelectorAll('linearGradient stop').length===3;
        })),colorScheme==='dark');
        await expect.poll(checkInk).toEqual([true,true]);
        await api.native('dismiss-dialog');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        const shot=await api.native('capture');
        fs.writeFileSync(path.join(data,`brand-${locale}-${theme}-${colorScheme}.png`),Buffer.from(shot.data,'base64'));
        if (theme==='glacier') {
          await api.native('loading-preview',{visible:true,stage:'images'});
          const loading=page.locator('#eda-boot-wordmark');
          await expect(loading).toBeVisible();
          const name=loading.getByRole('img', {name:'ChipGO'});
          await expect(name).toBeVisible();
          await expect(loading.locator('img')).toHaveCount(1);
          await expect.poll(()=>name.evaluate(image=>image.naturalWidth)).toBe(519);
          await checkBootWafer(page,locale);
          const loadingShot=await api.native('capture');
          fs.writeFileSync(path.join(data,`startup-brand-${locale}-${colorScheme}.png`),Buffer.from(loadingShot.data,'base64'));
          await api.native('loading-preview',{visible:false});
          await expect(page.locator('#eda-boot-overlay, canvas.eda-boot-wafer')).toHaveCount(0);
          await expect(page.locator('html')).not.toHaveAttribute('data-eda-boot');
        }
      }
      await api.native('set-appearance',{theme:'glacier',colorScheme:'light'});
      for(const [width,height,zoomFactor] of [[1920,1000,1],[1440,960,1],[1000,860,1.25],[840,760,1]]){
        await api.native('set-window',{width,height,zoomFactor});
        await page.waitForTimeout(250);
        const facts=await page.locator('.eda-hero-brand').evaluate(brand=>{
          const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
          const editor=document.querySelector('[contenteditable="true"][role="textbox"]');
          const card=editor.closest('[class*="_card"]');
          const add=card.querySelector('button[aria-haspopup="listbox"]');
          const editorStyle=getComputedStyle(editor);
          const inputStart=editor.getBoundingClientRect().left+parseFloat(editorStyle.borderLeftWidth)+parseFloat(editorStyle.paddingLeft);
          const placeholder=card.querySelector('[class*="_placeholder"]');
          const pane=brand.closest('[data-conversation-scroll]');
          const ancestors=[];
          for(let node=brand;node&&ancestors.length<9;node=node.parentElement){const css=getComputedStyle(node);ancestors.push({tag:node.tagName,className:node.className,phase:node.getAttribute('data-phase'),...rect(node),display:css.display,maxWidth:css.maxWidth,marginInline:css.marginInline});}
          const logo=rect(brand.querySelector('.eda-product-mark'));
          const wordmark=rect(brand.querySelector('.eda-brand-name'));
          return {brand:rect(brand),logo,wordmark,card:rect(card),editor:rect(editor),add:rect(add),inputStart,placeholder:rect(placeholder),pane:pane?{...rect(pane),width:pane.clientWidth}:null,ancestors,viewport:{width:innerWidth,height:innerHeight},overflow:document.documentElement.scrollWidth>innerWidth};
        });
        matrix.push({locale,width,height,zoomFactor,...facts});
        fs.writeFileSync(path.join(data,'geometry.json'),JSON.stringify(matrix,null,2));
        const shot=await api.native('capture');
        fs.writeFileSync(path.join(data,`${locale}-${width}-${zoomFactor}.png`),Buffer.from(shot.data,'base64'));
        expect(facts.pane).not.toBeNull();
        expect(facts.logo.height,'logo/ChipGO wordmark height').toBeCloseTo(facts.wordmark.height,1);
        expect(facts.logo.height,'square logo aspect ratio').toBeCloseTo(facts.logo.width,1);
        expect(facts.brand.bottom,'brand above composer').toBeLessThan(facts.card.y);
        const center=r=>r.x+r.width/2;
        expect(Math.abs(center(facts.brand)-center(facts.pane)),'brand/main pane center').toBeLessThan(2);
        expect(Math.abs(center(facts.card)-center(facts.pane)),'composer/main pane center').toBeLessThan(2);
        expect(Math.abs(center(facts.card)-center(facts.brand)),'brand/composer alignment').toBeLessThan(1);
        await require('./helpers/conversation-styles.cjs')(page);
        expect(Math.abs(facts.placeholder.x-facts.inputStart),'placeholder/typing start').toBeLessThan(1);
        expect(facts.add.x).toBeGreaterThanOrEqual(facts.card.x);
        expect(facts.add.right).toBeLessThanOrEqual(facts.card.right);
        expect(facts.editor.x).toBeGreaterThanOrEqual(facts.pane.x);
        expect(facts.editor.right).toBeLessThanOrEqual(facts.pane.right+1);
        expect(facts.overflow).toBe(false);
      }
    }
    expect(errors).toEqual([]);
    expect((await api.native('bootstrap')).version).toBe(JSON.parse(fs.readFileSync(path.join(desktop,'package.json'))).version);
    console.log('Conversation layout evidence: '+data);
  }finally{await app.close();}
});
