// Measure first visible window and a usable workbench in isolated cold/warm profiles.
const { _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');
const root = path.dirname(desktop);
async function main() {
  fs.mkdirSync(path.join(desktop, '.runtime'), {recursive: true});
  const data = fs.mkdtempSync(path.join(desktop, '.runtime/startup-'));
  const results = [];
  for (const mode of ['cold', 'warm', 'warm']) {
    const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data, EDA_STUDIO_AUTO_LANDING: '1'};
    delete env.ELECTRON_RUN_AS_NODE;
    const start = performance.now();
    const app = await electron.launch({cwd: desktop, env, timeout: 180000,
      ...(process.env.EDA_TEST_EXE ? {executablePath: process.env.EDA_TEST_EXE, args: []} : {args: [path.join(desktop, 'dsh-shell/main.cjs')]})});
    try {
      const page = await app.firstWindow({timeout: 180000});
      while (!await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0]?.isVisible()))
        await new Promise(resolve => setTimeout(resolve, 25));
      const visibleMs = Math.round(performance.now() - start);
      await page.locator('[data-eda-workbench-status="ready"]').waitFor({timeout: 180000});
      const readyMs = Math.round(performance.now() - start);
      results.push({mode, visibleMs, readyMs});
      console.log(JSON.stringify(results.at(-1)));
    } finally { await app.close(); }
  }
  fs.writeFileSync(path.join(data, 'startup.json'), JSON.stringify({results, executable: process.env.EDA_TEST_EXE || 'source'}, null, 2));
  console.log(data);
}
main().catch(error => {console.error(error); process.exitCode = 1;});
