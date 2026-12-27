// All application actions go through the operator API. DOM reads measure the result.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const connect=require('./helpers/native-api.cjs');
const desktop=path.resolve(__dirname,'..');

function luminance(rgb){
  return rgb.slice(0,3).reduce((sum,value,i)=>{
    const c=value/255;
    return sum+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
  },.05);
}

function contrast(fg,bg){
  const ratio=luminance(fg)/luminance(bg);
  return Math.max(ratio,1/ratio);
}

// The median interior pixel includes composited overlays but excludes the
// rim, and is insensitive to white glyphs and antialiasing.
async function interiorColor(app,data,rect){
  return app.evaluate(({nativeImage},{data,rect})=>{
    const image=nativeImage.createFromBuffer(Buffer.from(data,'base64'));
    const {width,height}=image.getSize();
    const scale=width/rect.viewportWidth;
    const crop=image.crop({
      x:Math.round((rect.x+.1*rect.width)*scale),
      y:Math.round(height-(rect.viewportHeight-rect.y-.2*rect.height)*scale),
      width:Math.round(rect.width*.8*scale),height:Math.round(rect.height*.6*scale),
    }).toBitmap();
    const pixels=[];
    for(let i=0;i<crop.length;i+=4)pixels.push([crop[i+2],crop[i+1],crop[i]]);
    pixels.sort((a,b)=>a[1]-b[1]);
    return pixels[Math.floor(pixels.length/2)];
  },{data,rect});
}

test('task actions remain readable and compact navigation keeps the work area usable',async({},testInfo)=>{
  test.setTimeout(180000);
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-ui-'));
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'dsh-shell/main.cjs')],cwd:desktop,env});
  let api;
  try{
    const page=await app.firstWindow();
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    api=await connect(data);
    const native=async(method,args)=>{const res=await api.native(method,args);return res.value??res;};
    const action=(action,options)=>native('workbench-action',{action,...options});
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    await native('navigate',{panel:'workbench',tab:'overview'});
    const observations=[];
    for(const [locale,colorScheme] of [['zh','light'],['en','dark']]){
      await native('set-locale',{locale});
      await native('set-window',{width:840,height:640,zoomFactor:1.25});
      await expect(page.locator('[data-eda-select=page]')).toBeVisible();
      const compact=page.locator('[data-sidebar-drawer] [data-eda-workbench]');
      if(await compact.count()){
        // The drawer slides in. Measure after its translate transition finishes.
        const insets=()=>compact.evaluate(el=>[...el.querySelectorAll('.eda-wb-header, .eda-wb-workspace')].map(node=>{
          const rect=node.getBoundingClientRect();
          return [rect.left,innerWidth-rect.right];
        }));
        await expect.poll(async()=>Math.max(...(await insets()).map(([left,right])=>Math.abs(left-right)))).toBeLessThan(1);
        const settled=await insets();
        expect(settled).toHaveLength(2);
        for(const [left,right] of settled){
          expect(left).toBeGreaterThan(0);
          expect(Math.abs(left-right)).toBeLessThan(1);
        }
      }
      await expect(page.locator('[data-eda-mode-card]')).toHaveCount(0);
      const area=page.locator('[data-eda-workbench-scroll]');
      await expect.poll(()=>area.evaluate(el=>el.clientHeight)).toBeGreaterThan(220);
      await action('select-open',{control:'page'});
      await expect(page.locator('[data-eda-select=page] [role=option]')).toHaveCount(6);
      await action('select-option',{control:'page',value:'history'});
      await expect(page.locator('#eda-page-history')).toBeVisible();
      await native('navigate',{panel:'workbench',tab:'overview'});
      await action('task-open',{mode:'spec'});
      const dialog=page.locator('.eda-task-dialog');
      const button=dialog.locator('button[type=submit]');
      await expect(button).toBeEnabled();
      for(const theme of ['glacier','jade','amber','iris','classic','reduced']){
        await native('set-appearance',{theme:theme==='reduced'?'glacier':theme,colorScheme,reduceTransparency:theme==='reduced'});
        const readStyle=()=>button.evaluate(el=>{
          const style=getComputedStyle(el);
          const parse=color=>color.match(/[\d.]+/g).map(Number);
          return {foreground:parse(style.color),background:parse(style.backgroundColor),opacity:style.opacity,
            rect:{...el.getBoundingClientRect().toJSON(),viewportWidth:innerWidth,viewportHeight:innerHeight}};
        });
        // The dialog fades in separately from the button's theme transition.
        // Sample the composited frame once both are fully opaque.
        await button.evaluate(async el=>{
          const dialog=el.closest('dialog');
          await Promise.all([...dialog.getAnimations(),...el.getAnimations()].map(animation=>animation.finished.catch(()=>{})));
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        });
        await expect(dialog).toHaveCSS('opacity','1');
        const {foreground,background,opacity,rect}=await readStyle();
        expect(opacity).toBe('1');
        expect(background[3]??1).toBe(1);
        expect(contrast(foreground,background)).toBeGreaterThanOrEqual(4.5);
        const {data}=await native('capture');
        fs.writeFileSync(testInfo.outputPath(locale+'-'+theme+'.png'),Buffer.from(data,'base64'));
        const pixel=await interiorColor(app,data,rect);
        const ratio=contrast(foreground,pixel);
        observations.push({locale,theme,foreground,background,pixel,ratio});
        expect(ratio,locale+' '+theme+' composited primary action').toBeGreaterThanOrEqual(4.5);
      }
      await native('set-appearance',{theme:'glacier',reduceTransparency:false});
      for(const group of ['targets','budget']){
        await action('task-section',{group,expanded:true});
        await expect(button).toBeInViewport({ratio:1});
        await expect(dialog.locator('details[open]').last()).toBeVisible();
      }
      await expect(dialog.locator('details[open]')).toHaveCount(2);
      expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      await action('task-close');
      await native('settings-open',{section:'general'});
      const navigation=page.locator('[data-shortcut-modal="settings"] nav');
      await expect(navigation.getByRole('button')).toHaveCount((await native('settings-state')).sections.length);
      for(const zoomFactor of [2,1.25]){
        await native('set-window',{zoomFactor});
        // The responsive settings shell can switch between a side rail and a
        // horizontal row. Every entry must fit and accept a click in either layout.
        await expect.poll(()=>navigation.evaluate(nav=>{
          const bounds=nav.getBoundingClientRect();
          return [...nav.querySelectorAll('button')].filter(button=>{
            const r=button.getBoundingClientRect();
            const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            return !button.contains(hit) || r.left<bounds.left-1 || r.right>bounds.right+1
              || r.top<bounds.top-1 || r.bottom>bounds.bottom+1 || button.scrollWidth>button.clientWidth+1;
          }).map(button=>button.textContent);
        })).toEqual([]);
      }
      await native('settings-open',{section:'general',editor:'runtime'});
      await expect(page.locator('[data-eda-settings-editor=runtime]')).toBeVisible();
      await expect(page.locator('[data-eda-settings-action=save]')).toBeInViewport({ratio:1});
      await native('dismiss-dialog');
      await native('dismiss-dialog');
    }
    fs.writeFileSync(testInfo.outputPath('action-colors.json'),JSON.stringify(observations));
    expect(errors).toEqual([]);
  } finally {api?.close();await app.close();}
});
