// EDA-first landing regression: a production boot opens the EDA workbench page
// instead of the upstream chat hero, with the EDA product identity in the sidebar.
// No model request is made by this spec.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');

test('production boot lands on the EDA workbench with EDA branding', async ({}, testInfo) => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(root, 'desktop/.runtime/dsh-landing-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data, EDA_STUDIO_AUTO_LANDING: '1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], env, cwd: desktop, timeout: 180000});
  let api;
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await expect.poll(async () => page.evaluate(() => document.title), {timeout: 120000}).toBe('ChipGO（芯片设计工作台）');
    // The EDA-first landing switches the main page without any user click.
    const workbench = page.locator('[data-eda-workbench]');
    await expect(workbench).toBeVisible({timeout: 60000});
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 30000});
    await expect(page.locator('.pI_x6G_sidebarCol .eda-brand-name')).toHaveAttribute('alt','ChipGO');
    await expect(workbench.locator('[data-eda-surface-tab=workbench]')).toHaveAttribute('aria-selected', 'true');
    await expect(workbench.locator('[data-eda-tab]')).toHaveCount(6);
    await expect(workbench.locator('[data-eda-kpi]')).toHaveCount(0);
    await page.screenshot({path: testInfo.outputPath('workbench-landing.png')});

    api = await connect(data);
    expect((await api.native('workbench-health')).ok).toBe(true);
    const chatSettings = async () => {
      const described = await api.request('/v1/ui/call', {endpoint:'settings/describe', args:{}});
      expect(described.ok, JSON.stringify(described)).toBe(true);
      return described.value.namespaces.find(({ns}) => ns === 'ui-chat');
    };
    const initialChat = await chatSettings();
    expect(initialChat.value.transcriptView).toBe('standard');
    expect(initialChat.user?.transcriptView).toBeUndefined();
    const iconLinks = await page.locator('link[rel="icon"]').evaluateAll(links => links.map(link => link.href));
    expect(iconLinks).toHaveLength(2);
    const icon = fs.readFileSync(path.join(desktop, 'assets/icon.svg'), 'utf8');
    for (const url of iconLinks) {
      const response = await page.request.get(url);
      expect(response.ok()).toBe(true);
      expect(await response.text()).toBe(icon);
    }
    const manifestUrl = await page.locator('link[rel="manifest"]').evaluate(link => link.href);
    const manifest = await (await page.request.get(manifestUrl)).json();
    expect(manifest).toMatchObject({name:'ChipGO', short_name:'ChipGO'});
    for (const entry of manifest.icons) expect(iconLinks).toContain(new URL(entry.src, manifestUrl).href);

    await api.native('dismiss-dialog');
    for (const [locale, width, description, workDetails, standard] of [
      ['zh', 1050, '创建、查看、更新和删除定时提醒。', '工作步骤展示', '标准'],
      ['en', 1390, 'Create, list, update, and delete scheduled reminders.', 'Work details', 'Standard'],
    ]) {
      await api.native('set-window', {width, height:840});
      await api.native('set-locale', {locale});
      const settings = page.locator('[data-shortcut-modal="settings"]');
      await api.native('settings-open', {section:'general'});
      await expect(settings).toBeVisible();
      const harnessVersion = require('../package.json').dependencies['@deepseek-ai/dsh'];
      const versionLabel = locale === 'zh' ? 'DeepSeek Harness 版本' : 'DeepSeek Harness version';
      await expect(settings.getByText(`${versionLabel} ${harnessVersion}`, {exact:true})).toBeVisible();
      await expect(settings).not.toContainText(/Upload Session Log|上传 Session Log|改进 DeepSeek 模型|improve DeepSeek models/i);
      const workDetailsRow = settings.getByText(workDetails, {exact:true}).locator('xpath=../..');
      await expect(workDetailsRow.getByRole('button', {name:standard, exact:true})).toBeVisible();
      await workDetailsRow.screenshot({path:testInfo.outputPath(`${locale}-work-details.png`)});
      let screenshot = await api.native('capture');
      fs.writeFileSync(testInfo.outputPath(`${locale}-general.png`), Buffer.from(screenshot.data, 'base64'));

      await api.native('settings-open', {section:'plugins'});
      const inventory = settings.locator('[data-eda-components]');
      const search = inventory.getByRole('searchbox');
      const rows = inventory.locator('li');
      await expect(inventory.getByText(description, {exact:true})).toBeVisible();
      const initialCount = await rows.count();
      expect(initialCount).toBeGreaterThan(1);
      await search.fill('@deepseek-ai/dsh-tool-schedule');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText(description);
      await search.fill('no-such-component-in-test');
      await expect(rows).toHaveCount(0);
      await search.clear();
      await expect(rows).toHaveCount(initialCount);
      await expect(inventory.getByRole('button', {name: locale==='zh'?'管理插件':'Manage plugins'})).toBeVisible();
      await expect(settings).not.toContainText(/DeepSeek Harness/);
      screenshot = await api.native('capture');
      fs.writeFileSync(testInfo.outputPath(`${locale}-plugins.png`), Buffer.from(screenshot.data, 'base64'));
      await api.native('dismiss-dialog');
    }
    const change = await api.request('/v1/ui/call', {endpoint:'settings/update', args:{ns:'ui-chat', patch:{transcriptView:'detailed'}}});
    expect(change.ok, JSON.stringify(change)).toBe(true);
    const savedChat = await chatSettings();
    expect(savedChat.user.transcriptView).toBe('detailed');
    expect(savedChat.value.transcriptView).toBe('detailed');
    await api.native('settings-open', {section:'general'});
    await expect(page.locator('[data-shortcut-modal="settings"]').getByText('Work details', {exact:true})
      .locator('xpath=../..').getByRole('button', {name:'Detailed', exact:true})).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    api?.close();
    await app.close();
  }
});
