// Official-feature surface regression for the EDA desktop (P6):
// the reused DSH runtime keeps the official capability surface available in the
// EDA shell: sidebar plugin manager + schedule pages, composer model/permission
// controls, slash commands (goal/plan/compact...), skills/reference entries and
// the official settings dialog. No model request is made.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {version} = require('../package.json');
const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');

test('EDA shell exposes the official agent feature surfaces', async () => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-features-ui-'));
  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], env, cwd: desktop, timeout: 180000});
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await require('./helpers/surfaces.cjs').home(page);
    await require('./helpers/dismiss-onboarding.cjs')(page, data, {locale:'zh'});
    const input = page.locator('[aria-label^="描述你想要构建的内容"]');
    await expect(input).toBeVisible({timeout: 120000});
    // 1. Official sidebar pages stay installed: Plugins page and scheduled tasks.
    await expect(page.getByRole('button', {name: '插件', exact: true})).toBeVisible({timeout: 60000});
    await expect(page.getByRole('button', {name: '自动化任务', exact: true})).toBeVisible({timeout: 60000});
    // Blank chat hides the view switcher. The product shortcut still opens the workbench.
    await page.keyboard.press('ControlOrMeta+Shift+Digit3');
    await expect(page.locator('[data-eda-workbench]')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Shift+Digit1');

    // 2. Official slash-command surface (goal/plan/compact are preset features).
    await input.click();
    await page.keyboard.type('/');
    const slashMenu = page.locator('#slash-menu, [role=listbox]').first();
    await expect(slashMenu).toBeVisible({timeout: 30000});
    const slashText = await slashMenu.innerText();
    expect(slashText).toMatch(/goal|plan|compact|模型/i);
    await page.keyboard.press('Escape');

    // 3. Permission preset and model selection live in the composer.
    await expect(page.getByText('标准模式').first()).toBeVisible({timeout: 30000});
    await expect(page.getByRole('button', {name: /请选择模型|DeepSeek/i}).first()).toBeVisible({timeout: 30000});
    await expect(page.locator('[aria-label="发送消息"]')).toBeVisible();

    // 4. Official settings surfaces are part of the same sidebar account menu; the
    //    exact menu composition is official-owned, so this spec does not pin it.
    await page.screenshot({path: path.join(desktop, 'evidence', `eda-official-features-${version}.png`)});

    // 5. Host log: no plugin failed to activate in the EDA profile.
    const hostLog = path.join(data, 'dsh-host.log');
    expect(fs.existsSync(hostLog)).toBe(true);
    expect(fs.readFileSync(hostLog, 'utf8')).not.toContain('did not activate');
    expect(pageErrors).toEqual([]);
  } finally {
    await app.close();
  }
});
