// No model request is made by this spec.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');

test('empty launch keeps the ChipGO conversation composer until explicit workbench navigation', async ({}, testInfo) => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-landing-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'src/main.cjs')], env, cwd: desktop, timeout: 180000});
  let api;
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const {home,openWorkbench,expectProductTitle} = require('./helpers/surfaces.cjs');
    await home(page);
    await expect(page.locator('[data-eda-prompt-templates]')).toBeVisible();
    // The renderer can finish before the Host publishes its local endpoint.
    const discovery = path.join(data, 'dsh-home/eda-agent-api/connection.json');
    await expect.poll(() => fs.existsSync(discovery), {timeout: 120000}).toBe(true);
    api = await connect(data);
    const view = await api.native('view-state');
    await expectProductTitle(page, (view.value ?? view).locale.active);
    await api.native('model-setup',{action:'dismiss'});
    await api.native('dismiss-dialog');
    await expect(page.locator('[data-shortcut-modal="settings"]')).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath('conversation-landing.png'),scale:'css'});
    await openWorkbench(page, data);
    const workbench = page.locator('[data-eda-workbench]');
    await expect(workbench).toBeVisible({timeout: 60000});
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 30000});
    await expect(page.locator('.pI_x6G_sidebarCol .eda-brand-name')).toHaveAttribute('alt','ChipGO');
    await expect(workbench.locator('[data-eda-surface-tab=workbench]')).toHaveAttribute('aria-selected', 'true');
    await expect(workbench.locator('[data-eda-tab]')).toHaveCount(6);
    await expect(workbench.locator('[data-eda-kpi]')).toHaveCount(0);
    await page.screenshot({path: testInfo.outputPath('workbench-landing.png')});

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
    for (const [locale, width, workDetails, standard] of [
      ['zh', 1050, '工作步骤展示', '标准'],
      ['en', 1390, 'Work details', 'Standard'],
    ]) {
      await api.native('set-window', {width, height:840});
      await api.native('set-locale', {locale});
      await expectProductTitle(page, locale);
      const settings = page.locator('[data-shortcut-modal="settings"]');
      await api.native('settings-open', {section:'general'});
      await expect(settings).toBeVisible();
      const harnessVersion = require('../runtime/dsh/package.json').dependencies['@deepseek-ai/dsh'];
      const versionLabel = locale === 'zh' ? 'DeepSeek Harness 版本' : 'DeepSeek Harness version';
      await expect(settings.getByText(`${versionLabel} ${harnessVersion}`, {exact:true})).toBeVisible();
      await expect(settings).not.toContainText(/Upload Session Log|上传 Session Log|改进 DeepSeek 模型|improve DeepSeek models/i);
      const workDetailsRow = settings.getByText(workDetails, {exact:true}).locator('xpath=../..');
      await expect(workDetailsRow.getByRole('button', {name:standard, exact:true})).toBeVisible();
      await workDetailsRow.screenshot({path:testInfo.outputPath(`${locale}-work-details.png`)});
      const screenshot = await api.native('capture');
      fs.writeFileSync(testInfo.outputPath(`${locale}-general.png`), Buffer.from(screenshot.data, 'base64'));

      for (const section of ['plugins','remote-connection']) {
        await expect(api.native('settings-open',{section})).rejects.toThrow('Settings section is unavailable');
      }
      await expect(settings.locator('[data-eda-components]')).toHaveCount(0);
      await expect(settings.getByText(versionLabel,{exact:false})).toBeVisible();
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
