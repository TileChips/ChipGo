// UI operations use the built-in API. Main-process update fixtures never download
// or launch an installer; real signature verification is covered by release tests.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path');
const os=require('node:os');
const desktop=path.resolve(__dirname,'..');
test('shared update API and UI preserve signed metadata and show install failures in both locales',async()=>{
  test.setTimeout(180000);
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-update-api-'));
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop)};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({...(process.env.EDA_TEST_EXE?{executablePath:process.env.EDA_TEST_EXE,args:[]}:{args:[path.join(desktop,'src/main.cjs')]}),cwd:desktop,env,timeout:120000});
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    const {setupInstallerName,NATIVE_SETUP_SCHEMA}=await import('../../plugins/dsh/shared/setup-release-contract.mjs');
    const platform={darwin:'macos',win32:'windows',linux:'linux'}[process.platform];
    const name=setupInstallerName('99.0.0',platform+'-'+process.arch,'online',NATIVE_SETUP_SCHEMA);
    await app.evaluate(({ipcMain},{name,platform})=>{
      const asset={name,url:'https://github.com/TileChips/ChipGO/releases/download/v99.0.0/'+name,kind:name.split('.').at(-1),platform,arch:process.arch,size:100,sha256:'a'.repeat(64),integrity:{SYNTHETIC_UPDATE_FIXTURE:true}};
      const assets={windows:[],macos:[],linux:[],hasInstallers:true};
      assets[platform].push(asset);
      ipcMain.removeHandler('eda-desktop:check-update');ipcMain.handle('eda-desktop:check-update',()=>({ok:true,release:{tag:'v99.0.0',version:'99.0.0',url:'https://github.com/TileChips/ChipGO/releases/tag/v99.0.0',notes:'SYNTHETIC_UPDATE_FIXTURE',notesZh:'• 更新时可在侧栏查看下载进度。\n• 重启后可查看本次更新的内容。',notesEn:'• Track download progress in the sidebar.\n• Review changes after ChipGO restarts.',assets}}));
      ipcMain.removeHandler('eda-desktop:install-update');ipcMain.handle('eda-desktop:install-update',(event,asset)=>{
        globalThis.__updateFixture=asset;
        return new Promise(resolve=>{
          globalThis.__finishDownload=()=>resolve({ok:false,message:'SYNTHETIC_INSTALL_NOT_EXECUTED'});
          event.sender.send('eda-desktop:update-progress',{phase:'downloading',received:42,total:100,version:asset.version});
        });
      });
    },{name,platform});
    await expect.poll(()=>fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')),{timeout:120000}).toBe(true);
    const {native}=await require('./helpers/native-api.cjs')(data);
    await require('./helpers/surfaces.cjs').home(page);
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    for(const locale of ['zh','en']){
      await native('set-locale',{locale});
      await native('set-window',{width:locale==='zh'?1440:1000,height:960,zoomFactor:locale==='zh'?1:1.25});
      await native('update-action',{action:'show'});
      await expect(page.locator('[data-eda-update-dialog]')).toHaveAttribute('data-eda-update-version','99.0.0');
      expect((await native('update-state')).value.installable).toBe(true);
      await expect(page.locator('[data-eda-update-notes-text]')).toContainText(locale==='zh'?'侧栏':'sidebar');
      const pending=expect(native('update-action',{action:'install'})).rejects.toThrow('SYNTHETIC_INSTALL_NOT_EXECUTED');
      try {
        const progress=page.locator('[data-eda-update-phase="downloading"]');
        await expect(progress).toContainText('42%');
        await expect(progress.locator('progress')).toHaveAttribute('value','42');
        await expect(page.locator('[data-eda-update-install]')).toHaveCount(0);
        await page.locator('.eda-update-modal').screenshot({path:path.join(data,'progress-'+locale+'.png')});
      } finally {
        await app.evaluate(()=>globalThis.__finishDownload?.());
        await pending;
      }
      await expect(page.locator('[data-eda-update-error]')).toHaveText('SYNTHETIC_INSTALL_NOT_EXECUTED');
      const asset=await app.evaluate(()=>globalThis.__updateFixture);
      expect(asset).toMatchObject({name,version:'99.0.0',sha256:'a'.repeat(64),size:100,integrity:{SYNTHETIC_UPDATE_FIXTURE:true}});
      const overflow=await page.locator('[data-eda-update-dialog]').evaluate(node=>{const b=node.closest('[role=dialog]').getBoundingClientRect();return b.left<0 || b.right>innerWidth+1 || b.top<0 || b.bottom>innerHeight+1;});expect(overflow).toBe(false);
      expect(await page.locator('[data-eda-update-dialog]').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      expect(await page.locator('.eda-update-hint').first().evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      const capture=await native('capture');fs.writeFileSync(path.join(data,'update-'+locale+'.png'),Buffer.from(capture.data,'base64'));
      await native('update-action',{action:'dismiss'});await expect(page.locator('[data-eda-update-dialog]')).toHaveCount(0);
      expect((await native('update-state')).value.visible).toBe(false);
    }
    expect(errors).toEqual([]);console.log('Update API/UI evidence:',data);
  }finally{await app.close();}
});


test('the next public version exposes signed updates for all three platforms through the native check', async () => {
  test.setTimeout(180000);
  const {createServer}=require('node:http');
  const {once}=require('node:events');
  const {generateKeyPairSync,sign}=require('node:crypto');
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-setup-update-api-'));
  const prefix='https://github.com/TileChips/ChipGO/releases';
  const baseVersion=require('../package.json').version;
  const [major,minor,patch]=baseVersion.split('.').map(Number);
  const version=[major,minor,patch+1].join('.');
  const assets=['windows-x64-online.exe','linux-x64-online.deb','macOS-arm64.dmg'].map(suffix=>{
    const name='ChipGO-'+version+'-'+suffix;
    return {name,size:200*1024*1024,digest:'sha256:'+'a'.repeat(64),browser_download_url:prefix+'/download/v'+version+'/'+name};
  });
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const payload={schemaVersion:3,channel:"public",version,targets:['windows-x64','macos-arm64','linux-x64'],modes:['online'],assets:assets.map(({name,size,digest})=>({name,size,sha256:digest.slice(7)}))};
  const manifest={...payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString('base64')};
  let releaseSignature=manifest.signature;
  let notes=[
    '## English','- **Updates** now show download progress in the sidebar.',
    '- After restarting, review changes even when offline.',
    '## 中文','- **自动更新** 支持在侧栏查看下载进度。','- 重启后即使离线也能查看更新内容。',
  ].join('\n');
  const key=path.join(data,'setup-release-public-key.pem');
  fs.writeFileSync(key,publicKey.export({type:'spki',format:'pem'}));
  const mirror=createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    if (req.url==='/signed-manifest') return res.end(JSON.stringify({...manifest,signature:releaseSignature}));
    res.end(JSON.stringify({tag_name:'v'+version,html_url:prefix+'/tag/v'+version,
      body:`${notes}\n<!-- chipgo-release-schema:3 -->`,assets:[...assets,{name:'setup-release-integrity.json',browser_download_url:`http://127.0.0.1:${mirror.address().port}/signed-manifest`}]}));
  });
  mirror.listen(0,'127.0.0.1');
  await once(mirror,'listening');
  const env={...process.env,EDA_RELEASE_API:'http://127.0.0.1:'+mirror.address().port+'/latest',
    EDA_TEST_SETUP_RELEASE_KEY:key,EDA_STUDIO_TEST_DATA:data,EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  let app,api;
  try {
    app=await electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
    const page=await app.firstWindow();
    await expect.poll(()=>fs.existsSync(path.join(data,'dsh-home/eda-agent-api/connection.json')),{timeout:120000}).toBe(true);
    api=await require('./helpers/native-api.cjs')(data);
    const {native,request}=api;
    await require('./helpers/surfaces.cjs').home(page);
    expect((await request('/v1/health')).hostPid).toBeGreaterThan(0);
    const current=(await native('bootstrap')).version;
    const update=await native('check-update');
    expect(update).toMatchObject({ok:true,currentVersion:current,newer:true,release:{version}});
    expect(update.integrityError).toBeNull();
    expect(current).toBe(baseVersion);
    expect(update.release.assets.linux[0]).toMatchObject({kind:'deb',url:assets[1].browser_download_url});
    expect(update.release.assets.macos[0]).toMatchObject({kind:'dmg',url:assets[2].browser_download_url});
    await native('model-setup',{action:'dismiss'});
    await expect(page.locator('[data-eda-update-dialog]')).toBeVisible({timeout:15000});
    await native('update-action',{action:'dismiss'});
    await native('navigate',{panel:'workbench'});
    for(const [locale,width,label] of [['zh',1440,'Ubuntu 安装包'],['en',840,'Ubuntu installer']]){
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await native('set-window',{width,height:920,zoomFactor:locale==='zh'?1:1.25});
      // ResizeObserver switches to a drawer on the next frame. A closing drawer
      // can still be visible during its transition, so only toggle an open one.
      const drawer=page.locator('[role=dialog][data-shortcut-modal=sidebar]');
      if(locale==='en' && !await page.locator('html[data-windows-titlebar]').count()){
        await expect(drawer).toHaveCount(1);
        if(await drawer.getAttribute('aria-modal')==='true')await native('sidebar-toggle');
      }
      await expect(drawer).toBeHidden();
      await native('update-action',{action:'show'});
      const dialog=page.locator('[data-eda-update-dialog]');
      await expect(dialog).toHaveAttribute('data-eda-update-version',version);
      await expect(dialog.locator('[data-eda-update-notes-text]')).toContainText(locale==='zh'?'自动更新':'Updates');
      await expect(dialog.locator('[data-eda-update-notes-text]')).not.toContainText(locale==='zh'?'Updates':'自动更新');
      const sectionTitle=dialog.locator('.eda-update-section-title').first();
      await expect(sectionTitle).toHaveCSS('font-size','13px');
      await expect(sectionTitle).toHaveCSS('text-transform','none');
      await expect(dialog.locator('.eda-update-version-latest')).toHaveCSS('font-family',/^system-ui/);
      await expect(dialog.locator('.eda-update-version-latest')).toHaveCSS('font-variant-numeric','tabular-nums');
      await expect(page.locator('[data-eda-update-download="windows"]')).toHaveAttribute('href',assets[0].browser_download_url);
      const ubuntu=page.locator('[data-eda-update-download="linux"]');
      await expect(ubuntu).toContainText(label);
      await expect(ubuntu).toHaveAttribute('href',assets[1].browser_download_url);
      const installable = process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'arm64') ||
        (process.platform === 'linux' && fs.existsSync('/usr/bin/pkexec'));
      expect((await native('update-state')).value.installable).toBe(installable);
      await expect(page.locator('[data-eda-update-install]')).toHaveCount(installable ? 1 : 0);
      expect(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
      await expect(page.getByRole('dialog')).toHaveCount(1);
      const shell=page.getByRole('dialog');
      await expect(shell).toHaveClass(/eda-update-modal/);
      await expect(shell.getByRole('heading',{level:2})).toBeInViewport();
      await expect(shell.locator('[data-eda-update-notes]')).toBeInViewport();
      // Assert the resting style even when resizing put a download link under the pointer.
      await page.mouse.move(1, 1);
      const bodySurfaces=[dialog,dialog.locator('.eda-update-versions'),dialog.locator('[data-eda-update-notes-text]'),ubuntu];
      for (const surface of bodySurfaces) {
        await expect(surface).toHaveCSS('box-shadow','none');
        await expect(surface).toHaveCSS('background-image','none');
        await expect(surface).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      }
      const capture=await native('capture');
      fs.writeFileSync(path.join(data,'update-'+locale+'.png'),Buffer.from(capture.data,'base64'));
      await native('update-action',{action:'dismiss'});
      await expect(dialog).toHaveCount(0);
      if(locale==='en')await native('set-window',{width:1440,height:920,zoomFactor:1.25});
      const versionLabel=page.locator('[data-eda-sidebar-version]');
      const footer=page.locator('.eda-workbench-status');
      await expect(footer.locator('.eda-brand-name')).toHaveAttribute('alt','ChipGO');
      await expect(page.locator('.pI_x6G_sidebarCol .eda-brand-name')).toBeVisible();
      await expect(versionLabel).toContainText(`v${current}`);
      await expect.poll(() => versionLabel.locator('.eda-version-number').evaluate(node =>
        node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1),
      `${locale} sidebar version fits after resizing`).toBe(true);
      await expect(footer.locator('.eda-version-label')).toHaveText(await versionLabel.textContent());
      if (current.includes('-')) {
        await expect(versionLabel).toContainText(locale==='zh'?'测试版':'Test build');
      } else {
        await expect(versionLabel).toHaveText(`v${current}`);
      }
      const differences=await footer.evaluate(node=>{
        const style=(target,properties)=>properties.map(property=>getComputedStyle(target)[property]);
        const comparisons=[
          ['.eda-brand-name', '.pI_x6G_sidebarCol .eda-brand-name', ['content','aspectRatio']],
          ['.eda-version-number', '[data-eda-sidebar-version] .eda-version-number', ['color','fontSize','fontWeight']],
          ['.eda-version-channel', '[data-eda-sidebar-version] .eda-version-channel', ['color','backgroundColor','borderRadius','fontSize','fontWeight']],
        ];
        return comparisons.flatMap(([local,sidebar,properties])=>{
          const element=node.querySelector(local);
          const reference=document.querySelector(sidebar);
          const footerStyle=element ? style(element,properties) : null;
          const sidebarStyle=reference ? style(reference,properties) : null;
          return JSON.stringify(footerStyle)===JSON.stringify(sidebarStyle) ? [] : [{local,footerStyle,sidebarStyle}];
        });
      });
      expect(differences).toEqual([]);
      await expect(footer).toHaveCSS('opacity','1');
      await native('model-setup',{action:'dismiss'});
      await native('dismiss-dialog');
      await expect(page.locator('[role=dialog]')).toHaveCount(0);
      const brandCapture=await native('capture');
      fs.writeFileSync(path.join(data,'footer-brand-'+locale+'.png'),Buffer.from(brandCapture.data,'base64'));
      if (locale==='zh') {
        await expect(versionLabel).toBeVisible();
        const left=page.locator('[data-eda-update-version].eda-update-action');
        expect(await left.evaluate((node,selector)=>{
          const version=document.querySelector(selector);
          return node.getBoundingClientRect().right<=version.getBoundingClientRect().left+1 &&
            version.scrollWidth<=version.clientWidth+1;
        },'[data-eda-sidebar-version]')).toBe(true);
      } else {
        await native('set-window',{width:1000,height:920,zoomFactor:1.25});
        // Some displays cap the native window below 920px. Verify the compact
        // layout, then restore the intended 800 × 736 CSS viewport at lower zoom.
        if (await page.evaluate(() => matchMedia('(max-height: 680px)').matches)) {
          await expect(footer).toBeHidden();
          await native('set-window',{width:840,height:773,zoomFactor:1.05});
        }
        await expect(footer).toBeInViewport({ratio:1});
        await expect(footer.locator('.eda-version-label')).toBeVisible();
      }
    }
    notes=Array.from({length:22},(_,index)=>`Update item ${index+1} with a longer release note.`).join('\n');
    await native('set-window',{width:840,height:680,zoomFactor:1.25});
    await native('update-action',{action:'check'});
    await native('update-action',{action:'show'});
    const longDialog=page.getByRole('dialog');
    await expect(longDialog.locator('[data-eda-update-notes-text]')).toContainText('Update item 22');
    await expect.poll(()=>longDialog.locator('.eda-update-modal-content > :is([class$="_body"], [class*="_body "])').evaluate(node=>
      node.scrollHeight>node.clientHeight && node.scrollWidth<=node.clientWidth+1)).toBe(true);
    await expect(longDialog.getByRole('heading',{level:2})).toBeInViewport({ratio:1});
    await expect(longDialog.locator('[data-eda-update-notes]')).toBeInViewport({ratio:1});
    await native('update-action',{action:'dismiss'});
    releaseSignature='invalid';
    const refused=await native('check-update');
    expect(refused).toMatchObject({integrityError:'Setup release signature verification failed',release:{assets:{hasInstallers:false}}});
    console.log('Setup update API/UI evidence:',data);
  } finally {
    api?.close();
    try { if(app) await app.close(); }
    finally { await new Promise(resolve=>mirror.close(resolve)); }
  }
});


test('a confirmed upgrade shows localized notes once without internet access', async () => {
  test.setTimeout(180000);
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'chipgo-update-receipt-ui-'));
  const {updateReceiptStore}=require('../src/update-receipt.cjs');
  const {publicRelease}=require('../harness/repositories.json');
  const version=require('../package.json').version;
  const store=updateReceiptStore(data,publicRelease,()=>version);
  updateReceiptStore(data,publicRelease,()=>'0.0.0').save(version,{
    version,notesZh:'• 更新后可以直接查看本次版本说明。',notesEn:'• Review release notes after restarting.',
  });
  const env={...process.env,EDA_STUDIO_TEST_DATA:data,EDA_RELEASE_API:'http://127.0.0.1:1/offline',EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[path.join(desktop,'src/main.cjs')],cwd:desktop,env});
  let api;
  try {
    const page=await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    api=await require('./helpers/native-api.cjs')(data);
    const {native}=api;
    await native('model-setup',{action:'dismiss'});
    const dialog=page.locator('[data-eda-update-complete]');
    await expect(dialog).toBeVisible({timeout:15000});
    expect(store.current()?.version).toBe(version);
    await expect(page.locator('[data-eda-update-install], [data-eda-update-download]')).toHaveCount(0);
    for(const locale of ['zh','en']) {
      await native('set-locale',{locale});
      await native('set-appearance',{theme:'glacier',colorScheme:locale==='zh'?'light':'dark'});
      await expect(dialog.locator('[data-eda-update-notes-text]')).toContainText(locale==='zh'?'版本说明':'release notes');
      await page.locator('.eda-update-modal').screenshot({path:path.join(data,'receipt-'+locale+'.png')});
    }
    await native('update-action',{action:'dismiss'});
    await expect(dialog).toHaveCount(0);
    expect(store.current()).toBeNull();
    await page.reload();
    await require('./helpers/surfaces.cjs').home(page);
    expect((await native('update-state')).value.completed).toBe(false);
    await expect(dialog).toHaveCount(0);
    console.log('Offline post-update evidence:',data);
  } finally {
    api?.close();
    await app.close();
  }
});
