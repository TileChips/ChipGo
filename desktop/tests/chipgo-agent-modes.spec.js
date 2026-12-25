const {expect, test, _electron: electron} = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const connect = require('./helpers/native-api.cjs');

const desktop = path.resolve(__dirname, '..');
const expected = ['standard', 'chipgo-frontend', 'chipgo-backend', 'chipgo-closure'];

test('ChipGO modes replace the retired presets and enforce their Host policies', async () => {
  test.setTimeout(120000);
  const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chipgo-modes-'));
  const project = fs.mkdtempSync(path.join(data, 'design-'));
  fs.writeFileSync(path.join(project, 'counter.v'), 'module counter; endmodule\n');
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({useProjectKey:false}));
  const env = {...process.env, EDA_WORKSPACE:path.dirname(desktop), EDA_STUDIO_TEST_DATA:data, EDA_STUDIO_AUTO_LANDING:'1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const start = () => electron.launch({args:[path.join(desktop, 'dsh-shell/main.cjs')],cwd:desktop,env});
  let app = await start();
  let api;
  try {
    const page = await app.firstWindow();
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api = await connect(data);
    const native = async (method,args={}) => {
      const result = await api.native(method,args);
      return result.value ?? result;
    };
    const call = async (endpoint,args={}) => {
      const result = await api.request('/v1/ui/call',{endpoint,args});
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.value;
    };
    await native('model-setup',{action:'dismiss'});
    await native('dismiss-dialog');
    const roster = await call('agentPresets/list');
    expect(roster.presets.map(row => row.id)).toEqual(expected);
    expect(roster.presets.filter(row => row.isDefault).map(row => row.id)).toEqual(['standard']);
    expect(roster.presets.filter(row => row.broken !== undefined)).toEqual([]);

    for (const [locale,width,zoomFactor,colorScheme,names] of [
      ['zh',1440,1,'light',['标准模式','前端设计','后端实现','优化收敛']],
      ['en',1000,1.25,'dark',['Standard mode','Front-end Design','Back-end Implementation','Optimization & Closure']],
    ]) {
      await native('set-locale',{locale});
      await native('set-window',{width,height:860,zoomFactor});
      await native('set-appearance',{theme:'glacier',colorScheme});
      await native('settings-open',{section:'agent-presets'});
      const cards = page.locator('[data-agent-preset-id]');
      await expect(cards).toHaveCount(4);
      for (const [index,name] of names.entries()) {
        await expect(cards.nth(index)).toHaveAttribute('data-agent-preset-id',expected[index]);
        await expect(cards.nth(index).locator('.rtSEdW_cardName')).toHaveText(name);
      }
      await expect(cards.first().locator('button[aria-pressed]')).toHaveAttribute('aria-pressed','true');
      await expect(cards.first().locator('.rtSEdW_cardId')).toBeHidden();
      const shot = await api.native('capture');
      fs.writeFileSync(path.join(data,`agent-modes-${locale}.png`),Buffer.from(shot.data,'base64'));
      const geometry=await cards.evaluateAll(nodes=>nodes.map(node=>({id:node.dataset.agentPresetId,width:node.clientWidth,content:node.scrollWidth})));
      expect(geometry.every(node=>node.content<=node.width+1),JSON.stringify(geometry)).toBe(true);
      await native('dismiss-dialog');
    }

    const {workspace} = await call('workspace/create',{request:{path:project}});
    const make = async mode => call('session/create',{request:{
      workspaceId:workspace.workspaceId, ...(mode ? {agentPreset:mode} : {}),
    }});
    const standard=await make();
    expect(standard.agentPreset).toBe('standard');
    expect((await make('ptc')).agentPreset).toBe('standard');
    const sessions = {standard:standard.sessionId};
    for (const mode of expected.slice(1)) {
      const created = await make(mode);
      expect(created.agentPreset).toBe(mode);
      sessions[mode] = created.sessionId;
    }
    await native('navigate',{panel:'chat',sessionId:sessions['chipgo-frontend']});
    await expect(page.locator('.wSkVaW_root[data-phase="hero"] button[title="Choose the agent preset for your new task"]'))
      .toHaveText('Front-end Design');
    const tool = async (mode,name,args) => {
      const {id} = await api.request(`/v1/sessions/${sessions[mode]}/tools`,{name,arguments:args});
      expect(id).toBeTruthy();
      let result;
      await expect.poll(async () => {
        result=await api.request(`/v1/operations/${id}`);
        return ['succeeded','failed','cancelled','interrupted'].includes(result.status);
      }).toBe(true);
      return JSON.stringify(result);
    };
    expect(await tool('chipgo-frontend','eda_begin',{design:{}})).toContain('CHIPGO_MODE_FRONTEND');
    expect(await tool('chipgo-backend','eda_begin',{design:{}})).toContain('TASK_CONFIRMATION_REQUIRED');
    expect(await tool('chipgo-closure','eda_restart',{design:{}})).toContain('CHIPGO_MODE_FROZEN_BASELINE');
    expect(await tool('chipgo-frontend','project_list',{})).toContain('counter.v');
    expect(await tool('standard','project_prepare',{intent:'backend'})).toContain('PROJECT_PREFLIGHT_REQUIRED');
    expect(await tool('chipgo-backend','project_prepare',{})).toContain('PROJECT_PREFLIGHT_REQUIRED');
    expect(await tool('chipgo-frontend','project_prepare',{})).toContain('workFolder');

    // The first direct API call after restarting must rebind the saved mode.
    api.close();
    api = null;
    await app.close();
    app = await start();
    const restored = await app.firstWindow();
    await expect(restored.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:90000});
    api = await connect(data);
    expect(await tool('standard','project_prepare',{})).toContain('PROJECT_PREFLIGHT_REQUIRED');
    expect(await tool('chipgo-frontend','eda_begin',{design:{}})).toContain('CHIPGO_MODE_FRONTEND');
    expect(await tool('chipgo-closure','eda_restart',{design:{}})).toContain('CHIPGO_MODE_FROZEN_BASELINE');
    console.log('ChipGO modes screenshots:',data);
    expect((await native('workbench-health')).ok).toBe(true);
  } finally {
    api?.close();
    await app.close();
  }
});
