// Time the real conversation editor from process launch, including the splash and its final fade.
const launch = require('../tests/helpers/credential-launch.cjs');
const connect = require('../tests/helpers/native-api.cjs');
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
      while (!await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0]?.isVisible())) {
        if (elapsed() >= 180000) throw Error('Main window was not shown');
        await delay(20);
      }
      const visibleMs = elapsed();
      const editor = page.locator('[data-phase=hero] [contenteditable=true][role=textbox]').first();
      await editor.waitFor({state:'visible',timeout:180000});
      await page.locator('#eda-boot-overlay').waitFor({state:'detached',timeout:180000});
      // The isolated profile has no model account. Use the product's own
      // dismissal action before checking that the real editor receives clicks.
      const api = await connect(data);
      try { await api.native('model-setup',{action:'dismiss'}); }
      finally { api.close(); }
      // Playwright verifies the editor actually receives pointer events, without changing the draft.
      await editor.click({trial:true,timeout:30000});
      if (!await editor.isEditable()) throw Error('The conversation editor is read-only');
      const readyMs = elapsed();
      const log = fs.readFileSync(path.join(data, 'dsh-shell.log'), 'utf8');
      const verification = [...log.matchAll(/Component verification ms=(\d+) mode=(\w+)/g)].at(-1);
      results.push({mode,visibleMs,readyMs,...(verification &&
        {verificationMs:Number(verification[1]),verificationMode:verification[2]})});
      console.log(JSON.stringify(results.at(-1)));
    } finally { await app.close(); }
  }
  fs.writeFileSync(path.join(data,'startup.json'), JSON.stringify({results,executable:exe || 'source'},null,2));
  console.log(data);
}
main().catch(error => {console.error(error);process.exitCode = 1;});
