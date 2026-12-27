// Real official DSH host + EDA client plugin, isolated profile, no model requests.
//
// Workbench regression: boot the official shell, verify the six workbench
// tabs and their page panels, the evidence-derived status/KPI hooks, a real spec
// file write through the mocked native directory picker, the design-input listing
// for that project, pageerror-free rendering, and no horizontal overflow in the
// compact window. Real-app screenshots + a JSON facts file are written to
// desktop/evidence/.
//
// The profile lives in a temporary directory (isolated EDA_STUDIO_TEST_DATA); the
// repo checkout is only used as EDA_WORKSPACE for read-only projection reads.
// Nothing here talks to a model or runs an EDA job.
const {test, expect, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const desktop = path.resolve(__dirname, '..');
const root = path.resolve(desktop, '..');
const {version} = require('../package.json');
const evidenceDir = path.join(desktop, 'evidence');
const TAB_IDS = ['overview', 'issues', 'flow', 'ppa', 'spec', 'history'];

/** Reset every scroll container so evidence screenshots show the page top. */
async function resetScroll(page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const element of document.querySelectorAll('[data-eda-workbench], .eda-workbench, main, [role="tabpanel"]')) {
      try {
        element.scrollTop = 0;
        element.scrollLeft = 0;
      } catch {}
    }
  });
}

async function shot(page, name) {
  await resetScroll(page);
  await page.waitForTimeout(120);
  const file = path.join(evidenceDir, `workbench-${version}-${name}.png`);
  await page.screenshot({path: file});
  return file;
}

test('workbench: 6 tabs, general settings, spec studio real write, design inputs, compact overflow', async () => {
  test.setTimeout(300000);
  fs.mkdirSync(evidenceDir, {recursive: true});
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-workbench-'));
  const project = path.join(data, 'mac-probe');
  fs.mkdirSync(project, {recursive: true});
  const rtlFile = path.join(project, 'probe_top.v');
  fs.writeFileSync(rtlFile, [
    '// synthetic regression fixture for the workbench spec (not a real design)',
    'module probe_top(input clk, input rst_n, output reg q);',
    '  always @(posedge clk) q <= rst_n ? ~q : 1\'b0;',
    'endmodule',
  ].join('\n') + '\n');
  const specFile = path.join(project, 'eda-spec.json');
  // The repo checkout must never be a save target during this run; remember whether a
  // stray file already existed so the assertion stays scoped to what this run writes.
  const repoSpecFile = path.join(root, 'eda-spec.json');
  const repoSpecBackup = path.join(root, 'eda-spec.prev.json');
  const repoSpecExistedBefore = fs.existsSync(repoSpecFile);
  const repoBackupExistedBefore = fs.existsSync(repoSpecBackup);

  const env = {...process.env, EDA_WORKSPACE: root, EDA_STUDIO_TEST_DATA: data};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    ...(process.env.EDA_TEST_EXE ? {executablePath: process.env.EDA_TEST_EXE, args: []} : {args: [path.join(desktop, 'dsh-shell/main.cjs')]}),
    env,
    cwd: desktop,
    timeout: 180000,
  });
  try {
    const page = await app.firstWindow({timeout: 180000});
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });

    // The mocked native directory picker: the spec studio must never save into the
    // repository checkout, so every picker call returns the isolated temp project.
    await app.evaluate(({ipcMain}, projectDir) => {
      ipcMain.removeHandler('eda-desktop:pick-directory');
      ipcMain.handle('eda-desktop:pick-directory', () => ({paths: [projectDir], cancelled: false}));
    }, project);

    await require('./helpers/surfaces.cjs').openWorkbench(page,data);
    const workbench = page.locator('[data-eda-workbench]');
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 150000});
    await expect(page.locator('[data-eda-settings-launcher]')).toHaveCount(1);
    // Trajectory export has one canonical workbench entry; duplicate toolbar
    // actions were removed from the compact layout.
    await expect(workbench.locator('[data-eda-export-trajectory="button"]')).toHaveCount(1);
    await app.evaluate(({BrowserWindow}) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setContentSize(1440, 940);
    });
    await page.waitForTimeout(400);

    // Fresh profiles may show the upstream preview notice over the workbench.
    await require('./helpers/dismiss-onboarding.cjs')(page, data, {locale:'zh'});

    // ---- 1. All six tabs exist and each page panel becomes visible on click. ----
    await expect(page.locator('[data-eda-tab]')).toHaveCount(6);
    for (const id of TAB_IDS) {
      await expect(page.locator(`[data-eda-tab="${id}"]`)).toBeVisible();
    }
    // Hidden tabpanels stay mounted, so every page element exists exactly once; only
    // the selected one is visible and only it carries aria-selected=true.
    for (const id of TAB_IDS) {
      await expect(page.locator(`#eda-page-${id}`)).toHaveCount(1);
    }
    const tabShots = {};
    for (const id of TAB_IDS) {
      await page.locator(`[data-eda-tab="${id}"]`).click();
      await expect(page.locator(`#eda-page-${id}`)).toBeVisible();
      await expect(page.locator(`[data-eda-tab="${id}"]`)).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('[data-eda-tab][aria-selected="true"]')).toHaveCount(1);
      for (const other of TAB_IDS) {
        if (other === id) continue;
        await expect(page.locator(`#eda-page-${other}`)).toBeHidden();
      }
      tabShots[id] = await shot(page, `${id}-1440x940`);
      // Same-row modules share top/bottom edges; every page fits its column.
      const layout = await page.locator(`#eda-page-${id}`).evaluate(panel => {
        const grids = [...panel.querySelectorAll('.eda-grid')];
        const mismatches = [];
        for (const grid of grids) {
          const cards = [...grid.children].filter(child => child.classList.contains('eda-card')).map(child => child.getBoundingClientRect());
          for (let i=1;i<cards.length;i++) if (Math.abs(cards[i].top-cards[i-1].top)<2 && Math.abs(cards[i].bottom-cards[i-1].bottom)>2) mismatches.push('unequal row edges');
        }
        return {mismatches, overflow: panel.scrollWidth > panel.clientWidth + 2};
      });
      expect(layout).toEqual({mismatches: [], overflow: false});
    }

    // ---- 2. Evidence-derived status/KPI hooks and page-specific hooks. ----
    await page.locator('[data-eda-tab="overview"]').click();
    await expect(page.locator('#eda-page-overview')).toBeVisible();
    await expect(page.locator('[data-eda-decision]')).toBeVisible();
    const navigation = page.locator('[data-eda-workbench-scope]');
    await expect(navigation).toBeVisible();
    await expect(navigation.locator('[data-eda-select]')).toHaveCount(2);
    await expect(navigation.locator('[data-eda-select="page"]')).toBeHidden();
    await expect(navigation.locator('[data-eda-select="run"]')).toBeVisible();
    // Empty projects show onboarding instead of six unknown metric tiles.
    // Populated metrics are exercised by beta-workbench.spec.js.
    await expect(page.locator('[data-eda-metrics]')).toHaveCount(0);
    await expect(page.locator('[data-eda-kpi]')).toHaveCount(0);
    await expect(page.locator('[data-eda-stage]')).toHaveCount(0);
    await expect(page.locator('[data-eda-mode-card]')).toHaveCount(0);
    await expect(page.locator('[data-eda-environment-check]')).toHaveCount(1);
    // KPI marker uniqueness: the same evidence tiles must not be duplicated now that
    // hidden tabpanels stay mounted.

    await page.locator('[data-eda-tab="flow"]').click();
    await expect(page.locator('[data-eda-flow]')).toBeVisible();
    await expect(page.locator('[data-eda-flow-stage]')).toHaveCount(0);
    await expect(page.locator('[data-eda-flow]')).toBeVisible();
    await expect(page.locator('[data-eda-flow]')).toHaveAttribute('data-eda-flow-state','unknown');
    await expect(page.locator('[data-eda-log-tail], [data-eda-log-tail-status]')).toHaveCount(1);

    await page.locator('[data-eda-tab="ppa"]').click();
    await expect(page.locator('[data-eda-opt-attempt]')).toHaveCount(0);
    await expect(page.locator('#eda-page-ppa')).toContainText(/先建立设计基线|Create a design baseline/);

    await page.locator('[data-eda-tab="overview"]').click();
    // An empty project keeps task creation prominent; result cards appear once a run exists.
    await expect(page.locator('[data-eda-impl-checks]')).toHaveCount(0);
    await expect(page.locator('[data-eda-workbench-implementation]')).toHaveCount(0);
    await expect(page.locator('[data-eda-workbench-artifacts]')).toHaveCount(0);
    await expect(page.locator('[data-eda-workbench-evidence]')).toHaveCount(0);

    await page.locator('[data-eda-tab="history"]').click();
    await expect(page.locator('#eda-page-history [data-eda-workbench-runs]')).toHaveCount(0);
    await expect(page.locator('#eda-page-history [data-eda-environment-check]')).toBeVisible();

    await expect(page.locator('[data-eda-tab="settings"]')).toHaveCount(0);
    await expect(page.locator('[data-eda-settings]')).toHaveCount(0);
    await page.locator('[data-eda-settings-launcher]').click();
    await page.getByRole('dialog').getByRole('button', {name: '通用设置', exact: true}).click();
    await expect(page.locator('[data-eda-settings]')).toBeVisible();
    await expect(page.locator('[data-eda-settings]')).toHaveCount(1);
    await expect(page.locator('[data-eda-settings-open="directory"]')).toBeVisible();
    await expect(page.locator('[data-eda-settings] input')).toHaveCount(0);
    await shot(page, 'settings-1440x940');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // ---- 3. Spec studio: redirect to the temp project, then save a real file. ----
    await page.locator('[data-eda-tab="spec"]').click();
    await expect(page.locator('#eda-page-spec')).toBeVisible();
    await page.locator('[data-eda-spec-action="choose-directory"]').first().click();
    await expect(page.locator('[data-eda-spec-studio]')).toBeVisible({timeout: 30000});
    // The picker must have redirected the studio to the isolated project before any
    // write happens: the repo checkout is never a save target in this spec.
    await expect(page.locator('[data-eda-spec-studio]')).toContainText(project);
    const designInputs = page.locator('[data-eda-design-inputs]');
    await expect(designInputs).toBeVisible({timeout: 30000});
    await expect(designInputs).toHaveAttribute('data-eda-design-inputs-status', 'ok');
    await expect(designInputs).toContainText('probe_top.v');
    // A background projection refresh must not replace the explicitly picked directory.
    const api = await require('./helpers/native-api.cjs')(data);
    try { await api.native('workbench-action',{action:'refresh'}); } finally { api.close(); }
    await expect(workbench).toHaveAttribute('data-eda-workbench-status', 'ready', {timeout: 30000});
    await expect(designInputs).toHaveAttribute('data-eda-design-inputs-status', 'ok');
    await expect(designInputs).toContainText('probe_top.v');
    await expect(designInputs.locator('code.eda-path').first()).toHaveAttribute('title', project);
    const designInputRows = await designInputs.locator('li').count();
    expect(designInputRows).toBeGreaterThanOrEqual(1);
    const designInputEntries = await designInputs.locator('li').allInnerTexts();
    const designInputCwd = await designInputs.locator('code.eda-path').first().getAttribute('title');
    const specStudioShot = await shot(page, 'spec-studio-1440x940');
    await expect(page.locator('[data-eda-spec-field="top"]')).toBeVisible();
    await expect(page.locator('[data-eda-spec-field="functionalSpec"]')).toBeVisible();
    await page.locator('[data-eda-spec-field="top"]').fill('probe_top');
    await page.locator('[data-eda-spec-field="periodNs"]').fill('5');
    await page.locator('[data-eda-spec-field="functionalSpec"]').fill(
      'SPEC-REGRESSION: 合成回归输入，仅用于验证规格式样写入与界面展示，不代表真实设计。',
    );
    await page.locator('[data-eda-spec-field="interfaceSpec"]').fill('clk / rst_n / q');
    await page.locator('[data-eda-spec-field="sources"]').fill('probe_top.v');
    await page.locator('[data-eda-spec-action="save"]').click();
    const savedNote = page.getByText(/^(已保存|Saved) /);
    await expect(savedNote).toBeVisible({timeout: 30000});
    await expect(savedNote).toContainText(project);
    await expect.poll(() => fs.existsSync(specFile), {timeout: 15000}).toBe(true);
    const specSavedShot = await shot(page, 'spec-saved-1440x940');
    const specDocument = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    expect(specDocument.schema).toBe(1);
    expect(specDocument.kind).toBe('agentic-eda-design-spec');
    expect(specDocument.top).toBe('probe_top');
    expect(specDocument.periodNs).toBe(5);
    expect(specDocument.clock).toBe('clk');
    expect(String(specDocument.functionalSpec)).toContain('SPEC-REGRESSION');
    expect(typeof specDocument.createdAt).toBe('string');
    expect(typeof specDocument.updatedAt).toBe('string');
    // The repo checkout must not receive a spec file during this run.
    expect(fs.existsSync(repoSpecFile)).toBe(repoSpecExistedBefore);
    expect(fs.existsSync(repoSpecBackup)).toBe(repoBackupExistedBefore);

    // ---- 4. Design inputs hook is a single card for the studio. ----
    // The .v listing itself is asserted before the write (section 3) because a
    // save-triggered workbench refresh reloads the session projection; this keeps the
    // regression focused on the listing contract rather than on refresh timing.
    await expect(page.locator('[data-eda-design-inputs]')).toHaveCount(1);
    await shot(page, 'design-inputs-1440x940');

    // ---- 5. Compact window: no horizontal overflow in the workbench column. ----
    await page.locator('[data-eda-tab="overview"]').click();
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 780));
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(() => {
      const workbenchElement = document.querySelector('[data-eda-workbench]');
      const workbenchMetrics = workbenchElement
        ? {scrollWidth: workbenchElement.scrollWidth, clientWidth: workbenchElement.clientWidth}
        : null;
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        viewportScrollWidth: document.documentElement.scrollWidth,
        workbench: workbenchMetrics,
        workbenchFits: workbenchMetrics ? workbenchMetrics.scrollWidth <= workbenchMetrics.clientWidth + 2 : false,
      };
    });
    expect(overflow.workbenchFits).toBe(true);
    expect(overflow.viewportScrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 2);
    const compactShot = await shot(page, 'overview-1000x780');

    // ---- 6. No uncaught renderer errors during the whole flow. ----
    expect(pageErrors).toEqual([]);

    // ---- 7. Facts file for the evidence archive. ----
    const appFacts = await app.evaluate(({app: electronApp}) => ({
      name: electronApp.getName(),
      version: electronApp.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    }));
    const tabsFact = await page.evaluate(ids => {
      const facts = {};
      for (const id of ids) {
        const button = document.querySelector(`[data-eda-tab="${id}"]`);
        const panel = document.querySelector(`#eda-page-${id}`);
        facts[id] = {
          tab: Boolean(button),
          ariaSelectedHook: button ? button.getAttribute('aria-selected') : null,
          page: Boolean(panel),
        };
      }
      return facts;
    }, TAB_IDS);
    const specBytes = fs.statSync(specFile).size;
    const facts = {
      generatedBy: path.relative(root, __filename).split(path.sep).join('/'),
      fixture: false,
      note: 'Real DSH shell boot with an isolated EDA_STUDIO_TEST_DATA profile; no model or EDA job requests. The spec file under test is written into a temporary project directory, never the repository checkout.',
      release: version,
      app: appFacts,
      profile: data,
      project,
      tabs: tabsFact,
      hooks: {
        decision: await page.locator('[data-eda-decision]').count(),
        kpis: await page.locator('[data-eda-kpi]').count(),
        kpiSetup: await page.locator('[data-eda-kpi="setup"]').count(),
        stages: await page.locator('[data-eda-stage]').count(),
        implChecks: await page.locator('[data-eda-impl-checks]').count(),
        pagePanels: await page.locator('[id^="eda-page-"]').count(),
        kpiSetupTag: await page.locator('[data-eda-kpi="setup"]').count() ? await page.locator('[data-eda-kpi="setup"]').evaluate(element => element.tagName) : null,
        kpiPeriodTag: await page.locator('[data-eda-kpi="period"]').count() ? await page.locator('[data-eda-kpi="period"]').evaluate(element => element.tagName) : null,
      },
      spec: {
        path: specFile,
        bytes: specBytes,
        schema: specDocument.schema,
        kind: specDocument.kind,
        top: specDocument.top,
        clock: specDocument.clock,
        periodNs: specDocument.periodNs,
        functionalSpec: specDocument.functionalSpec,
        createdAt: specDocument.createdAt,
        updatedAt: specDocument.updatedAt,
      },
      designInputs: {
        status: 'ok',
        entries: designInputRows,
        cwd: designInputCwd,
        listing: designInputEntries,
        expectedFile: rtlFile,
      },
      compactLayout: overflow,
      repoCheckout: {
        specFile: repoSpecFile,
        existedBefore: repoSpecExistedBefore,
        existsAfter: fs.existsSync(repoSpecFile),
        backupExistedBefore: repoBackupExistedBefore,
        backupExistsAfter: fs.existsSync(repoSpecBackup),
      },
      pageErrors,
      consoleErrors,
      screenshots: [...Object.values(tabShots), specStudioShot, specSavedShot, compactShot],
    };
    const factsFile = path.join(evidenceDir, `workbench-${version}-facts.json`);
    fs.writeFileSync(factsFile, JSON.stringify(facts, null, 2) + '\n');
    console.log(`Workbench ${version} evidence:`, evidenceDir);
  } finally {
    await app.close();
  }
});
