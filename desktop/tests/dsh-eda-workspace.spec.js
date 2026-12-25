// Workspace switching through the EDA workbench settings, on a real-user path where
// EDA_WORKSPACE is NOT set: the shell must load the configured checkout, accept a saved
// workspace in settings, rebuild the Host environment on restart, and report the new
// workspace through bootstrap. A junction would resolve to the original checkout,
// so use a separate engine directory and an independent runtime.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');

test('EDA settings switch the workspace without EDA_WORKSPACE and survive a Host restart', async () => {
  test.setTimeout(240000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-workspace-'));
  // Test profiles deliberately disable automatic workspace discovery.
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({workspace:root,useProjectKey:false}));
  const switched = path.join(fs.realpathSync(data), 'second-checkout');
  const engine = path.join(switched, 'desktop', 'eda');
  fs.mkdirSync(path.join(engine,'.runtime'), {recursive:true});
  for(const entry of fs.readdirSync(path.join(desktop,'eda'), {withFileTypes:true})){
    if(entry.isFile() && entry.name.endsWith('.py')){
      fs.copyFileSync(path.join(desktop,'eda',entry.name),path.join(engine,entry.name));
    }
  }
  const env = {...process.env, EDA_STUDIO_TEST_DATA: data, EDA_STUDIO_AUTO_LANDING: '1'};
  delete env.EDA_WORKSPACE;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], env, cwd: desktop, timeout: 180000});
  let api;
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const workbench = page.locator('[data-eda-workbench]');
    await expect(workbench).toBeVisible({timeout: 120000});
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 60000});
    api = await require('./helpers/native-api.cjs')(data);
    await api.native('model-setup',{action:'dismiss'});
    await api.native('dismiss-dialog');
    const initial = await api.native('bootstrap');
    expect(initial.workspace).toBe(root);
    await api.native('settings-open',{section:'general',editor:'runtime'});
    await expect(page.locator('[data-eda-settings-action="save"]')).toBeVisible();
    await expect(page.locator('[data-eda-settings-action="restart"]')).toHaveCount(0);
    const oldHost = (await api.request('/v1/health')).hostPid;
    const saved = await api.native('save-settings',{workspace:switched});
    expect(saved.settings.workspace).toBe(switched);
    // Saving an environment must not implicitly restart the running service.
    expect((await api.request('/v1/health')).hostPid).toBe(oldHost);
    const restart = await api.request('/v1/ui/desktop',{method:'restart-host',arguments:{}});
    await expect.poll(async()=>{
      try { return (await api.request(restart.poll)).status; }
      catch { return 'reconnecting'; }
    },{timeout:120000}).toBe('succeeded');
    expect((await api.request('/v1/health')).hostPid).not.toBe(oldHost);
    const after = await api.native('bootstrap');
    expect(after.workspace).toBe(switched);
    await expect(workbench).toHaveAttribute('data-eda-workbench-status','ready',{timeout:120000});
    expect((await api.native('workbench-health')).ok).toBe(true);
    const hostLog = path.join(data, 'dsh-host.log');
    expect(fs.readFileSync(hostLog, 'utf8')).not.toContain('did not activate');
    fs.writeFileSync(path.join(data, 'workspace-switch.png'),Buffer.from((await api.native('capture')).data,'base64'));
    expect(pageErrors).toEqual([]);
  } finally {
    api?.close();
    await app.close();
  }
});
