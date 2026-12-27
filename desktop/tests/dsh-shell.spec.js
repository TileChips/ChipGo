// DSH-mode shell regression: official web UI boots inside our Electron shell,
// the EDA workspace is registered, and both EDA plugin halves activate.
// No model request is made by this spec.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs'),path=require('node:path');
const connect=require('./helpers/native-api.cjs');
const desktop=path.resolve(__dirname,'..'),root=path.resolve(desktop,'..');

test('DSH shell boots the official UI with the EDA workspace and plugins',async({}, testInfo)=>{
  test.setTimeout(240000);
  const data=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'chipgo-shell-ui-'));
  const env={...process.env,EDA_WORKSPACE:root,EDA_STUDIO_TEST_DATA:data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[desktop],env,cwd:desktop,timeout:180000});
  let api;
  try{
    const page=await app.firstWindow({timeout:180000});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const {home,expectProductTitle}=require('./helpers/surfaces.cjs');
    await home(page);
    api=await connect(data);
    await api.native('set-locale',{locale:'zh'});
    await expectProductTitle(page,'zh');
    // Official UI shell is present and fully activated (no stuck plugin graph).
    await expect(page.locator('[aria-label="发送消息"]')).toBeVisible({timeout:60000});
    await expect(page.locator('.eda-brand-wordmark').first()).toHaveAttribute('aria-label','ChipGO');
    await expect(page.locator('.eda-brand-name').first()).toHaveAttribute('alt','ChipGO',{timeout:60000});
    const state=await page.evaluate(()=>({client:globalThis.__EDA_DSH_CLIENT__||null,desktop:!!globalThis.__EDA_DESKTOP__,body:document.body.innerText.slice(0,800),title:document.title}));
    expect(state.desktop).toBe(true);
    expect(state.client).toMatchObject({active:true});
    expect(state.body).not.toContain('Loading plugins');
    // Query the Host started for this test profile and verify the live plugin.
    const bootstrap=await api.native('bootstrap');
    expect(bootstrap).toMatchObject({mode:'dsh',workspace:root});
    expect(bootstrap).not.toHaveProperty('classicAvailable');
    const {desktop:contract}=await api.request('/v1/ui/capabilities');
    expect(contract.methods).not.toContain('open-classic');
    const {tools}=await api.request('/v1/tools');
    expect(tools.map(tool=>tool.name)).toContain('eda_host');
    await page.screenshot({path:testInfo.outputPath('source-home.png')});
    expect(errors).toEqual([]);
  }finally{api?.close();await app.close();}
});
