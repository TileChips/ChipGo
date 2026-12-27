// Real official DSH host + client, isolated profile, no model requests or EDA jobs.
const {test,expect,_electron:electron}=require('@playwright/test');
const fs=require('node:fs');
const path=require('node:path');
const desktop=path.resolve(__dirname,'..'),root=path.resolve(desktop,'..');
test('design workbench tabs, native project selection and official draft handoff',async()=>{
  test.setTimeout(240000);
  const data=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'workbench-ui-')));
  const project=path.join(data,'chip-design');fs.mkdirSync(project);
  const rtl=path.join(project,'chip.v');fs.writeFileSync(rtl,'module chip(input a,output b); assign b=a; endmodule\n');
  const env={...process.env,EDA_WORKSPACE:root,EDA_STUDIO_TEST_DATA:data};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({...(process.env.EDA_TEST_EXE?{executablePath:process.env.EDA_TEST_EXE,args:[]}:{args:[path.join(desktop,'dsh-shell/main.cjs')]}),env,cwd:desktop,timeout:180000});
  try{
    const page=await app.firstWindow({timeout:180000}),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const workbench=page.locator('[data-eda-workbench]');
    await expect(workbench).toHaveAttribute('data-eda-workbench-status','ready',{timeout:120000});
    await require('./helpers/dismiss-onboarding.cjs')(page, data, {locale:'zh'});
    await expect(page.locator('[data-eda-mode-card]')).toHaveCount(0);
    await page.screenshot({path:path.join(data,'overview.png')});
    await page.locator('[data-eda-tab=overview]').focus();await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-eda-tab=spec]')).toHaveAttribute('aria-selected','true');
    await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-eda-tab=issues]')).toHaveAttribute('aria-selected','true');
    await expect(page.locator('[data-eda-issues]')).toBeVisible();
    await expect(page.locator('[data-eda-tab=settings]')).toHaveCount(0);
    for(const tab of ['overview','history']){
      await page.locator(`[data-eda-tab=${tab}]`).click();
      await expect(page.locator(`#eda-page-${tab}`)).toBeVisible();
    }
    await app.evaluate(({ipcMain},p)=>{
      ipcMain.removeHandler('eda-desktop:pick-directory');ipcMain.handle('eda-desktop:pick-directory',()=>({paths:[p.project],cancelled:false}));
      ipcMain.removeHandler('eda-desktop:pick-files');ipcMain.handle('eda-desktop:pick-files',()=>({paths:[p.rtl],cancelled:false}));
    },{project,rtl});
    await page.locator('[data-eda-tab=overview]').click();
    await page.locator('[data-eda-workbench-action=new-task]').click();
    await page.locator('.eda-launch-modes button').filter({hasText:'RTL'}).click();
    const dialog=page.locator('dialog.eda-task-dialog');await expect(dialog).toBeVisible();
    await dialog.getByRole('button',{name:'浏览文件夹'}).click();
    await expect(dialog.locator('.eda-directory-choice')).toContainText(project);
    await dialog.getByRole('button',{name:'选择输入文件'}).click();
    await expect(dialog.locator('.eda-input-files')).toContainText('chip.v');
    await dialog.locator('textarea').fill('保持接口，先检查验证条件。此草稿禁止自动发送。');
    await page.screenshot({path:path.join(data,'task-dialog.png')});
    await dialog.getByRole('button',{name:'准备并进入对话'}).click();
    await expect(dialog).toHaveCount(0,{timeout:45000});
    const composer=page.locator('[contenteditable=true][role=textbox]').first();
    await expect(composer).toContainText('此草稿禁止自动发送',{timeout:30000});
    await expect(composer).toContainText(JSON.stringify(rtl));
    await page.keyboard.press('ControlOrMeta+Shift+Digit3');
    await expect(workbench).toBeVisible();
    await expect(workbench).toHaveAttribute('data-eda-session-cwd',project,{timeout:30000});
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1000,780));
    await page.screenshot({path:path.join(data,'compact.png')});
    expect(await workbench.evaluate(e=>e.scrollWidth<=e.clientWidth+2)).toBe(true);
    expect(errors).toEqual([]);
    console.log('Workbench screenshots:',data);
  }finally{await app.close();}
});
