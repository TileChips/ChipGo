// Exercise the supported EDA surfaces over the real official Host, without model calls.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const desktop = path.resolve(__dirname, '..');
const root = path.dirname(desktop);

test.beforeAll('Verify the generated client and staged runtime', async () => {
  // The integrity check hashes the entire Harness tree twice. Keep disk I/O
  // outside the Electron timeout even when this spec runs on its own.
  const timeout = 10 * 60_000;
  test.setTimeout(timeout);
  await execFile(process.execPath, ['scripts/build-eda-client.mjs', '--check'], {cwd: desktop, timeout});
});

test('EDA plugin builds and shares its brand between sidebar, hero and workbench', async () => {
  test.setTimeout(180000);
  const bundle = fs.readFileSync(path.join(desktop, '../plugins/dsh/workbench/lib/client.js'), 'utf8');
  expect(bundle).toContain('window.__ModuleLoader__.load({');
  expect(bundle).toContain('id: "@agentic-eda/dsh-client-ui-eda"');
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-client-plugin-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'src/main.cjs')], cwd: desktop, env});
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.locator('.eda-hero-brand')).toBeVisible({timeout: 120000});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0, {timeout: 15000});
    const {native}=await require('./helpers/native-api.cjs')(data);
    await native('dismiss-dialog');
    await native('set-locale',{locale:'zh'});
    await expect(page.locator('.eda-hero-brand .eda-brand-name')).toHaveAccessibleName('ChipGO');
    await expect(page.locator('.eda-hero-brand .eda-brand-name')).toHaveAttribute('alt','ChipGO');
    expect(await page.locator('.eda-hero-brand .eda-brand-name').getAttribute('src')).toBe(await page.locator('.eda-brand-name').first().getAttribute('src'));
    const diagnostics = await page.evaluate(() => globalThis.__EDA_DSH_CLIENT__);
    await expect.poll(() => page.evaluate(() => globalThis.__EDA_DSH_CLIENT__?.bridge?.bridgeApi)).toBe(1);
    const plugin = require('../../plugins/dsh/workbench/package.json');
    expect(diagnostics).toMatchObject({active:true, package:plugin.name, version:plugin.version});
    expect(diagnostics.slots).toEqual(expect.arrayContaining(['sidebar.brand.mark', 'sidebar.brand.name', 'main', 'shell.overlay']));
    expect(diagnostics.slots).not.toContain('sidebar.panellist');
    expect(diagnostics.slots).not.toContain('conversation.input.dock');
    await native('navigate',{panel:'workbench'});
    const workbench = page.locator('[data-eda-workbench]');
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready');
    await expect(workbench.locator('[data-eda-surface-tab=workbench]')).toHaveText('工作台');
    await expect(workbench.locator('[data-eda-tab]')).toHaveCount(6);
    await expect(workbench.locator('[data-eda-workbench-scope]')).toBeVisible();
    await expect(workbench.locator('[data-eda-tab=settings]')).toHaveCount(0);
    const sidebar = page.locator('.pI_x6G_sidebarCol');
    for(const [locale,width] of [['zh',1440],['en',840]]){
      await native('set-locale',{locale});
      await native('set-window',{width,height:860});
      if(locale==='en'){
        await native('sidebar-toggle');
        await sidebar.evaluate(async node=>{
          const animations=node.closest('.pI_x6G_frame').getAnimations({subtree:true})
            .filter(animation=>animation.effect?.getTiming().iterations!==Infinity);
          await Promise.allSettled(animations.map(animation=>animation.finished));
        });
      }
      await expect(sidebar.getByRole('button',{name:/EDA 工作台|EDA Workbench/})).toHaveCount(0);
      await expect(sidebar.getByRole('button',{name:locale==='zh'?'插件':'Plugins'})).toBeVisible();
      await expect(workbench.getByRole('tab',{name:locale==='zh'?'工作台':'Workbench',selected:true})).toBeVisible();
      const shot=await native('capture');
      fs.writeFileSync(path.join(data,`sidebar-${locale}.png`),Buffer.from(shot.data,'base64'));
    }
    expect((await native('settings')).ok).toBe(true);
    expect(errors).toEqual([]);

    // Load the same Host with Chromium's normal web APIs and no Electron preload.
    await expect(page.locator('[data-chipgo-open-workbench]')).toHaveCount(0);
    const browserReady = app.waitForEvent('window');
    await app.evaluate(({BrowserWindow}, url) => {
      const browser = new BrowserWindow({show:false, width:1440, height:900,
        webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false}});
      return browser.loadURL(url);
    }, page.url());
    const browser = await browserReady;
    expect(await browser.evaluate(() => window.__EDA_DESKTOP__)).toBeUndefined();
    await browser.locator('[data-chipgo-open-workbench]').first().click({timeout:30000});
    await expect(browser.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout:30000});
    await browser.locator('[data-eda-tab=spec]').click();
    await expect(browser.locator('[data-eda-spec-action="choose-directory"], [data-eda-spec-action="choose-sources"]')).toHaveCount(0);
    await browser.locator('[data-eda-tab=history]').click();
    await expect(browser.locator('[data-eda-run-sources]')).toBeVisible();
    await expect(browser.locator('[data-eda-environment-action="run"]')).toBeDisabled();
    await browser.locator('[data-eda-settings-launcher]').click();
    const general = browser.locator('[data-shortcut-modal="settings"]');
    await general.getByRole('button', {name:/^(通用设置|General)$/}).click();
    await expect(general).toBeVisible();
    await expect(browser.locator('[data-eda-settings], [data-eda-update-install], [data-cm-first-model]')).toHaveCount(0);
    // A new preload and an incompatible Host must not register native actions
    // during the asynchronous version handshake.
    await browser.addInitScript(() => {
      window.__nativeCalls = [];
      window.__EDA_DESKTOP__ = {
        bridgeApi: 1,
        getBootstrap: async () => ({bridgeApi: 2}),
        registerPresentation: () => { window.__nativeCalls.push('presentation'); },
        onSessionDeleted: () => { window.__nativeCalls.push('session'); },
        getSettings: async () => { window.__nativeCalls.push('settings'); return {}; },
      };
    });
    await browser.reload();
    await browser.locator('[data-chipgo-open-workbench]').first().click({timeout:30000});
    await expect(browser.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout:30000});
    expect(await browser.evaluate(() => window.__nativeCalls)).toEqual([]);
    console.log('Sidebar evidence: '+data);
  } finally { await app.close(); }
});
