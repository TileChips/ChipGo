// Real Host and native settings: compact rows, secondary dialogs, scoped saves.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');

test('general settings share native control styling and open separate configuration dialogs', async () => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-settings-'));
  const conversationDir = path.join(data, 'conversation-files');
  fs.mkdirSync(conversationDir);
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'src/main.cjs')], env, cwd: desktop, timeout: 180000});
  const screenshot = async name => {
    const png = await app.evaluate(async ({BrowserWindow}) => {
      await new Promise(resolve => setTimeout(resolve, 150));
      return (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64');
    });
    fs.writeFileSync(path.join(data, name), Buffer.from(png, 'base64'));
  };
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await require('./helpers/surfaces.cjs').home(page);
    await require('./helpers/dismiss-onboarding.cjs')(page, data, {locale:'zh'});
    // Exercise the renderer's staged storage workflow without relocating the live
    // test Host. The migration itself is covered by data-dir.test.js.
    const storageTarget = path.join(data, 'relocated-data');
    await app.evaluate(({ipcMain}, {data, storageTarget}) => {
      globalThis.storageSaveCalls = [];
      globalThis.rejectStorageSave = false;
      ipcMain.removeHandler('eda-desktop:storage-info');
      ipcMain.handle('eda-desktop:storage-info', () => ({ok: true, dataDir: data, canRelocate: true}));
      ipcMain.removeHandler('eda-desktop:storage-choose');
      ipcMain.handle('eda-desktop:storage-choose', () => ({paths: [storageTarget]}));
      ipcMain.removeHandler('eda-desktop:storage-set');
      ipcMain.handle('eda-desktop:storage-set', (_event, {dir}) => {
        globalThis.storageSaveCalls.push(dir);
        return globalThis.rejectStorageSave ? {ok: false, message: 'Storage unavailable'} : {ok: true, dir, restartRequired: true};
      });
    }, {data, storageTarget});
    await expect(page.locator('[data-eda-tab=settings]')).toHaveCount(0);
    await require('./helpers/surfaces.cjs').openWorkbench(page, data);
    await page.locator('[data-eda-tab=history]').click();
    const runDetails = page.locator('[data-eda-run-sources]');
    await expect(runDetails).toBeVisible();
    await page.locator('[data-eda-settings-launcher]').click();
    const general = page.locator('[role="dialog"][data-shortcut-modal="settings"]');
    await general.getByRole('button', {name: '通用设置', exact: true}).click();
    const settings = page.locator('[data-eda-settings]');
    const detail = page.locator('[role="dialog"].eda-setting-dialog');
    const editor = page.locator('[data-eda-settings-editor]');
    const open = async name => {
      await settings.locator(`[data-eda-settings-open="${name}"]`).click();
      await expect(editor).toHaveAttribute('data-eda-settings-editor', name);
      await expect(detail).toBeVisible();
    };
    const close = async name => {
      await page.keyboard.press('Escape');
      await expect(detail).toHaveCount(0);
      await expect(general).toBeVisible();
      await expect(settings.locator(`[data-eda-settings-open="${name}"]`)).toBeFocused();
    };
    await expect(settings.locator('input, details, [data-eda-storage-dir], [data-eda-settings-action="save"], h3')).toHaveCount(0);
    expect(await settings.locator('button[data-eda-settings-open]').evaluateAll(buttons =>
      buttons.map(button => button.dataset.edaSettingsOpen))).toEqual(['directory', 'storage', 'runtime', 'external', 'panels']);
    await expect(settings.locator('[data-eda-settings-open="directory"]')).toHaveText('设置目录');
    await expect(settings.locator('[data-eda-settings-open="storage"]')).toHaveText('设置目录');
    await expect(settings).not.toContainText(/EDA 设置|API Key|当前连接/);

    // Compare the actual launcher fill/size/corners to a native General selector.
    const appearance = el => {
      const s = getComputedStyle(el);
      return {fill: s.backgroundColor, radius: s.borderRadius, height: s.height, fontSize: s.fontSize, lineHeight: s.lineHeight};
    };
    const nativeAppearance = await general.getByRole('button', {name: '中文', exact: true}).evaluate(appearance);
    for (const button of await settings.locator('button').all()) expect(await button.evaluate(appearance)).toEqual(nativeAppearance);
    await open('external');
    await close('external');

    // Closing a draft discards it; saving the directory does not touch runtime/model settings.
    const storedBefore = fs.existsSync(path.join(data, 'settings.json')) ? JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')) : {};
    await open('directory');
    await expect(editor.locator('input')).toBeFocused();
    await editor.locator('input').fill(conversationDir);
    await close('directory');
    await open('directory');
    await expect(editor.locator('input')).toHaveValue('');
    await editor.locator('input').fill(conversationDir);
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('status')).toContainText('已保存');
    let saved = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
    expect(saved.defaultWorkspace).toBe(conversationDir);
    expect(saved.workspace).toBe(storedBefore.workspace);
    expect(saved.endpoint).toBe('https://api.deepseek.com/chat/completions');
    await close('directory');

    // Applying panel preferences immediately updates the mounted workbench.
    const beforePanels = saved;
    const readSettings = () => JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
    await open('panels');
    const detailsToggle = editor.getByRole('checkbox', {name:'运行详细信息'});
    await expect(editor.getByRole('checkbox')).toHaveCount(2);
    await expect(detailsToggle).toBeChecked();
    await detailsToggle.uncheck();
    await close('panels');
    await open('panels');
    await expect(detailsToggle).toBeChecked();
    await detailsToggle.uncheck();
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('status')).toContainText('已保存');
    await expect(runDetails).toHaveCount(0);
    await expect(page.locator('[data-eda-environment-check]')).toHaveCount(1);
    await expect(page.locator('[data-eda-tab]')).toHaveCount(6);
    expect(readSettings()).toEqual({...beforePanels, 'chipgo.ui':{disabledPanels:['run-details']}});
    await close('panels');
    await open('panels');
    await expect(detailsToggle).not.toBeChecked();
    await editor.getByRole('button', {name:'恢复默认'}).click();
    await expect(detailsToggle).toBeChecked();
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('status')).toContainText('已保存');
    await expect(runDetails).toHaveCount(1);
    expect(readSettings()).toEqual(beforePanels);
    await close('panels');

    await open('storage');
    await expect(editor.locator('input')).toHaveValue(data);
    await expect(detail.locator('[data-eda-settings-action="save"]')).toBeVisible();
    await expect(detail.locator('[data-eda-settings-action="storage-relaunch"]')).toHaveCount(0);
    await editor.locator('[data-eda-settings-action="choose-directory"]').click();
    await expect(editor.locator('input')).toHaveValue(storageTarget);
    expect(await app.evaluate(() => globalThis.storageSaveCalls)).toEqual([]);
    await close('storage');
    await open('storage');
    await expect(editor.locator('input')).toHaveValue(data);
    await editor.locator('input').fill('relative/path');
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('alert')).toContainText('绝对路径');
    expect(await app.evaluate(() => globalThis.storageSaveCalls)).toEqual([]);
    await editor.locator('[data-eda-settings-action="choose-directory"]').click();
    await app.evaluate(() => { globalThis.rejectStorageSave = true; });
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('alert')).toContainText('Storage unavailable');
    await close('storage');
    await open('storage');
    await expect(editor.locator('input')).toHaveValue(data);
    await editor.locator('input').fill(storageTarget);
    await app.evaluate(() => { globalThis.rejectStorageSave = false; });
    await detail.locator('[data-eda-settings-action="save"]').click();
    await expect(editor.getByRole('status')).toContainText('重启应用');
    await expect(detail.locator('[data-eda-settings-action="storage-relaunch"]')).toBeVisible();
    expect(await app.evaluate(() => globalThis.storageSaveCalls)).toEqual([storageTarget, storageTarget]);
    await close('storage');

    const legacyDistro = saved.distro;
    await open('runtime');
    const engine=editor.locator('#eda-setting-docker');
    await expect(engine).toHaveValue('Docker · linux/amd64');
    await expect(engine).not.toBeEditable();
    await expect(editor.locator('[data-runtime-action=check]')).toBeEnabled();
    await expect(editor.locator('[data-runtime-action=clear]')).toBeVisible();
    await expect(editor.locator('[data-runtime-action=doctor]')).toBeVisible();
    await editor.getByRole('combobox', {name:'并行任务上限'}).selectOption('3');
    await editor.getByRole('combobox', {name:'为系统预留内存'}).selectOption('2048');
    await detail.locator('[data-eda-settings-action=save]').click();
    await expect(detail.locator('[data-eda-settings-action=restart]')).toBeVisible();
    await expect(editor.locator('[data-eda-setting="distro"]')).toHaveCount(0);
    await expect(editor.locator('[data-eda-setting="workspace"]')).toBeVisible();
    saved = JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'));
    expect(saved.distro).toBe(legacyDistro);
    expect(saved.runtimeOptions).toEqual({jobs:3,reserve:2048,next:null});
    expect(saved.defaultWorkspace).toBe(conversationDir);
    await close('runtime');

    for (const language of ['zh', 'en']) {
      if (language === 'en') {
        await general.getByRole('button', {name: '中文', exact: true}).click();
        await page.getByRole('menuitem', {name: 'English', exact: true}).click();
        await expect(settings).toContainText('Default conversation directory');
      }
      for (const [width, zoom] of [[1440, 1], [1000, 1.25]]) {
        await app.evaluate(({BrowserWindow}, {width, zoom}) => {
          const window = BrowserWindow.getAllWindows()[0];
          window.setSize(width, 900);
          window.webContents.setZoomFactor(zoom);
        }, {width, zoom});
        await settings.evaluate(el => el.scrollIntoView({block: 'center', behavior: 'instant'}));
        await expect.poll(() => settings.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await screenshot(`list-${language}-${width}-${zoom}.png`);
        for (const name of ['directory', 'storage', 'runtime', 'panels']) {
          await open(name);
          await expect.poll(() => detail.evaluate(el => {
            const r = el.getBoundingClientRect();
            return r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
          })).toBe(true);
          for (const field of await editor.locator('input:not([type=checkbox])').all()) expect((await field.boundingBox()).width).toBeGreaterThan(200);
          if (name === 'panels') await expect(editor.getByRole('checkbox', {name: language === 'en' ? 'Run details' : '运行详细信息'})).toBeChecked();
          if (name === 'directory') await expect(editor.locator('input')).toHaveValue(conversationDir);
          if (name === 'runtime') await expect(engine).toHaveValue('Docker · linux/amd64');
          if (name === 'storage') await expect(editor.locator('input')).toHaveValue(storageTarget);
          if (language === 'en') await expect(editor).not.toContainText(/[\u3400-\u9fff]/);
          await screenshot(`${name}-${language}-${width}-${zoom}.png`);
          await close(name);
        }
      }
    }
    await general.getByRole('button', {name: 'Models', exact: true}).click();
    await expect(general).toContainText('Add model provider');
    await general.getByRole('button', {name: 'General', exact: true}).click();
    await expect(settings.locator('input')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
    console.log('Settings screenshots:', data);
  } finally {
    await app.close();
  }
});

test('uninstall options are opt-in and scoped to the active platform', async () => {
  test.setTimeout(150000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-maintenance-ui-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args:[path.join(desktop, 'src/main.cjs')], env, cwd:desktop});
  let api;
  try {
    const page = await app.firstWindow();
    await require('./helpers/surfaces.cjs').home(page);
    await require('./helpers/dismiss-onboarding.cjs')(page, data, {locale:'zh'});
    api = await require('./helpers/native-api.cjs')(data);
    const {native} = api;
    // Exercise actual settings and preload, never an OS uninstaller or Docker.
    await app.evaluate(({ipcMain}, dataDir) => {
      globalThis.uninstallCalls = [];
      ipcMain.removeHandler('eda-desktop:storage-info');
      ipcMain.handle('eda-desktop:storage-info', () => ({
        ok:true, dataDir, canRelocate:true, uninstall:globalThis.plan,
      }));
      ipcMain.removeHandler('eda-desktop:uninstall-app');
      ipcMain.handle('eda-desktop:uninstall-app', (_event, options) => {
        globalThis.uninstallCalls.push(options);
        return globalThis.uninstallCalls.length % 2 === 1
          ? {ok:false, cancelled:true} : {ok:false, message:'Maintenance unavailable'};
      });
    }, data);
    for (const platform of ['darwin', 'win32', 'linux']) {
      await app.evaluate((_, platform) => {
        globalThis.plan = {platform, canTrashData:platform !== 'win32', canRemoveImage:true};
      },platform);
      await native('set-locale', {locale:platform === 'win32' ? 'en' : 'zh'});
      await native('set-appearance', {theme:'glacier', colorScheme:platform === 'win32' ? 'dark' : 'light'});
      await native('settings-open', {section:'general'});
      const open = page.locator('[data-eda-settings-open=uninstall]');
      await open.click();
      const dialog = page.locator('.eda-uninstall-dialog');
      const dataOption = dialog.locator('#eda-uninstall-data');
      const imageOption = dialog.locator('#eda-uninstall-image');
      const submit = dialog.locator('[data-eda-uninstall-confirm]');
      await expect(imageOption).not.toBeChecked();
      if (platform === 'win32') {
        await expect(dataOption).toHaveCount(0);
        await expect(dialog).toContainText('Continue to open the Windows uninstaller.');
        await expect(dialog).not.toContainText('remove app data');
      } else {
        await expect(dataOption).not.toBeChecked();
        await expect(dialog).toContainText(data);
      }
      await dialog.screenshot({path:path.join(data,'uninstall-'+platform+'.png')});
      await submit.click();
      await expect(submit).toBeEnabled();
      await expect.poll(() => app.evaluate(() => globalThis.uninstallCalls.at(-1))).toEqual({trashData:false, cleanupImage:false});
      await expect(dialog.locator('[role=alert]')).toHaveCount(0);
      await imageOption.check();
      if (platform !== 'win32') await dataOption.check();
      await submit.click();
      await expect(dialog.locator('[role=alert]')).toHaveText('Maintenance unavailable');
      expect(await app.evaluate(() => globalThis.uninstallCalls.slice(-2))).toEqual([
        {trashData:false, cleanupImage:false}, {trashData:platform !== 'win32', cleanupImage:true},
      ]);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await open.click();
      await expect(imageOption).not.toBeChecked();
      if (platform !== 'win32') await expect(dataOption).not.toBeChecked();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(open).toHaveCount(0);
    }
    console.log('Uninstall UI evidence:', data);
  } finally {
    api?.close();
    await app.close();
  }
});
