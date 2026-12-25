const {expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');
const data = fs.mkdtempSync(path.join(desktop, '.runtime/workbench-ui-'));
const project = path.join(data, 'Design workspace');
fs.mkdirSync(project);
const facts = {data, measurements: []};
(async () => {
  const env = {...process.env, EDA_STUDIO_TEST_DATA: data, EDA_STUDIO_AUTO_LANDING: '1', EDA_WORKSPACE: path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], cwd: desktop, env, timeout: 120000});
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.context().addInitScript(() => {
      window.bootFrames = [];
      const sample = () => {
        const boot = document.querySelector('[data-dsh-boot], #root > div[class*="_boot_"]');
        const overlay = document.getElementById('eda-boot-overlay');
        const visible = boot && getComputedStyle(boot).display !== 'none' && getComputedStyle(boot).visibility !== 'hidden';
        window.bootFrames.push({overlay: !!overlay, upstreamVisible: !!visible});
        if (window.bootFrames.length < 900) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const wb = page.locator('[data-eda-workbench]');
    await expect(wb).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 120000});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0, {timeout: 15000});
    await require('../tests/helpers/dismiss-onboarding.cjs')(page);
    for (const width of [1920, 1460, 840]) {
      await app.evaluate(({BrowserWindow}, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900), width);
      await page.waitForTimeout(150);
      const measure = await page.evaluate(() => {
        const box = selector => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const r = element.getBoundingClientRect();
          return {x: r.x, right: r.right, y: r.y, width: r.width, height: r.height, centerY: r.y + r.height / 2};
        };
        return {header: box('.eda-wb-header'), workbench: box('[data-eda-workbench]'), sidebarBrand: box('.eda-brand-wordmark'), headerBrand: box('.eda-wb-brandname'), overflow: document.documentElement.scrollWidth - innerWidth};
      });
      expect(Math.abs(measure.header.x - measure.workbench.x)).toBeLessThan(1);
      if (width >= 1460) expect(Math.abs(measure.sidebarBrand.centerY - measure.headerBrand.centerY)).toBeLessThan(2);
      expect(measure.overflow).toBe(0);
      facts.measurements.push({width, ...measure});
      await page.screenshot({path: path.join(data, `workbench-${width}.png`)});
    }
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 900));
    await page.locator('[data-eda-tab=settings]').click();
    await page.locator('[data-eda-setting=defaultWorkspace]').fill(project);
    await page.locator('[data-eda-settings-action=save]').click();
    await expect.poll(() => JSON.parse(fs.readFileSync(path.join(data, 'settings.json'))).defaultWorkspace).toBe(project);
    await page.screenshot({path: path.join(data, 'settings.png')});
    const newChat = page.locator('button').filter({hasText: /^(新会话|New session)/i}).first();
    await newChat.click();
    await expect(page.locator('[contenteditable=true]').first()).toBeVisible();
    await expect(page.getByText('Design workspace', {exact: true}).first()).toBeVisible();
    for (const width of [1920, 1460, 840]) {
      await app.evaluate(({BrowserWindow}, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900), width);
      await page.waitForTimeout(150);
      const widths = await page.evaluate(() => {
        const root = document.querySelector('[data-phase] > [class*="_body"]');
        const card = document.querySelector('[class*="_card"]:has([contenteditable=true])');
        const current = card.getBoundingClientRect().width;
        root.style.setProperty('--dsh-composer-card-max-width', 'calc(var(--dsh-chat-content-width) + 32px)');
        const original = card.getBoundingClientRect().width;
        root.style.removeProperty('--dsh-composer-card-max-width');
        return {current, original, ratio: current / original, overflow: document.documentElement.scrollWidth - innerWidth};
      });
      expect(widths.overflow).toBe(0);
      if (width >= 1460) expect(Math.abs(widths.ratio - 1.3)).toBeLessThan(0.01);
      facts.measurements.push({width, composer: widths});
      await page.screenshot({path: path.join(data, `conversation-${width}.png`)});
    }
    await page.locator('[data-eda-hero-action=workbench]').click();
    await expect(wb).toHaveAttribute('data-eda-session-cwd', project);
    // Delay the actual frontend bundle to inspect the preload-only branded state.
    await page.route('**/assets/index-*.js', async route => { await new Promise(resolve => setTimeout(resolve, 2000)); await route.continue(); });
    await page.reload({waitUntil: 'commit'});
    await expect(page.locator('#eda-boot-overlay')).toBeVisible();
    await page.screenshot({path: path.join(data, 'loading.png')});
    await expect(wb).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 120000});
    await expect(page.locator('#eda-boot-overlay')).toHaveCount(0, {timeout: 15000});
    facts.boot = await page.evaluate(() => ({frames: window.bootFrames.length, branded: window.bootFrames.filter(f => f.overlay).length, upstream: window.bootFrames.filter(f => f.upstreamVisible).length}));
    expect(facts.boot.branded).toBeGreaterThan(0);
    expect(facts.boot.upstream).toBe(0);
    await require('../tests/helpers/dismiss-onboarding.cjs')(page);
    await page.locator('[data-eda-tab=settings]').click();
    await expect(page.locator('[data-eda-setting=defaultWorkspace]')).toHaveValue(project);
    expect(errors).toEqual([]);
    fs.writeFileSync(path.join(data, 'facts.json'), JSON.stringify(facts, null, 2));
    console.log(JSON.stringify(facts, null, 2));
  } catch (error) {
    console.error('EVIDENCE', data);
    const page = await app.firstWindow();
    await page.screenshot({path: path.join(data, 'failure.png')}).catch(() => {});
    console.error(await page.locator('body').innerText().catch(() => ''));
    throw error;
  } finally { await app.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
