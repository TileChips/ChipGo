// Record the first usable local input separately from the verified Host UI.
const launch = require('../tests/helpers/credential-launch.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const desktop = path.resolve(__dirname, '..');

async function main() {
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-startup-'));
  const results = [];
  const exe = process.env.EDA_TEST_EXE;
  const env = {...process.env, EDA_STUDIO_TEST_DATA:data};
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.platform === 'darwin') env.CHIPGO_TEST_DISPLAY = 'secondary';
  if (exe) delete env.EDA_WORKSPACE;
  else env.EDA_WORKSPACE = path.dirname(desktop);
  for (const mode of ['cold','warm','warm']) {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const app = await launch({cwd:desktop, env, timeout:180000,
      ...(exe ? {executablePath:exe,args:[]} : {args:[path.join(desktop,'src/main.cjs')]})});
    try {
      const page = await app.firstWindow({timeout:180000});
      let visibleMs, composerMs;
      while (elapsed() < 180000 && (!visibleMs || !composerMs)) {
        const sample = await app.evaluate(async ({BrowserWindow}) => {
          const window = BrowserWindow.getAllWindows()[0];
          const view = window?.contentView.children.find(child => child.webContents?.getURL().endsWith('/launch-composer.html'));
          const input = view && await view.webContents.executeJavaScript(
            'Boolean(document.querySelector("textarea:not([disabled]):not([readonly])")?.placeholder)');
          return {visible:!!window?.isVisible(), input};
        });
        if (sample.visible) visibleMs ??= elapsed();
        if (sample.visible && sample.input) composerMs ??= elapsed();
        if (visibleMs && composerMs) break;
        if (await page.locator('[data-phase=hero] [role=textbox]').count().catch(()=>0)) break;
        await delay(20);
      }
      if (!composerMs) throw Error('Launch composer was not available');
      await page.locator('[data-phase=hero] [contenteditable=true][role=textbox]').first().waitFor({timeout:180000});
      await page.locator('#eda-boot-overlay').waitFor({state:'detached',timeout:180000});
      const readyMs = elapsed();
      const log = fs.readFileSync(path.join(data, 'dsh-shell.log'), 'utf8');
      const verification = [...log.matchAll(/Component verification ms=(\d+) mode=(\w+)/g)].at(-1);
      results.push({mode,visibleMs,composerMs,readyMs,...(verification &&
        {verificationMs:Number(verification[1]),verificationMode:verification[2]})});
      console.log(JSON.stringify(results.at(-1)));
    } finally { await app.close(); }
  }
  fs.writeFileSync(path.join(data,'startup.json'), JSON.stringify({results,executable:exe || 'source'},null,2));
  console.log(data);
}
main().catch(error => {console.error(error);process.exitCode = 1;});
