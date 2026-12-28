// All product interactions and captures use the application's native API.
// Playwright reads geometry/performance only; main-process image work is analysis.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path');
const desktop=path.resolve(__dirname,'..');
test('Liquid Glass bends background edges while preserving content and frame geometry',async()=>{
  test.setTimeout(240000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-liquid-glass-'));
  // The Host protects the source tree. Keep design inputs in a user workspace.
  const project=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-optics-'));
  fs.writeFileSync(path.join(project,'counter.v'),'module counter(input clk, output reg q); always @(posedge clk) q <= ~q; endmodule\n');
  fs.writeFileSync(path.join(desktop,'.runtime/liquid-glass-profile.txt'),data);
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop)};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env,timeout:120000});let api;
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',async e=>{errors.push(e.stack||e.message);console.log('PAGE_ERROR_RESOURCES',await page.evaluate(()=>performance.getEntriesByType('resource').map(e=>e.name).filter(name=>{try{new URL(name);return false;}catch{return true;}})).catch(()=>[]));});
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    api=await require('./helpers/native-api.cjs')(data);
    const native=async(m,a={})=>{const r=await api.native(m,a);return r.value??r;};
    await native('dismiss-dialog');await native('set-appearance',{theme:'glacier',colorScheme:'light'});
    await native('set-window',{width:1440,height:900,zoomFactor:1,focus:true});
    await expect.poll(async()=> (await native('appearance-state')).material?.backend).toBe('svg-refraction');
    const snap=async name=>{await page.waitForTimeout(250);const c=await api.native('capture');fs.writeFileSync(path.join(data,name+'.png'),Buffer.from(c.data,'base64'));return c.data;};
    const islandEdge=selector=>page.locator(selector).evaluate(node=>{
      const edge=getComputedStyle(node,'::after'),frame=getComputedStyle(node);
      return {mask:edge.maskImage,composite:edge.maskComposite,radius:edge.borderRadius,shape:edge.cornerShape,
        shadow:frame.boxShadow};
    });
    await native('material-preview',{surface:'calibration',refraction:false});await page.waitForTimeout(250);
    await expect.poll(async()=> (await native('appearance-state')).material.pendingMaps).toBe(0);
    const before=await snap('lens-off');
    const optical=await native('material-preview',{surface:'calibration',refraction:true});await page.waitForTimeout(250);
    const after=await snap('lens-on');
    const text=await page.locator('.cm-calibration-lens strong').evaluate(e=>{const b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height};});
    const viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
    const difference=await app.evaluate(({nativeImage},{before,after,bounds,text,viewport})=>{
      const a=nativeImage.createFromBuffer(Buffer.from(before,'base64')),b=nativeImage.createFromBuffer(Buffer.from(after,'base64'));
      const aa=a.toBitmap(),bb=b.toBitmap(),{width,height}=a.getSize();
      const sx=width/viewport.width,sy=height/viewport.height;
      const region=r=>{let changed=0,count=0,max=0;for(let y=Math.ceil(r.y*sy);y<Math.floor((r.y+r.height)*sy);y++)for(let x=Math.ceil(r.x*sx);x<Math.floor((r.x+r.width)*sx);x++){
        const i=(y*width+x)*4,d=Math.max(Math.abs(aa[i]-bb[i]),Math.abs(aa[i+1]-bb[i+1]),Math.abs(aa[i+2]-bb[i+2]));count++;if(d>12)changed++;max=Math.max(max,d);
      }return {ratio:changed/count,max};};
      return {edge:region({x:bounds.x+1,y:bounds.y+35,width:12,height:bounds.height-70}),center:region({x:bounds.x+35,y:bounds.y+20,width:bounds.width-70,height:bounds.height-40}),text:region(text)};
    },{before,after,bounds:optical.bounds,text,viewport});
    fs.writeFileSync(path.join(data,'optical-proof.json'),JSON.stringify(difference,null,2));
    expect(difference.edge.ratio,'actual edge refraction must change the stripe pixels').toBeGreaterThan(.1);
    expect(difference.center.ratio,'central content must not be distorted').toBeLessThan(.025);
    expect(difference.text.ratio,'foreground text must stay pixel-stable').toBeLessThan(.005);
    await native('material-preview',{surface:'calibration',state:'dismiss'});
    await native('dismiss-dialog');
    const workspaceEdge=await islandEdge('.eda-wb-workspace');
    expect(workspaceEdge.mask).toContain('linear-gradient');
    expect(workspaceEdge.composite).toContain('exclude');
    expect(workspaceEdge).toEqual(await islandEdge('.eda-wb-header'));
    expect(workspaceEdge).toEqual(await islandEdge('.pI_x6G_sidebarCol'));
    // Reading surfaces keep the tinted rim without a full-viewport filter.
    // Navigation still refracts its backdrop.
    const backdrop=selector=>page.locator(selector).evaluate(node=>getComputedStyle(node,'::before').backdropFilter);
    expect(await backdrop('.eda-wb-workspace')).toBe('none');
    for(const selector of ['.eda-wb-header','.pI_x6G_sidebarCol'])await expect.poll(()=>backdrop(selector)).toContain('#cm-lens-');
    await snap('workbench-first');
    for(const surface of ['header','sidebar','tabs']){
      await native('material-preview',{surface,state:'hover',x:.85,y:.3});await page.waitForTimeout(180);await snap(surface+'-hover');
    }
    const metrics=[];
    for(const locale of ['zh','en'])for(const colorScheme of ['light','dark'])for(const width of [1920,1440,1000,840]){
      await native('set-locale',{locale});await native('set-appearance',{colorScheme});await native('set-window',{width,height:860,zoomFactor:1,focus:true});
      await native('dismiss-dialog');
      await expect(page.locator('.pI_x6G_frame[data-eda-frame-resizing],.hHd-Xa_fading')).toHaveCount(0);
      await expect(page.locator('.eda-workbench-tabs .cm-selection-lens')).toBeVisible();
      const geometry=await page.evaluate(()=>{
        const s=document.querySelector('.pI_x6G_sidebarCol').getBoundingClientRect(),h=document.querySelector('.eda-wb-header').getBoundingClientRect(),w=document.querySelector('.eda-wb-workspace').getBoundingClientRect();
        const selected=document.querySelector('.eda-wb-tab[aria-selected=true]').getBoundingClientRect(),lens=document.querySelector('.eda-workbench-tabs .cm-selection-lens').getBoundingClientRect();
        const captionBottom=document.getElementById('chipgo-caption')?.getBoundingClientRect().bottom ?? 0;
        return {gaps:[s.top-captionBottom,innerHeight-s.bottom,h.left-s.right,h.top-captionBottom,w.top-h.bottom,innerWidth-w.right,innerHeight-w.bottom],lensError:Math.max(...['x','y','width','height'].map(key=>Math.abs(selected[key]-lens[key]))),overflow:document.documentElement.scrollWidth>innerWidth};
      });
      const context=JSON.stringify({locale,colorScheme,width,...geometry});
      expect(geometry.gaps.every(n=>Math.abs(n-10)<=1),context).toBe(true);
      expect(geometry.lensError,context).toBeLessThanOrEqual(1);
      expect(geometry.overflow,context).toBe(false);
      await snap(`${locale}-${colorScheme}-${width}`);
    }
    await native('set-window',{width:1440,height:900,zoomFactor:1,focus:true});await native('set-appearance',{colorScheme:'light'});
    await expect.poll(()=>page.evaluate(()=>innerWidth)).toBe(1440);
    await page.locator('.pI_x6G_frame').evaluate(frame=>Promise.allSettled(frame.getAnimations()
      .filter(animation=>animation.transitionProperty==='grid-template-columns').map(animation=>animation.finished)));
    const button=page.locator('[data-cm-liquid=primary]').first();
    const rect=()=>button.evaluate(e=>{const b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height};});
    const idle=await rect();await native('material-preview',{surface:'primary',state:'pressed'});expect(await rect()).toEqual(idle);await snap('primary-pressed');
    await native('workbench-action',{action:'select-open',control:'run'});await expect(page.locator('[data-cm-liquid=menu]')).toBeVisible();await snap('menu');await native('workbench-action',{action:'select-close'});
    await native('workbench-action',{action:'task-open',mode:'spec'});await expect(page.locator('[data-cm-liquid=dialog]')).toBeVisible();await snap('dialog');await native('workbench-action',{action:'task-close'});
    await native('settings-open');await expect(page.locator('[data-cm-liquid=dialog]')).toBeVisible();await snap('settings');await native('dismiss-dialog');
    const workspace=await api.request('/v1/ui/call',{endpoint:'workspace/create',args:{request:{path:project}}});
    expect(workspace.ok).toBe(true);
    const session=await api.request('/v1/ui/call',{endpoint:'session/create',args:{request:{workspaceId:workspace.value.workspace.workspaceId}}});
    expect(session.ok).toBe(true);
    await native('navigate',{panel:'workbench',sessionId:session.value.sessionId,tab:'spec'});
    await expect(page.locator('[data-eda-design-inputs] .eda-file-list')).toBeVisible();
    for(const phase of ['baseline','idle']){
      await native('material-preview',{surface:'all',state:phase});await page.waitForTimeout(350);
      await expect.poll(async()=> (await native('appearance-state')).material.pendingMaps).toBe(0);
      // Start on a painted frame. Include every navigation, even when the
      // software compositor needs longer than 150 frames for the exercise.
      const sampling=await page.evaluateHandle(()=>new Promise(ready=>requestAnimationFrame(first=>{
        const frames=[],longTasks=[];
        const observer=new PerformanceObserver(list=>longTasks.push(...list.getEntries().map(e=>e.duration)));
        observer.observe({type:'longtask'});
        let last=first,finished=false;
        const result=new Promise(resolve=>{
          const sample=now=>{
            frames.push(now-last);last=now;
            if(!finished||frames.length<150){requestAnimationFrame(sample);return;}
            observer.disconnect();
            frames.sort((a,b)=>a-b);
            resolve({count:frames.length,p95:frames[Math.floor(frames.length*.95)],longTasks});
          };
          requestAnimationFrame(sample);
        });
        ready(()=>{finished=true;return result;});
      })));
      try{
        for(const tab of ['issues','flow','ppa','spec','history','overview','flow','spec'])await native('navigate',{panel:'workbench',tab});
        for(const section of ['design-inputs','top','design-inputs','top'])await native('workbench-action',{action:'focus-section',section});
        const frames=await sampling.evaluate(finish=>finish());
        const material=(await native('appearance-state')).material;
        expect(material.backend).toBe(phase==='baseline'?'baseline':'svg-refraction');
        metrics.push({phase,...frames});
      }finally{await sampling.dispose();}
    }
    fs.writeFileSync(path.join(data,'performance.json'),JSON.stringify({frames:metrics,material:(await native('appearance-state')).material},null,2));
    expect(metrics[1].p95,JSON.stringify(metrics)).toBeLessThanOrEqual(metrics[0].p95*1.1);
    const material=(await native('appearance-state')).material;
    expect(material.maxWorkMs,JSON.stringify({material,frames:metrics})).toBeLessThan(50);
    await native('navigate',{panel:'chat',sessionId:session.value.sessionId});await expect(page.locator('[data-cm-liquid=composer]')).toBeVisible();await snap('composer');
    await native('set-appearance',{reduceTransparency:true});expect((await native('appearance-state')).material.backend).toBe('opaque-or-classic');await expect(page.locator('[data-cm-liquid]')).toHaveCount(0);
    await native('set-appearance',{reduceTransparency:false});await page.emulateMedia({reducedMotion:'reduce'});await native('material-preview',{surface:'composer',state:'pressed'});
    expect(await page.locator('[data-cm-liquid=composer]').evaluate(e=>getComputedStyle(e,'::before').transform)).toBe('none');
    await page.emulateMedia({reducedMotion:'no-preference'});await native('set-appearance',{theme:'classic'});await expect(page.locator('[data-cm-liquid]')).toHaveCount(0);
    console.log('LIQUID_GLASS_ARTIFACTS='+data+' '+JSON.stringify(difference));
    expect(errors).toEqual([]);
    expect(await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>!e.name).length),'no empty SVG resource URLs').toBe(0);
  }finally{api?.close();await app.close();}
});
