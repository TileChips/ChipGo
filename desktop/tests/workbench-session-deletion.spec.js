// Playwright launches the source shell and observes. All product actions use its API.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {pathToFileURL} = require('node:url');
const connect = require('./helpers/native-api.cjs');
const {createTestProfile} = require('./helpers/test-profile.cjs');
const desktop = path.resolve(__dirname, '..');
const sourceArgs = [path.join(desktop, 'dsh-shell/main.cjs')];
const sessionKey = id => String(id).replace(/^session-/, '');

test('workbench menus align and deleted sessions stay absent after reload and relaunch', async ({}, testInfo) => {
  test.setTimeout(240000);
  const profile = createTestProfile('api-session-deletion-');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-session-deletion-'));
  const env = {...process.env, EDA_STUDIO_TEST_DATA:profile.directory, EDA_STUDIO_AUTO_LANDING:'1',
    EDA_WORKSPACE:path.dirname(desktop)};
  delete env.ELECTRON_RUN_AS_NODE;
  const connection = path.join(profile.directory, 'dsh-home/eda-agent-api/connection.json');
  const launch = () => electron.launch({args:sourceArgs, cwd:desktop, env});
  const errors = [];
  let app, api, page, succeeded = false;
  async function open() {
    app = await launch();
    page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout:120000});
    api = await connect(profile.directory);
    expect((await api.native('workbench-health')).ok).toBe(true);
    await api.native('dismiss-dialog');
  }
  try {
    await open();
    const cliEnv = {...env};
    delete cliEnv.DSH_HOME;
    const discovery = JSON.parse(fs.readFileSync(connection, 'utf8'));
    const {stdout} = await promisify(execFile)(process.execPath,
      [path.join(desktop, 'scripts/agent-api.mjs')], {env:cliEnv});
    expect(JSON.parse(stdout).hostPid).toBe(discovery.pid);
    const version = require('../package.json').version;
    expect(JSON.parse(fs.readFileSync(connection, 'utf8')).version).toBe(version);
    expect((await api.native('bootstrap')).version).toBe(version);
    const settings = (await api.native('settings')).settings;
    expect(settings.workspace).toBe(fs.realpathSync(path.dirname(desktop)));
    const detection = await api.native('detect-edaworkspace');
    expect(detection.current).toBe(settings.workspace);


    const qualification = await import(pathToFileURL(path.join(desktop, 'scripts/setup-qualification.mjs')).href);
    await expect(qualification.nativeApp(connection)).rejects.toThrow('does not belong to the installed native build');

    const rpc = async (endpoint, request) => {
      const result = await api.request('/v1/ui/call', {endpoint, args:{request}});
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.value;
    };
    const {workspace} = await rpc('workspace/create', {path:project});
    const removed = await rpc('session/create', {workspaceId:workspace.workspaceId});
    const retained = await rpc('session/create', {workspaceId:workspace.workspaceId});
    await rpc('session/rename', {sessionId:removed.sessionId, title:'Disposable audit session'});
    await rpc('session/rename', {sessionId:retained.sessionId, title:'Retained audit session'});
    const navigate = () => api.native('navigate', {panel:'workbench', tab:'overview', sessionId:retained.sessionId});
    const projected = async () => (await api.native('view-state')).value.workbench.sessions
      .map(item => sessionKey(item.id));
    await expect.poll(projected, {timeout:30000}).toContain(sessionKey(removed.sessionId));
    await expect.poll(projected, {timeout:30000}).toContain(sessionKey(retained.sessionId));
    await navigate();

    const control = page.locator('[data-eda-select="run"]');
    const menu = control.getByRole('listbox');
    for (const locale of ['zh', 'en']) {
      await api.native('set-locale', {locale});
      for (const width of [1440, 1000]) {
        await api.native('set-window', {width, height:880, zoomFactor:1});
        await api.native('workbench-action', {action:'select-open', control:'run'});
        await expect(menu).toBeVisible();
        await expect.poll(async () => {
          const [trigger, popup] = await Promise.all([control.getByRole('button').first().boundingBox(), menu.boundingBox()]);
          if (!trigger || !popup) return false;
          // The run list is right-aligned and wider than the condensed trigger.
          const contentWidth = await control.evaluate(node => {
            const pane = node.closest('.eda-workbench');
            const style = getComputedStyle(pane);
            return pane.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          });
          return Math.abs(trigger.x + trigger.width - popup.x - popup.width) < 1 &&
            Math.abs(popup.width - Math.min(320, contentWidth * 0.92)) < 1 &&
            popup.x >= 0 && popup.x + popup.width <= width + 1;
        }, `${locale} run menu aligns at ${width}px after resizing`).toBe(true);
        expect(await menu.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        const image = await api.native('capture');
        fs.writeFileSync(path.join(profile.directory, 'menu-' + locale + '-' + width + '.png'), Buffer.from(image.data, 'base64'));
        await api.native('workbench-action', {action:'select-close', control:'run'});
      }
    }

    expect((await api.native('delete-session', {sessionId:removed.sessionId})).ok).toBe(true);
    const assertDeleted = async () => {
      await expect.poll(projected).not.toContain(sessionKey(removed.sessionId));
      await expect.poll(projected).toContain(sessionKey(retained.sessionId));
    };
    await api.native('workbench-action', {action:'refresh'});
    await assertDeleted();
    const reloaded = page.waitForEvent('domcontentloaded');
    await api.native('reload-ui');
    await reloaded;
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout:120000});
    await expect.poll(projected, {timeout:30000}).toContain(sessionKey(retained.sessionId));
    await navigate();
    await assertDeleted();
    const checkpoint = path.join(profile.directory,'dsh-home/chipgo-update-drafts.json');
    const text = 'Retained draft after desktop update';
    fs.writeFileSync(checkpoint, JSON.stringify({
      version, entries:[['dsh.conversation.'+retained.sessionId,{text,references:[]}]],
    }), {mode:0o600});
    api.close();
    api = null;
    await app.close();
    app = null;
    await open();
    await expect.poll(() => fs.existsSync(checkpoint)).toBe(false);
    await expect.poll(projected, {timeout:30000}).toContain(sessionKey(retained.sessionId));
    await api.native('navigate', {panel:'chat', sessionId:retained.sessionId});
    expect((await api.native('conversation-action', {action:'draft-state'})).value.text).toBe(text);
    await navigate();
    await assertDeleted();
    expect(errors).toEqual([]);
    succeeded = true;
  } finally {
    api?.close();
    if (app) await app.close();
    profile.finish(testInfo, succeeded);
    if (succeeded) fs.rmSync(project, {recursive: true, force: true});
  }
});
