// App actions and screenshots use the built-in API. Playwright only observes.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');

test('launch keeps progress and unboxed brand geometry across the splash/Host handoff', async () => {
  test.setTimeout(180000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-startup-continuity-'));
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data, EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args:[path.join(desktop,'src/main.cjs')], cwd:desktop, env});
  const samples = [];
  let observing = true;
  let observer;
  try {
    const page = await app.firstWindow();
    // Observe progress in the renderer. A busy host can miss the entire
    // final fade between two Playwright round trips.
    const drain = () => page.evaluate(() => {
      if (!window.__bootSamples) {
        const pending = [];
        window.__bootSamples = pending;
        const snapshot = () => {
          const card = document.getElementById('eda-boot-card');
          const meter = document.getElementById('eda-boot-progress');
          if (!card || !meter) return;
          const rect = card.getBoundingClientRect();
          pending.push({url:location.protocol, progress:Number(meter.getAttribute('aria-valuenow')),
            language:document.documentElement.lang, stage:document.getElementById('eda-boot-stage')?.textContent,
            fill:getComputedStyle(document.getElementById('eda-progress-bar') || document.getElementById('eda-boot-progress-bar')).backgroundImage,
            breathing:getComputedStyle(meter, '::before').animationName,
            reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches,
            width:rect.width, height:rect.height, x:rect.x, y:rect.y,
            centerOffset:Math.abs(rect.y + rect.height / 2 - innerHeight / 2),
            wafer:document.querySelector('#eda-boot-overlay > canvas.eda-boot-wafer')?.dataset.renderer,
            hasHint:!!document.getElementById('eda-boot-hint'),
            background:getComputedStyle(card).backgroundColor,
            border:getComputedStyle(card).borderTopWidth,
            shadow:getComputedStyle(card).boxShadow,
            ready:!!document.querySelector('[data-phase=hero] [contenteditable=true]')});
        };
        const overlay = document.getElementById('eda-boot-overlay');
        if (!overlay) {
          delete window.__bootSamples;
          return [];
        }
        const observer = new MutationObserver(snapshot);
        observer.observe(overlay,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-valuenow','data-renderer']});
        snapshot();
      }
      return window.__bootSamples.splice(0);
    });
    observer = (async () => {
      while (observing) {
        try {
          samples.push(...await drain());
        } catch { /* The document can change while observing. */ }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })();
    await require('./helpers/surfaces.cjs').home(page);
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:10000});
    observing = false;
    await observer;
    samples.push(...await drain());
    fs.writeFileSync(path.join(data,'launch.json'),JSON.stringify(samples,null,2));
    const splash = samples.filter(s=>s.url==='file:');
    const host = samples.filter(s=>s.url==='http:');
    expect(splash.length).toBeGreaterThan(0);
    expect(host.length).toBeGreaterThan(0);
    for (const stage of [splash, host]) {
      expect(stage.some(sample => ['webgl', 'canvas'].includes(sample.wafer))).toBe(true);
    }
    expect(samples.at(-1).progress).toBe(100);
    const localized = (sample, zh, en) => sample.language.startsWith('en') ? en : zh;
    expect(samples.at(-1).stage).toBe(localized(samples.at(-1),'已就绪','Ready'));
    expect(splash.some(sample=>sample.stage===localized(sample,'正在启动 ChipGO 工作区','Starting the ChipGO workspace'))).toBe(true);
    expect(host.some(sample=>sample.stage===localized(sample,'正在加载 ChipGO 界面','Loading the ChipGO interface'))).toBe(true);
    expect(samples.some(sample=>sample.hasHint)).toBe(false);
    for (const item of samples) {
      expect(item.centerOffset).toBeLessThanOrEqual(1);
      expect(item.fill).toMatch(/^linear-gradient\(90deg,/);
      expect(item.breathing).toBe(item.reducedMotion || item.progress === 100 ? 'none' : 'eda-startup-breathe');
    }
    for(let i=1;i<samples.length;i++) expect(samples[i].progress,'progress must not rewind').toBeGreaterThanOrEqual(samples[i-1].progress);
    for(const item of host){
      expect(item.background).toBe('rgba(0, 0, 0, 0)');
      expect(item.border).toBe('0px');
      expect(item.shadow).toBe('none');
      expect(item.width,'stable card width').toBeCloseTo(splash.at(-1).width,0);
      expect(item.height,'stable card height').toBeCloseTo(splash.at(-1).height,0);
      if(item.progress===100) expect(item.ready).toBe(true);
    }
    await expect.poll(() => fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')),
      {timeout:30000}).toBe(true);
    const api = await connect(data);
    expect((await api.native('workbench-health')).ok).toBe(true);
    await api.native('dismiss-dialog');
    await page.emulateMedia({reducedMotion:'no-preference'});
    for(const [locale,theme,colorScheme,width] of [['zh','glacier','light',1440],['en','glacier','light',840],['zh','jade','light',1000],['en','amber','light',1440],['zh','iris','light',1920],['en','glacier','dark',1440],['zh','jade','dark',1000],['en','amber','dark',1440],['en','iris','dark',840]]){
      await api.native('set-locale',{locale});
      await api.native('set-appearance',{theme,colorScheme});
      await api.native('set-window',{width,height:860,zoomFactor:1});
      const [stage, message, percent] = {
        glacier: locale==='zh' ? ['online-files','正在下载并校验工具链文件','31%']
          : ['docker-install','Installing Docker Desktop','27%'],
        jade: colorScheme==='dark' ? ['image-pull','正在准备 EDA 镜像','61%'] : ['images','正在检查 Python 和本地 EDA 镜像','52%'],
        amber: colorScheme==='light' ? ['image-pull','Preparing the EDA image','61%'] : ['verify','Checking the installed EDA tools','72%'],
        iris: ['interface',locale==='zh'?'正在加载 ChipGO 界面':'Loading the ChipGO interface','86%'],
      }[theme];
      await expect(page.locator('html')).toHaveAttribute('lang',locale==='zh'?'zh-CN':'en');
      await api.native('loading-preview',{visible:true,stage});
      await expect(page.locator('#eda-boot-hint')).toHaveCount(0);
      await expect(page.locator('#eda-boot-progress')).toHaveAccessibleName(locale==='zh'?'启动进度':'Startup progress');
      await expect(page.locator('#eda-boot-stage')).toHaveText(message);
      await expect(page.locator('#eda-boot-progress')).toHaveAttribute('aria-valuetext',message+', '+percent);
      await expect(page.locator('#eda-boot-progress-label')).toHaveText(percent);
      const download = page.locator('#eda-boot-download');
      if (stage==='image-pull') {
        await expect(download).toBeVisible();
        await expect(download).toHaveAccessibleName(locale==='zh'?'正在下载镜像分层':'Downloading image layers');
        await expect(download).not.toHaveAttribute('aria-valuenow',/.+/);
        expect(await download.evaluate(e=>getComputedStyle(e,'::before').animationName)).toBe('eda-download-spin');
        const text = await page.locator('#eda-boot-stage').boundingBox();
        expect((await download.boundingBox()).y).toBeGreaterThan(text.y+text.height);
      } else await expect(download).toBeHidden();
      const caption = await page.locator('#eda-boot-stage').evaluate(stage => {
        const text = stage.getBoundingClientRect();
        const percent = stage.nextElementSibling.getBoundingClientRect();
        const rail = document.getElementById('eda-boot-progress').getBoundingClientRect();
        return {gap:percent.left-text.right, centerOffset:Math.abs((text.left+percent.right-rail.left-rail.right)/2)};
      });
      expect(caption.gap).toBeCloseTo(8, 0);
      expect(caption.centerOffset).toBeLessThanOrEqual(1);
      if ((theme==='jade' && colorScheme==='light') || (theme==='iris' && colorScheme==='dark')) {
        const meter = page.locator('#eda-boot-progress');
        const pulse = () => meter.evaluate(element => ({
          opacity:Number(getComputedStyle(element, '::before').opacity),
          fillWidth:element.firstElementChild.getBoundingClientRect().width,
          fillOpacity:getComputedStyle(element.firstElementChild).opacity,
        }));
        await expect.poll(async () => (await pulse()).opacity, {intervals:[40,80]}).toBeLessThan(.12);
        const quiet = await pulse();
        const quietShot = await api.native('capture');
        fs.writeFileSync(path.join(data,`breathing-${colorScheme}-quiet.png`), Buffer.from(quietShot.data,'base64'));
        await expect.poll(async () => (await pulse()).opacity, {intervals:[40,80]}).toBeGreaterThan(.28);
        const bright = await pulse();
        expect(bright.fillWidth).toBeCloseTo(quiet.fillWidth, 1);
        expect(bright.fillOpacity).toBe('1');
        await expect(meter).toHaveAttribute('aria-valuenow', percent.slice(0,-1));
        const brightShot = await api.native('capture');
        fs.writeFileSync(path.join(data,`breathing-${colorScheme}-bright.png`), Buffer.from(brightShot.data,'base64'));
      }
      const shot = await api.native('capture');
      fs.writeFileSync(path.join(data,`loading-${theme}-${colorScheme}-${locale}-${width}.png`),Buffer.from(shot.data,'base64'));
      const composition=await page.locator('#eda-boot-card').evaluate(e=>{
        const card=e.getBoundingClientRect(), canvas=e.parentElement.getBoundingClientRect();
        const style=getComputedStyle(e);
        return {centered:Math.abs(card.left+card.width/2-canvas.left-canvas.width/2)<=1&&
          Math.abs(card.top+card.height/2-canvas.top-canvas.height/2)<=1,
          background:style.backgroundColor,shadow:style.boxShadow,canvas:getComputedStyle(e.parentElement).backgroundColor};
      });
      expect(composition).toMatchObject({centered:true,background:'rgba(0, 0, 0, 0)',shadow:'none'});
      expect(composition.canvas).not.toContain('rgba');
      expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
      await api.native('loading-preview',{visible:false});
      await expect(page.locator('#eda-boot-overlay')).toHaveCount(0);
    }
    await api.native('set-appearance',{reduceTransparency:true});
    await page.emulateMedia({reducedMotion:'reduce'});
    await api.native('loading-preview',{visible:true,stage:'image-pull'});
    expect(await page.locator('#eda-boot-download').evaluate(e=>getComputedStyle(e,'::before').animationName)).toBe('none');
    expect(await page.locator('#eda-boot-download').evaluate(e=>getComputedStyle(e).backdropFilter)).toBe('none');
    expect(await page.locator('#eda-boot-progress').evaluate(e=>getComputedStyle(e).backdropFilter)).toBe('none');
    expect(await page.locator('#eda-boot-progress').evaluate(e=>getComputedStyle(e, '::before').animationName)).toBe('none');
    expect(await page.locator('#eda-boot-progress-bar').evaluate(e=>getComputedStyle(e).transitionDuration)).toBe('0s');
    await api.native('loading-preview',{visible:false});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await api.native('reload-ui');
    await expect(page.locator('#eda-boot-overlay')).toBeVisible({timeout:10000});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:90000});
    await require('./helpers/surfaces.cjs').home(page);
    expect((await api.native('workbench-health')).ok).toBe(true);
    console.log('Startup continuity evidence: '+data);
  } finally {
    observing=false;
    if(observer) await observer;
    await app.close();
  }
});
