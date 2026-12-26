// App operations use the built-in API. Playwright only reads layout geometry.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path');
const desktop=path.resolve(__dirname,'..');

async function observeSidebarTransition(page, toggle, side) {
  await page.evaluate(track => {
    const frame = document.querySelector('.pI_x6G_frame');
    const column = frame.querySelector(track === 'left' ? '.pI_x6G_sidebarCol' : '[data-rightbar-col]');
    const lens = frame.querySelector('.pI_x6G_sidebarCol[data-cm-liquid]');
    window.sidebarTransition = new Promise(resolve => {
      const controller = new AbortController();
      const options = {signal:controller.signal};
      const isGrid = event => event.target === frame && event.propertyName === 'grid-template-columns';
      const frames = [];
      let raf;
      const finish = () => {
        clearTimeout(timeout);
        cancelAnimationFrame(raf);
        controller.abort();
        resolve(frames);
      };
      const timeout = setTimeout(finish, 1500);
      const sample = () => {
        frames.push({width:column.getBoundingClientRect().width, filter:getComputedStyle(lens, '::before').backdropFilter,
          moving:frame.hasAttribute('data-eda-frame-resizing')});
      };
      frame.addEventListener('transitionrun', event => {
        if (!isGrid(event)) return;
        const read = () => {
          sample();
          raf = requestAnimationFrame(read);
        };
        read();
      }, options);
      frame.addEventListener('transitionend', event => {
        if (!isGrid(event)) return;
        sample();
        finish();
      }, options);
    });
  }, side);
  await toggle();
  const frames = await page.evaluate(() => window.sidebarTransition);
  expect(frames.length).toBeGreaterThan(2);
  expect(new Set(frames.map(frame => frame.width)).size).toBeGreaterThan(2);
  expect(frames.every(frame => frame.moving && frame.filter === 'none')).toBe(true);
  await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing]')).toHaveCount(0);
  await expect.poll(() => page.locator('.pI_x6G_sidebarCol[data-cm-liquid]').evaluate(
    element => getComputedStyle(element,'::before').backdropFilter)).not.toBe('none');
}

test('collapsed sidebar centers its icons without clipping and hides the version',async()=>{
  test.setTimeout(180000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sidebar-collapse-'));
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop),EDA_STUDIO_AUTO_LANDING:'1'};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
  let api;
  try{
    const page=await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:120000});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:15000});
    api=await require('./helpers/native-api.cjs')(data);
    const native=async(m,a={})=>{const r=await api.native(m,a);return r.value??r;};
    await native('dismiss-dialog');
    const results=[];
    const settleRail=()=>page.locator('.pI_x6G_frame').evaluate(async frame=>{
      const animations=frame.getAnimations({subtree:true}).filter(animation=>
        (animation.effect?.target===frame || animation.effect?.target?.closest('.pI_x6G_sidebarCol')) &&
        Number.isFinite(animation.effect?.getTiming().iterations));
      await Promise.allSettled(animations.map(animation=>animation.finished));
    });
    for(const locale of ['zh','en'])for(const colorScheme of ['light','dark'])for(const [width,zoomFactor] of [[1440,1],[840,1],[1000,1.25]]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('set-window',{width,height:860,zoomFactor,focus:true});
      await settleRail();
      // Narrow windows may already have collapsed the rail responsively.
      if(!await page.locator('.hHd-Xa_root').evaluate(e=>e.classList.contains('hHd-Xa_collapsed')))await native('sidebar-toggle');
      await expect(page.locator('.hHd-Xa_root')).toHaveClass(/hHd-Xa_collapsed/);
      await native('dismiss-dialog');
      await expect(page.locator('[role="dialog"]')).toHaveCount(0);
      await settleRail();
      const facts=await page.locator('.pI_x6G_sidebarCol').evaluate(panel=>{
        const p=panel.getBoundingClientRect();
        const icons=[...panel.querySelectorAll('svg,img')].map(e=>({node:e,r:e.getBoundingClientRect()})).filter(({r})=>r.width>0&&r.height>0).map(({node,r})=>({tag:node.tagName,owner:node.closest('button')?.getAttribute('aria-label'),left:r.left,right:r.right,top:r.top,bottom:r.bottom,offset:r.left+r.width/2-(p.left+p.width/2),hit:panel.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}));
        return {left:p.left,right:p.right,top:p.top,bottom:p.bottom,icons,gap:document.querySelector('.eda-wb-header').getBoundingClientRect().left-p.right,overflow:document.documentElement.scrollWidth>innerWidth};
      });
      results.push({locale,colorScheme,width,zoomFactor,...facts});
      fs.writeFileSync(path.join(data,'geometry.json'),JSON.stringify(results,null,2));
      const shot=await api.native('capture');fs.writeFileSync(path.join(data,`${locale}-${colorScheme}-${width}-collapsed.png`),Buffer.from(shot.data,'base64'));
      expect(facts.icons.length).toBeGreaterThan(3);
      for(const icon of facts.icons){
        expect(Math.abs(icon.offset),JSON.stringify(icon)).toBeLessThanOrEqual(1);
        expect(icon.left).toBeGreaterThanOrEqual(facts.left);
        expect(icon.right).toBeLessThanOrEqual(facts.right);
        expect(icon.top).toBeGreaterThanOrEqual(facts.top);
        expect(icon.bottom).toBeLessThanOrEqual(facts.bottom);
        expect(icon.hit,JSON.stringify(icon)).toBe(true);
      }
      expect(facts.gap).toBeCloseTo(10,0);expect(facts.overflow).toBe(false);
      await expect(page.locator('.eda-sidebar-version')).not.toBeVisible();
      await native('sidebar-toggle');
      await expect(page.locator('.hHd-Xa_root')).not.toHaveClass(/hHd-Xa_collapsed/);
      await settleRail();
      if(width===1440)await expect(page.locator('.eda-sidebar-version')).toBeVisible();
    }
    await native('set-window',{width:1440,height:900,zoomFactor:1,focus:true});
    await native('set-appearance',{theme:'glacier',colorScheme:'light'});
    const workspace = await api.request('/v1/ui/call',{endpoint:'workspace/create',args:{request:{path:data}}});
    const session = await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId:workspace.value.workspace.workspaceId}}});
    await native('navigate',{panel:'chat',sessionId:session.value.sessionId});
    const rail = page.locator('.hHd-Xa_root');
    if (!await rail.evaluate(element => element.classList.contains('hHd-Xa_collapsed'))) await native('sidebar-toggle');
    await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing]')).toHaveCount(0);
    await observeSidebarTransition(page, () => native('sidebar-toggle'), 'left');
    await observeSidebarTransition(page, () => native('right-sidebar',{action:'open'}), 'right');
    await expect(page.locator('.pI_x6G_frame')).toHaveAttribute('data-eda-rightbar-mode','push');
    await observeSidebarTransition(page, () => native('right-sidebar',{action:'close'}), 'right');
    await page.emulateMedia({reducedMotion:'reduce'});
    await native('sidebar-toggle');
    await expect(rail).toHaveClass(/hHd-Xa_collapsed/);
    await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing]')).toHaveCount(0);
    expect((await native('workbench-health')).ok).toBe(true);
    console.log('Sidebar collapse evidence: '+data);
  }finally{api?.close();await app.close();}
});
