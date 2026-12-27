// Exercise the supported EDA surfaces over the real official Host, without model calls.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const desktop = path.resolve(__dirname, '..');
const root = path.dirname(desktop);

test('EDA plugin builds and shares its brand between sidebar, hero and workbench', async () => {
  test.setTimeout(180000);
  execFileSync(process.execPath, ['scripts/build-eda-client.mjs', '--check'], {cwd: desktop});
  const bundle = fs.readFileSync(path.join(desktop, 'dsh-shell/eda-client/lib/client.js'), 'utf8');
  expect(bundle).toContain('window.__ModuleLoader__.load({');
  expect(bundle).toContain('id: "@agentic-eda/dsh-client-ui-eda"');
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-client-plugin-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], cwd: desktop, env});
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
    const plugin = require('../dsh-shell/eda-client/package.json');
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
    console.log('Sidebar evidence: '+data);
  } finally { await app.close(); }
});
