'use strict';
const {sessionIdentity} = require('../../../plugins/dsh/shared/session-id.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {readConnection, fetchLocalApi} = require('../api-connection.cjs');
const {readFileWithin} = require('../../../engine/runner/file-bytes.cjs');

function registerWorkbench({
  handle,
  apiDiscoveryFile,
  localWorkbenchSummary,
  log,
  ownedOptimizationAttempt,
  pathInside,
  uiText,
  workbenchEvidenceRoots,
  workbenchTarget,
  workbenchWorkspace,
}) {
  handle('eda-desktop:read-workbench-summary', async (_event, incoming = {}) =>
    localWorkbenchSummary(
      incoming?.sessionId,
      incoming?.cwd,
      incoming?.detailRunId,
      incoming?.progressOnly,
    ),
  );
  handle('eda-desktop:restore-workbench-session', async (_event, incoming = {}) => {
    const sourceWorkspace = workbenchEvidenceRoots().find(
      (root) => root === path.resolve(incoming.sourceWorkspace || ''),
    );
    if (!sourceWorkspace) throw Error('Source must be a registered EDA workspace');
    const {restoreWorkbenchSession} = require('../restore-workbench-session.cjs');
    return restoreWorkbenchSession({...incoming, sourceWorkspace, workspace: workbenchWorkspace()});
  });
  handle('eda-desktop:compare-runs', async (_event, incoming = {}) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate('compare-runs', incoming);
    const summary = await localWorkbenchSummary(incoming.sessionId, incoming.cwd);
    if (!summary.ok) return summary;
    const rows = summary.summary?.rows || [];
    const normalize = sessionIdentity;
    const find = (id) =>
      rows.find(
        (row) => row.id === id && normalize(row.sessionId) === normalize(incoming.sessionId),
      );
    const baseline = find(incoming.baselineRunId),
      candidate = find(incoming.candidateRunId);
    if (!baseline || !candidate) throw Error('Both runs must belong to the selected session');
    const {compareRuns} = await import('../../../plugins/dsh/workbench/desktop.mjs');
    const comparison = compareRuns(baseline, candidate, incoming);
    if (
      !comparison.baseline ||
      !comparison.candidate ||
      (baseline.id === candidate.id && comparison.baseline.n === comparison.candidate.n)
    )
      throw Error('Select two distinct attempts');
    return {ok: true, baselineRunId: baseline.id, candidateRunId: candidate.id, comparison};
  });
  handle('eda-desktop:optimization-stage', async (_event, incoming = {}) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate(
      'optimization-stage',
      incoming,
    );
    const {root, folder} = await ownedOptimizationAttempt(incoming);
    const {optimizationStageFiles, optimizationStageDirectories, optimizationCommands} =
      await require('../../../plugins/dsh/agent/desktop.cjs').evidence();
    const files = optimizationStageFiles(root, folder, incoming.stage);
    return {
      ok: true,
      files,
      directories: optimizationStageDirectories(root, folder, incoming.stage),
      commands: optimizationCommands(root, files.find((file) => file.kind === 'command')?.path),
    };
  });
  handle('eda-desktop:optimization-plan', async (_event, incoming = {}) => {
    require('../../../plugins/dsh/shared/desktop-contract.cjs').validate(
      'optimization-plan',
      incoming,
    );
    const {root, workspace} = await ownedOptimizationAttempt(incoming);
    const {
      optimizationSessionDir,
      optimizationCatalog,
      previewOptimization,
      saveOptimizationRequest,
    } = await require('../../../plugins/dsh/agent/desktop.cjs').planning();
    const sessionDir = optimizationSessionDir(workspace, incoming.sessionId);
    const scope = {...incoming, root, workspace, sessionDir};
    if (incoming.action === 'catalog') {
      const {availability, parameters, mode} = optimizationCatalog(scope);
      return {ok: true, availability, parameters, mode};
    }
    if (path.relative(fs.realpathSync(workspace), fs.realpathSync(workbenchWorkspace())))
      throw Error(uiText('历史工作区仅可查看', 'Archived workspaces are read-only'));
    const direct = incoming.action === 'run' || incoming.direct === true;
    const reason =
      incoming.reason?.trim() ||
      (direct ? uiText('手动调整实现参数', 'Manual implementation parameter experiment') : '');
    const plan =
      incoming.action === 'status'
        ? null
        : previewOptimization(scope, incoming.changes, reason, {
            direct,
            startStage: incoming.startStage,
          });
    if (incoming.action === 'preview') return {ok: true, plan};
    if (plan && (plan.revision !== incoming.revision || !plan.reason))
      throw Error(uiText('请重新预览优化方案', 'Refresh the optimization preview'));
    const discovery = apiDiscoveryFile();
    if (!discovery) throw Error(uiText('Host 未就绪', 'Host is not ready'));
    const selected = readConnection(discovery);
    const operator = fs
      .readFileSync(path.join(path.dirname(discovery), 'operator-token'), 'utf8')
      .trim();
    const headers = {'X-EDA-Operator-Token': operator, 'Content-Type': 'application/json'};
    if (incoming.action === 'status') {
      if (!/^[a-f0-9]{64}$/.test(incoming.operationId || '')) throw Error('Invalid operation ID');
      const response = await fetchLocalApi(selected, `/v1/operations/${incoming.operationId}`, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      const operation = await response.json();
      const normalize = sessionIdentity;
      if (
        !response.ok ||
        normalize(operation.sessionId) !== normalize(incoming.sessionId) ||
        operation.tool !== 'eda_apply_optimization'
      )
        throw Error(
          uiText('找不到此会话的重跑操作', 'Restart operation was not found in this conversation'),
        );
      const result = operation.result?.value;
      return {
        ok: true,
        status: operation.status,
        runId: result?.runId ?? null,
        passed: result?.passed ?? null,
        error:
          operation.error?.message ??
          (result?.blocked ? (result.failure_category ?? result.reason) : null),
      };
    }
    const requestId = saveOptimizationRequest(sessionDir, plan);
    if (incoming.action === 'run') {
      const response = await fetchLocalApi(
        selected,
        `/v1/sessions/${encodeURIComponent(incoming.sessionId)}/tools`,
        {
          method: 'POST',
          headers: {...headers, 'Idempotency-Key': requestId},
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            name: 'eda_apply_optimization',
            arguments: {request_id: requestId, direct: true},
          }),
        },
      );
      const operation = await response.json();
      if (!response.ok || !operation.id)
        throw Error(
          operation.error?.message || uiText('无法启动重跑', 'Restart could not be started'),
        );
      return {ok: true, operationId: operation.id, requestId};
    }
    const text = `Approved optimization request ${requestId}. Read the structured parameters with eda_optimization_request, then use eda_apply_optimization to apply the approved plan. Preserve the acceptance contract and follow the normal stage reviews.`;
    const response = await fetchLocalApi(selected, '/v1/ui/call', {
      method: 'POST',
      headers: {...headers, 'Idempotency-Key': requestId},
      body: JSON.stringify({
        endpoint: 'session/prompt',
        args: {
          request: {
            sessionId: incoming.sessionId,
            requestId,
            mode: 'queue',
            content: [{type: 'text', text}],
          },
        },
      }),
      signal: AbortSignal.timeout(12000),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true)
      throw Error(
        result.error?.message ||
          uiText('优化请求提交失败', 'Optimization request could not be submitted'),
      );
    return {ok: true, submitted: true, requestId};
  });
  handle('eda-desktop:workbench-health', async () => {
    try {
      const file = apiDiscoveryFile();
      if (!file) return {ok: false, checkedAt: new Date().toISOString()};
      const selected = readConnection(file);
      const result = await fetchLocalApi(selected, '/v1/health', {
        signal: AbortSignal.timeout(1500),
      });
      return {ok: result.ok, checkedAt: new Date().toISOString()};
    } catch {
      return {ok: false, checkedAt: new Date().toISOString()};
    }
  });
  handle('eda-desktop:stop-workbench-run', async (_event, incoming = {}) => {
    const summary = await localWorkbenchSummary(incoming.sessionId, incoming.cwd);
    const identity = sessionIdentity;
    const row = summary.summary?.rows?.find(
      (row) =>
        row.id === incoming.runId && identity(row.sessionId) === identity(incoming.sessionId),
    );
    if (!row || row.source !== 'dsh-durable' || !/^run-[A-Za-z0-9-]{1,80}$/.test(row.id))
      throw Error(
        uiText(
          '运行不属于所选会话或不支持直接停止',
          'Run is not owned by this session or does not support direct stop',
        ),
      );
    const dir = workbenchTarget(
      {path: path.join(summary.workspace, row.sessionStateDir, 'runs', row.id)},
      {allowDirectory: true},
    ).target;
    const {cancelRun} = await require('../../../plugins/dsh/agent/desktop.cjs').runs();
    const result = await cancelRun(
      {
        workspace: summary.workspace,
        runDir: (id) => {
          if (id !== row.id) throw Error('Invalid run');
          return dir;
        },
        log,
      },
      row.id,
      {source: _event?.sender ? 'user' : 'external-api'},
    );
    return {ok: true, run: result};
  });
  handle('eda-desktop:read-workbench-file', async (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming);
    if (incoming.reportWindow && typeof incoming.reportWindow === 'object') {
      const value = await require('../../../plugins/dsh/shared/report-window.cjs').readReportWindow(
        target,
        incoming.reportWindow,
      );
      return {ok: true, value};
    }
    if (incoming.preview !== undefined && typeof incoming.preview !== 'boolean')
      throw Error('preview must be boolean');
    if (incoming.preview === true) {
      if (incoming.offset !== undefined && incoming.offset !== 1)
        throw Error('Preview starts at the beginning of the file');
      const value = require('../../../plugins/dsh/shared/text-preview.cjs').readTextPreview(target);
      return {ok: true, value: {...value, absolutePath: target}};
    }
    const maxBytes = 2 * 1024 * 1024;
    const raw = readFileWithin(target, maxBytes);
    if (!raw)
      throw Object.assign(
        Error(uiText('工作台文件超过读取上限', 'Workbench file exceeds the read limit')),
        {code: 'workbench-file-too-large'},
      );
    const offset = Math.max(1, Number.isInteger(incoming.offset) ? incoming.offset : 1);
    const limit = Math.min(
      4000,
      Math.max(1, Number.isInteger(incoming.limit) ? incoming.limit : 4000),
    );
    const lines = raw.toString('utf8').split(/\r?\n/);
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    return {
      ok: true,
      value: {
        text: selected.join('\n'),
        eof: offset - 1 + selected.length >= lines.length,
        absolutePath: target,
      },
    };
  });
  handle('eda-desktop:list-workbench-files', (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming, {allowDirectory: true});
    if (incoming.scopeRoot) {
      const {target: root} = workbenchTarget({path: incoming.scopeRoot}, {allowDirectory: true});
      if (target !== root && !pathInside(target, root))
        throw Error(uiText('目录不属于当前运行', 'Folder is outside the current run'));
    }
    const offset =
      incoming.scopeRoot && Number.isSafeInteger(incoming.offset) && incoming.offset >= 0
        ? incoming.offset
        : 0;
    const listing = fs
      .readdirSync(target, {withFileTypes: true})
      .filter((entry) => !incoming.scopeRoot || entry.isFile() || entry.isDirectory());
    if (incoming.scopeRoot)
      listing.sort(
        (a, b) =>
          Number(b.isDirectory()) - Number(a.isDirectory()) ||
          a.name.localeCompare(b.name, undefined, {numeric: true}),
      );
    const entries = listing.slice(offset, offset + 500).map((entry) => {
      const child = path.join(target, entry.name);
      let size = null;
      try {
        size = entry.isFile() ? fs.statSync(child).size : null;
      } catch {}
      return {name: entry.name, type: entry.isDirectory() ? 'directory' : 'file', size};
    });
    return {
      ok: true,
      value: {
        entries,
        absolutePath: target,
        ...(incoming.scopeRoot
          ? {nextOffset: offset + 500 < listing.length ? offset + 500 : null}
          : {}),
      },
    };
  });
  handle('eda-desktop:read-workbench-bytes', async (_event, incoming = {}) => {
    const {target} = workbenchTarget(incoming);
    if (
      incoming.scopeRoot &&
      !pathInside(
        target,
        workbenchTarget({path: incoming.scopeRoot}, {allowDirectory: true}).target,
      )
    )
      throw Error(uiText('文件超出运行证据目录', 'File is outside the run evidence directory'));
    if (incoming.layoutOffset !== undefined) {
      const value = await require('../layout-bytes.cjs').readLayoutSlice(
        target,
        incoming.layoutOffset,
      );
      return {ok: true, value};
    }
    const raw = readFileWithin(target, 16 * 1024 * 1024);
    if (!raw)
      throw Object.assign(
        Error(
          uiText('工作台二进制文件超过读取上限', 'Workbench binary file exceeds the read limit'),
        ),
        {code: 'workbench-file-too-large'},
      );
    return {
      ok: true,
      value: {
        data: incoming.binary === true ? new Uint8Array(raw) : raw.toString('base64'),
        bytes: raw.length,
        absolutePath: target,
      },
    };
  });
}

module.exports = {registerWorkbench};
