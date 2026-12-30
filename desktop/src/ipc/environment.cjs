'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {readConnection, fetchLocalApi, postLocalApiJson} = require('../api-connection.cjs');
const profile = require('../profile.cjs');

function registerEnvironment({
  handle,
  log,
  state,
  apiDiscoveryFile,
  app,
  appVersion,
  dialog,
  manuals,
  uiText,
}) {
  handle('eda-desktop:file-review', async (_event, incoming = {}) => {
    if (
      !/^[A-Za-z0-9_-]{1,120}$/.test(incoming.sessionId ?? '') ||
      !['inspect', 'accept', 'reject'].includes(incoming.operation)
    )
      throw Error('Invalid file review request');
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('Host 未就绪', 'Host is not ready'));
    const selected = readConnection(discovery);
    const route = `/v1/sessions/${encodeURIComponent(incoming.sessionId)}/file-review`;
    const response = await fetchLocalApi(selected, route, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        'X-EDA-Operator-Token': fs
          .readFileSync(path.join(path.dirname(discovery), 'operator-token'), 'utf8')
          .trim(),
      },
      body: JSON.stringify(incoming),
    });
    const result = await response.json();
    if (result.error?.code === 'SESSION_ACTIVE')
      throw Error(
        uiText(
          '请等当前对话和 EDA 运行结束后再审阅修改',
          'Wait for the conversation and EDA run to finish before reviewing changes',
        ),
      );
    if (!response.ok)
      throw Error(
        result.error?.message ?? uiText('无法读取文件审阅', 'File review is unavailable'),
      );
    return {ok: true, value: result};
  });
  handle('eda-desktop:tool-catalog', async (_event, sessionId) => {
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('后台服务未就绪', 'The backend service is not ready'));
    return require('../tool-catalog.cjs').readToolCatalog(discovery, sessionId);
  });
  handle('eda-desktop:manual-library', async (_event, args) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate('manual-library', args);
    if (args.action === 'import-pdf') {
      const worker = path.join(profile.pluginRoot(app), 'manual-pdf-worker.mjs');
      const pages = await require('../manual-pdf.cjs').extractPdf(args.encoded, worker);
      return manuals.add({name: args.name, pages}, Buffer.from(args.encoded, 'base64'));
    }
    return manuals[args.action](args);
  });
  handle('eda-desktop:ssh-evidence', async (_event, incoming = {}) => {
    try {
      return await fetchSshEvidence(incoming);
    } catch (error) {
      if (incoming?.action === 'checkpoint-view') {
        const {layoutOutcome} = require('./files.cjs');
        const {error: reason} = layoutOutcome(null, error, '', 'checkpoint-view');
        log?.('render-layout ssh ok=false ' + JSON.stringify({
          runId: incoming.runId, attempt: incoming.attempt, stage: incoming.stage, error: reason,
        }));
      }
      throw error;
    }
  });
  async function fetchSshEvidence(incoming) {
    const contract = require('../../../plugins/dsh/shared/desktop-contract.cjs');
    contract.validate('ssh-evidence', incoming);
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('后台服务未就绪', 'The backend service is not ready'));
    const selected = readConnection(discovery);
    const response = await postLocalApiJson(selected, '/v1/ui/ssh-evidence', {
      signal: AbortSignal.timeout(
        incoming.action === 'download'
          ? contract.sshEvidenceTimeoutMs + 10000
          : incoming.action === 'checkpoint-view'
            ? contract.sshLayoutTimeoutMs + 10000
            : 150000,
      ),
      body: JSON.stringify(incoming),
      headers: {
        'Content-Type': 'application/json',
        'X-EDA-Operator-Token': fs
          .readFileSync(path.join(path.dirname(discovery), 'operator-token'), 'utf8')
          .trim(),
      },
    });
    const result = response.value;
    if (!response.ok)
      throw Error(
        result.error?.message || uiText('无法读取远端证据', 'SSH evidence is unavailable'),
      );
    return {ok: true, ...result};
  }
  handle('eda-desktop:execution-target', async (_event, incoming = {}) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate(
      'execution-target',
      incoming,
    );
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('后台服务未就绪', 'The backend service is not ready'));
    const selected = readConnection(discovery);
    const read = incoming.action === 'read';
    const response = await fetchLocalApi(selected, '/v1/ui/execution-target', {
      method: read ? 'GET' : 'POST',
      signal: AbortSignal.timeout(read ? 10000 : 360000),
      headers: {
        'Content-Type': 'application/json',
        'X-EDA-Operator-Token': fs
          .readFileSync(path.join(path.dirname(discovery), 'operator-token'), 'utf8')
          .trim(),
      },
      ...(read ? {} : {body: JSON.stringify(incoming)}),
    });
    const value = await response.json();
    if (!response.ok)
      throw Error(
        value.error?.message || uiText('无法读取执行位置', 'Execution location is unavailable'),
      );
    return {ok: true, ...value};
  });
  handle('eda-desktop:environment-check', async (event, incoming = {}) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate(
      'environment-check',
      incoming,
    );
    const discovery = apiDiscoveryFile();
    const unavailable = () => ({
      ok: false,
      code: 'local-api-unavailable',
      message: uiText(
        '后台服务未就绪。服务恢复后可重新运行自检。',
        'The local service is unavailable. Run the environment check again once it is ready.',
      ),
    });
    let selected, operatorToken;
    try {
      if (!discovery) return unavailable();
      selected = readConnection(discovery);
      operatorToken = fs
        .readFileSync(path.join(path.dirname(discovery), 'operator-token'), 'utf8')
        .trim();
    } catch {
      return unavailable();
    }
    const url = new URL('/v1/ui/environment-check', selected.url);
    if (incoming.sessionId) url.searchParams.set('sessionId', incoming.sessionId);
    const run = incoming.action === 'run';
    // The Host chooses the local or SSH target and waits for Docker only
    // where needed. Do not charge first-time installation to the check.
    let response;
    try {
      response = await fetchLocalApi(selected, url, {
        method: run ? 'POST' : 'GET',
        timeoutMs: run ? require('../runtime/runtime-gate.cjs').runtimeWaitMs + 10000 : 10000,
        headers: {'X-EDA-Operator-Token': operatorToken},
      });
    } catch (error) {
      if (error?.name === 'TimeoutError')
        return {
          ok: false,
          code: 'environment-check-timeout',
          message: uiText('环境自检超时。', 'The environment check timed out.'),
        };
      return unavailable();
    }
    const value = await response.json();
    if (!response.ok)
      throw Error(
        value.error?.message || uiText('无法读取环境自检', 'Environment check is unavailable'),
      );
    const report = value.report ? {...value.report, appVersion: appVersion()} : null;
    if (incoming.action !== 'export') return {ok: true, report};
    if (!report) throw Error(uiText('请先运行自检', 'Run the environment check first'));
    const content = JSON.stringify(report, null, 2) + '\n';
    const name = `ChipGO-environment-${report.checkedAt.slice(0, 10)}.json`;
    if (event.api) return {ok: true, name, content, bytes: Buffer.byteLength(content)};
    const save = await dialog.showSaveDialog(state.win, {
      title: uiText('导出环境自检报告', 'Export environment check report'),
      defaultPath: path.join(app.getPath('documents'), name),
      filters: [{name: 'JSON', extensions: ['json']}],
    });
    if (save.canceled || !save.filePath) return {ok: true, cancelled: true};
    await fs.promises.writeFile(save.filePath, content, 'utf8');
    return {ok: true, path: save.filePath, bytes: Buffer.byteLength(content)};
  });
}

module.exports = {registerEnvironment};
