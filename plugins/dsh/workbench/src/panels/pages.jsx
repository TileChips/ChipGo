import React from 'react';
import {ExecutionSwimlane} from '../execution-swimlane.jsx';
import {absolutePath} from '../runs.js';
import {finite, fmt, fmtDate} from '../format.mjs';
import {EnvironmentCheckCard} from '../environment-check.jsx';
import {SshArtifacts} from '../ssh-artifacts.jsx';
import {ManualLibraryCard} from '../manual-library.jsx';
import {lz} from '../i18n.js';
import {EngineeringPanel, PhysicalLocations, DecisionMemory} from '../engineering.jsx';
import {ConstraintChecks, ConstraintView} from '../constraint-view.jsx';
import {Optimization} from '../optimization.jsx';
import {IconFile, IconPackage} from '../icons.jsx';
import {Card} from './card.jsx';
import {FlowConsole, ViolationCenter} from './flow.jsx';
import {SpecStudio} from './specification.jsx';
import * as optionalBridge from '../bridge.js';

const {errorMessage, openPath} = optionalBridge;

/** Inline safe bytes label for compact report rows. */
function fmtBytesInline(bytes) {
  if (!finite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${fmt(bytes / 1024, 1)} KB`;
  return `${fmt(bytes / 1048576, 1)} MB`;
}

export function IssuesPage({
  pageIntro,
  issueFocus,
  run,
  issues,
  launchMission,
  handleStatusAction,
  openReport,
  openRunDir,
  locateFromIssue,
  layoutInspection,
  tab,
}) {
  return (
    <div className="eda-page">
      {pageIntro('issues', 'Violations')}
      <ViolationCenter
        focus={issueFocus}
        run={run}
        issues={issues}
        onRepair={() => launchMission('repair')}
        onAcceptance={() => handleStatusAction('delivery')}
        onOpenReport={openReport}
        onOpenRunDir={openRunDir}
        onLocate={locateFromIssue}
      />
      {run && <EngineeringPanel run={run} onOpenReport={openReport} mode="diagnostics" />}
      <ConstraintChecks
        id="constraints:issues"
        checks={run?.engineering?.constraintChecks}
        onOpenReport={openReport}
      />
      <PhysicalLocations
        run={run}
        onOpenReport={openReport}
        onLocate={locateFromIssue}
        inspection={layoutInspection}
        active={tab === 'issues'}
      />
      <div className="eda-stack">
        <Card title={lz('产物与报告', 'Artifacts and reports')} icon={IconFile}>
          {Array.isArray(run?.reportFiles) && run.reportFiles.length > 0 ? (
            <ul tabIndex={0} className="eda-file-list" data-eda-report-files>
              {run.reportFiles.map((reportFile) => (
                <li key={reportFile.relPath} className="eda-file-row">
                  <span className="eda-file-icon">
                    <IconPackage size={13} />
                  </span>
                  <button
                    type="button"
                    className="eda-file-name"
                    title={reportFile.relPath}
                    onClick={() => void openReport(reportFile.relPath, reportFile.name)}
                  >
                    {reportFile.relPath}
                  </button>
                  <span className="eda-file-meta">{fmtBytesInline(reportFile.bytes)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="eda-empty">
              <strong>{lz('没有可浏览的报告', 'No reports to browse')}</strong>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

export function FlowPage({
  pageIntro,
  run,
  logTail,
  openRunDir,
  openReport,
  controlFlow,
  setNote,
  stopPending,
  cancelFlowStop,
  setStopPending,
  effectiveSessionId,
  sessionCwd,
  refresh,
  openExecutionEvent,
  openExecutionReport,
  openExecutionCall,
  sshArtifactActions,
  memory,
}) {
  return (
    <div className="eda-page">
      {pageIntro('flow', 'Flow console')}
      <FlowConsole
        run={run}
        logTail={logTail}
        onOpenRunDir={openRunDir}
        onOpenLog={logTail.path ? () => openReport(logTail.path) : null}
        onOpenLogLine={(line) => openReport(logTail.path, undefined, undefined, undefined, line)}
        onControl={(action) =>
          void controlFlow(action).catch((error) =>
            setNote({kind: 'error', text: errorMessage(error)}),
          )
        }
      >
        {stopPending && (
          <div className="eda-card" role="alert">
            <p>
              {lz(
                '停止所选运行？会保留会话、产物和历史记录。',
                'Stop the selected run? Conversation history, artifacts and logs will be kept.',
              )}
            </p>
            <div className="eda-row">
              <button autoFocus className="eda-btn" onClick={cancelFlowStop}>
                {lz('返回', 'Back')}
              </button>
              <button
                className="eda-btn eda-btn-primary eda-danger-action"
                onClick={async () => {
                  setStopPending(false);
                  setNote({
                    kind: 'info',
                    text: lz(
                      '正在请求停止，请等待真实终态…',
                      'Requesting stop; waiting for the actual terminal state…',
                    ),
                  });
                  const result = await optionalBridge.stopWorkbenchRun({
                    sessionId: effectiveSessionId,
                    cwd: sessionCwd,
                    runId: run.id,
                  });
                  setNote({
                    kind: result.ok ? 'info' : 'error',
                    text: result.ok
                      ? `${lz('运行状态：', 'Run state: ')}${result.run?.status || result.run?.state || 'unknown'}`
                      : result.message || result.error?.message || lz('停止失败', 'Stop failed'),
                  });
                  refresh();
                }}
              >
                {lz('确认停止此运行', 'Confirm stop for this run')}
              </button>
            </div>
          </div>
        )}
        {run && (
          <ExecutionSwimlane
            key={run.id}
            run={run}
            onEvent={openExecutionEvent}
            onOpenReport={openExecutionReport}
            onCall={openExecutionCall}
          />
        )}
      </FlowConsole>
      {run?.sshEvidence && run.sessionId && (
        <SshArtifacts
          key={run.id}
          runId={run.id}
          sessionId={run.sessionId}
          actions={sshArtifactActions}
        />
      )}
      {memory.records?.length > 0 && (
        <DecisionMemory memory={memory} run={run} onOpenReport={openReport} />
      )}
    </div>
  );
}

export function SpecPage({
  pageIntro,
  sessionCwd,
  effectiveSessionId,
  spec,
  task,
  designInputs,
  prepareSpecTask,
  refresh,
  run,
  specActions,
  readArtifactFile,
}) {
  return (
    <div className="eda-page">
      {pageIntro('spec', 'Specification studio')}
      <SpecStudio
        cwd={sessionCwd}
        key={sessionCwd}
        sessionId={effectiveSessionId}
        spec={spec}
        task={task}
        designInputs={designInputs}
        onPrepareTask={prepareSpecTask}
        onRefresh={refresh}
        constraints={(inputs, current) => (
          <ConstraintView
            run={current ? run : null}
            designInputs={inputs}
            readArtifactFile={current ? readArtifactFile : null}
          />
        )}
        actions={specActions}
      />
    </div>
  );
}

export function ConfigurationPage({
  pageIntro,
  effectiveSessionId,
  tab,
  prepare,
  sessionCwd,
  workspace,
  environmentActions,
  manualActions,
  showSidebarFile,
  closeSidebarFile,
  run,
  openReport,
  enabledPanels,
  bootstrap,
  runs,
}) {
  return (
    <div className="eda-page">
      {pageIntro('history', 'Configuration')}
      <div className="eda-grid eda-grid-2 eda-configuration-grid">
        <EnvironmentCheckCard
          key={effectiveSessionId || 'local'}
          sessionId={effectiveSessionId}
          active={tab === 'history'}
          prepare={(prompt) => prepare({cwd: sessionCwd || workspace, sessionId: null, prompt})}
          actions={environmentActions}
        />
        <ManualLibraryCard
          active={tab === 'history'}
          actions={manualActions}
          onOpen={showSidebarFile}
          onClose={closeSidebarFile}
        />
      </div>
      {run && <EngineeringPanel run={run} onOpenReport={openReport} />}
      {enabledPanels.includes('run-details') && (
        <Card title={lz('详细信息', 'Details')} icon={IconFile} data-eda-run-sources>
          <dl className="eda-defs">
            <div>
              <dt>{lz('EDA 目录', 'EDA directory')}</dt>
              <dd className="is-mono">{workspace || '—'}</dd>
            </div>
            <div>
              <dt>{lz('设计目录', 'Design directory')}</dt>
              <dd className="is-mono">{sessionCwd || lz('未选择', 'not selected')}</dd>
            </div>
            <div>
              <dt>{lz('运行 ID', 'Run ID')}</dt>
              <dd className="is-mono">{run?.id || '—'}</dd>
            </div>
            <div>
              <dt>{lz('会话 ID', 'Conversation ID')}</dt>
              <dd className="is-mono">{effectiveSessionId || '—'}</dd>
            </div>
            <div>
              <dt>{lz('软件版本', 'App version')}</dt>
              <dd>{bootstrap.version || '—'}</dd>
            </div>
            <div>
              <dt>{lz('数据更新时间', 'Data updated')}</dt>
              <dd>{fmtDate(runs.readModel?.updatedAt)}</dd>
            </div>
          </dl>
        </Card>
      )}
    </div>
  );
}

export function PpaPage({
  pageIntro,
  run,
  launchMission,
  effectiveSessionId,
  sessionRuns,
  task,
  spec,
  tab,
  sessionCwd,
  comparisonBaseline,
  optimizationActions,
  openReport,
  workspace,
}) {
  return (
    <div className="eda-page">
      {pageIntro('ppa', 'PPA / QoR optimization')}
      {!run ? (
        <div className="eda-empty">
          <strong>{lz('先建立设计基线', 'Create a design baseline first')}</strong>
          <button className="eda-btn eda-btn-primary" onClick={() => launchMission('rtl')}>
            {lz('建立基线', 'Create baseline')}
          </button>
        </div>
      ) : (
        <>
          <Optimization
            key={effectiveSessionId}
            run={run}
            runs={sessionRuns}
            task={task}
            spec={spec.spec}
            active={tab === 'ppa'}
            scope={{sessionId: effectiveSessionId, cwd: sessionCwd}}
            baselineRunId={comparisonBaseline}
            actions={optimizationActions}
            onOpen={async (row, source) => {
              const reportRun = sessionRuns.find((item) => item.id === row.runId);
              if (!reportRun)
                throw Error(
                  lz('运行不属于当前会话', 'Run does not belong to the current conversation'),
                );
              return openReport(source.path, undefined, reportRun, source.field);
            }}
            onOpenDirectory={(row, relative) => {
              const reportRun = sessionRuns.find((item) => item.id === row.runId);
              if (
                !reportRun?.evidenceDir ||
                /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(relative)
              )
                throw Error(
                  lz('目录不属于当前会话', 'Directory does not belong to the current conversation'),
                );
              return openPath(absolutePath(workspace, `${reportRun.evidenceDir}/${relative}`));
            }}
          />
        </>
      )}
    </div>
  );
}
