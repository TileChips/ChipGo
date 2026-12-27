// Compare the real desktop surfaces in isolation without changing user settings.
const {expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {home, openWorkbench} = require('../tests/helpers/surfaces.cjs');
const connect = require('../tests/helpers/native-api.cjs');
const desktop = path.resolve(__dirname, '..');

async function main() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-visual-'));
  const env = {...process.env, EDA_STUDIO_TEST_DATA: data, EDA_WORKSPACE: path.dirname(desktop)};
  if (process.platform === 'darwin') env.CHIPGO_TEST_DISPLAY = 'secondary';
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'src/main.cjs')], cwd: desktop, env, timeout: 120000});
  console.log('UI evidence', data);
  let api;
  try {
    const page = await app.firstWindow({timeout:120000});
    const errors = [];
    const measurements = [];
    page.on('pageerror',error => errors.push(error.message));
    await home(page);
    api = await connect(data);
    const {native} = api;
    await require('../tests/helpers/dismiss-onboarding.cjs')(page,data);
    const snapshot = async name => {
      await expect(page.locator('[data-eda-frame-resizing],.hHd-Xa_fading')).toHaveCount(0);
      await page.screenshot({path:path.join(data,name+'.png'),scale:'css',animations:'disabled'});
    };
    for (const width of [1920,1460,840]) {
      await native('set-window',{width,height:900,zoomFactor:1});
      await snapshot('chat-'+width);
      await require('../tests/helpers/conversation-styles.cjs')(page);
    }
    await openWorkbench(page,data);
    const tabs = page.locator('[data-eda-tab]');
    await expect(tabs).toHaveCount(6);
    const ids = await tabs.evaluateAll(rows => rows.map(row => row.dataset.edaTab));
    for (const [locale,theme,colorScheme,width] of [
      ['zh','glacier','light',1460], ['en','jade','dark',1000],
      ['en','iris','light',840], ['zh','amber','dark',1280],
    ]) {
      await native('set-locale',{locale});
      await native('set-appearance',{theme,colorScheme});
      await native('set-window',{width,height:900,zoomFactor:1});
      for (const tab of ids) {
        const control = page.locator('[data-eda-tab="'+tab+'"]');
        await control.click();
        await expect(control).toHaveAttribute('aria-selected','true');
        const panel = page.locator('#eda-page-'+tab);
        await expect(panel).toBeVisible();
        const name = [theme,locale,width,tab].join('-');
        await snapshot(name);
        const result = await panel.evaluate(panel => {
          const tabs = [...document.querySelectorAll('[data-eda-tab]')];
          const typography = tabs.map(node => {
            const s = getComputedStyle(node);
            return [s.fontFamily,s.fontSize,s.lineHeight].join(' / ');
          });
          return {
            typography:[...new Set(typography)],
            overflow:Math.max(document.documentElement.scrollWidth-innerWidth,panel.scrollWidth-panel.clientWidth),
            active:tabs.filter(node => node.getAttribute('aria-selected')==='true').length,
            theme:document.body.dataset.edaAppearance,
          };
        });
        measurements.push({name,...result});
        fs.writeFileSync(path.join(data,'facts.json'),JSON.stringify(measurements,null,2));
        expect(result.theme,name).toBe(theme);
        expect(result.active,name).toBe(1);
        expect(result.typography,name).toHaveLength(1);
        expect(result.overflow,name).toBeLessThanOrEqual(1);
      }
    }
    expect(errors).toEqual([]);
    console.log('Verified',measurements.length,'workbench views');
  } finally {
    api?.close();
    await app.close();
  }
}
main().catch(error => {console.error(error);process.exitCode=1;});
