const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const desktop = path.resolve(__dirname, '..');

test('source window supports keyboard navigation across workspaces, views and menus', async () => {
  test.setTimeout(120000);
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-keyboard-'));
  const project = path.join(profile, 'keyboard-project');
  const secondProject = path.join(profile, 'second-project');
  fs.writeFileSync(path.join(profile,'settings.json'),JSON.stringify({useProjectKey:false}));
  fs.mkdirSync(project);
  fs.mkdirSync(secondProject);
  fs.writeFileSync(path.join(project, 'demo.v'), 'module demo; endmodule\n');
  const env = {...process.env, EDA_STUDIO_TEST_DATA: profile, EDA_WORKSPACE: path.dirname(desktop), EDA_STUDIO_AUTO_LANDING: '1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({args: [path.join(desktop, 'dsh-shell/main.cjs')], cwd: desktop, env});
  try {
    const page = await app.firstWindow();
    const dir = path.join(profile, 'dsh-home/eda-agent-api');
    const discovery = path.join(dir, 'connection.json');
    await expect.poll(() => fs.existsSync(discovery), {timeout: 60000}).toBe(true);
    const connection = JSON.parse(fs.readFileSync(discovery, 'utf8'));
    const headers = {Authorization: `Bearer ${fs.readFileSync(connection.tokenFile, 'utf8').trim()}`,
      'X-EDA-Operator-Token': fs.readFileSync(path.join(dir, 'operator-token'), 'utf8').trim(), 'Content-Type': 'application/json'};
    const request = async (route, body) => {
      const response = await fetch(new URL(route, connection.url), {method: body ? 'POST' : 'GET',
        headers: {...headers, 'Idempotency-Key': randomUUID()}, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000)});
      const reply = await response.json();
      expect(response.ok, reply?.error?.message).toBe(true);
      return reply;
    };
    const native = async (method, args = {}) => {
      const started = await request('/v1/ui/desktop', {method, arguments: args});
      let job;
      await expect.poll(async () => {
        job = await request(started.poll);
        return ['succeeded', 'failed', 'interrupted'].includes(job.status);
      }).toBe(true);
      expect(job.status, job.error?.message).toBe('succeeded');
      return job.result.value ?? job.result;
    };
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 60000});
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const created = await request('/v1/ui/call', {endpoint: 'workspace/create', args: {request: {path: project}}});
    const workspaceId = created.value.workspace.workspaceId;
    const createdSession = await request('/v1/ui/call', {endpoint: 'session/create', args: {request: {workspaceId}}});
    expect(createdSession.ok,JSON.stringify(createdSession.error)).toBe(true);
    const {sessionId} = createdSession.value;
    await request('/v1/ui/call', {endpoint: 'session/rename', args: {request: {sessionId, title: 'Keyboard test session'}}});

    const sidebar = page.locator('.pI_x6G_sidebarCol');
    const workbench = page.locator('[data-eda-workbench-scroll]');
    await native('navigate', {panel: 'workbench', sessionId});
    await native('set-locale', {locale: 'en'});
    await native('set-window', {focus: true});
    await native('dismiss-dialog');
    await expect(workbench).toBeVisible();
    await workbench.focus();
    await expect(workbench).toBeFocused();
    await page.keyboard.press('F6');
    await expect(sidebar.locator(':focus')).toHaveCount(1);
    await page.keyboard.press('F6');
    await expect(page.locator('.eda-wb-header :focus')).toHaveCount(1);
    await page.keyboard.press('F6');
    await expect(workbench).toBeFocused();

    const workspace = sidebar.locator(`[data-row-key="workspace:${workspaceId}"]`);
    await workspace.focus();
    const expanded = await workspace.getAttribute('aria-expanded');
    await page.keyboard.press(expanded === 'false' ? 'ArrowRight' : 'ArrowLeft');
    await expect(workspace).toHaveAttribute('aria-expanded', expanded === 'false' ? 'true' : 'false');
    await expect(workspace.locator('.YDXeBa_rowActions')).toBeVisible();
    // The example remains the next workspace after the newly created project collapses.
    if (await workspace.getAttribute('aria-expanded')==='true') await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowDown');
    await expect(sidebar.getByRole('treeitem',{name:/^PicoRV32/})).toBeFocused();
    const another = await request('/v1/ui/call', {endpoint: 'workspace/create', args: {request: {path: secondProject}}});
    const secondId = another.value.workspace.workspaceId;
    const second = sidebar.locator(`[data-row-key="workspace:${secondId}"]`);
    await expect(second).toBeVisible();
    const folderOrder = () => sidebar.locator('[draggable="true"][data-row-key^="workspace:"]').evaluateAll(rows => rows.map(row => row.dataset.rowKey));
    const initialOrder = await folderOrder();
    const oldIndex = initialOrder.indexOf(`workspace:${secondId}`);
    const direction = oldIndex > 0 ? -1 : 1;
    await second.focus();
    await page.keyboard.press(`Alt+Shift+Arrow${direction < 0 ? 'Up' : 'Down'}`);
    await expect.poll(async () => (await folderOrder()).indexOf(`workspace:${secondId}`)).toBe(oldIndex + direction);

    const viewTabs = page.locator('.eda-surface-tabs');
    const workbenchTab = viewTabs.getByRole('tab', {name: 'Workbench', exact: true});
    const trajectoryTab = viewTabs.getByRole('tab', {name: 'Trajectory'});
    await workbenchTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(trajectoryTab).toBeFocused();
    await expect(workbenchTab).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(viewTabs.getByRole('tab', {name: 'Chat'})).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(trajectoryTab).toBeFocused();
    await page.keyboard.press('End');
    await expect(workbenchTab).toBeFocused();
    await page.keyboard.press('Space');
    await expect(workbenchTab).toHaveAttribute('aria-selected', 'true');
    await expect(workbenchTab).toBeFocused();

    const exportButton = page.getByRole('button', {name: 'Export trajectory'});
    await exportButton.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-eda-export-dialog]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(exportButton).toBeFocused();

    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+Shift+Digit1`);
    await expect.poll(async () => (await native('view-state')).view).toBe('chat');
    await page.keyboard.press(`${mod}+Shift+Digit3`);
    await expect(workbench).toBeVisible();
    await native('navigate',{panel:'workbench',sessionId,tab:'spec'});
    const input = page.getByRole('button', {name: 'demo.v'});
    await input.focus();
    await page.keyboard.press('Enter');
    const code = page.getByRole('region', {name: 'File contents'});
    await expect(code).toBeVisible();
    for (let i = 0; i < 8 && !await code.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Tab');
    await expect(code).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await native('set-locale', {locale: 'zh'});
    await expect(viewTabs).toHaveAccessibleName('切换视图');
    const resizer = page.getByRole('separator', {name: '调整左侧栏宽度'});
    await resizer.focus();
    const old = Number(await resizer.getAttribute('aria-valuenow'));
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => Number(await resizer.getAttribute('aria-valuenow'))).toBeGreaterThan(old);
    const target = path.join(profile, 'keyboard-focus.png');
    await native('set-window', {focus: true});
    await native('dismiss-dialog');
    const screenshot = await native('capture');
    fs.writeFileSync(target, Buffer.from(screenshot.data, 'base64'));
    console.log(target);
  } finally {
    await app.close();
  }
});
