// Evidence panels for the ChipGO workbench.
//
// Every panel renders projected host evidence (run rows, reports, preflight,
// spec file) and native actions. Nothing here fabricates a metric or an
// acceptance result: missing evidence is rendered as "未评估 / 未知".
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Button, Input, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {useViewOption} from './view-options.js';
import {panelCatalog} from './module-choice.mjs';
import {ColumnLabel, EvidenceEmpty, RunStatusSurface, StageLedger, SectionHeading, TableRegion} from './surfaces.jsx';
import {DetailButton} from './details.jsx';
import {TimingPathDetail} from './timing-details.jsx';
import {RoutingConvergence} from './routing-convergence.jsx';
import {endpointLabel, issueCategories, markerIssueLocation, prioritizedTimingPaths, timingIssueEvidence} from './physical-locations.mjs';
import {absolutePath} from './runs.js';
import {DesignInputCode} from './design-input-code.jsx';
import {DEFAULT_PDK, PDK_PLATFORMS, platformId} from '../../../../engine/runner/platforms.mjs';
import {tr, lz} from './i18n.js';
import {
  acceptanceDetailsMissing,
  flowPresentation,
  remoteStatusUnconfirmed,
  designInputKindLabel,
  finite,
  fmt,
  fmtMetric,
  metricUnit,
  fmtBytes,
  fmtDate,
  fmtDuration,
  fmtNs,
  fmtRelativeTime,
  overviewAcceptanceChecks,
  issueGroupLabel,
  physicalViolationCount,
  requirementSummary,
  stageStates,
  violationCountLabel,
} from './format.mjs';
import {
  baseName,
  chooseStorageDir,
  desktopBridge,
  detectEdaWorkspace,
  errorMessage,
  getStorageInfo,
  joinPath,
  layoutWindow,
  loadSettings,
  openPath,
  pickDirectory,
  pickFiles,
  resolveSpecSources,
  relaunchApp,
  restartHost,
  revealPath,
  saveSettings,
  setStorageDir,
  writeSpec,
} from './bridge.js';
import * as optionalBridge from './bridge.js';
import {LayoutViewport, layoutSourceLabel, useLayoutPreview} from './layout-surface.jsx';
import {WorkbenchSelect} from './workbench-select.jsx';
import {ReportReader, previewWindow, reportSeverity} from './report-reader.jsx';
import {
  IconActivity,
  IconAlert,
  IconArrowRight,
  IconClose,
  IconExpand,
  IconFile,
  IconFlow,
  IconFolder,
  IconLayers,
  IconMore,
  IconPackage,
  IconRefresh,
  IconSave,
  IconBolt,
  IconSpec,
  IconWarning,
} from './icons.jsx';

/** Small shared async action note. */
function useActionNote() {
  const [note, setNote] = useState(null);
  const run = useCallback(async (task, doneText) => {
    try {
      await task();
      setNote({kind: 'done', text: doneText || tr('wbpanel.action.done', 'Done')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
    setTimeout(() => setNote(null), 6000);
  }, []);
  return [note, setNote, run];
}

function Note({note}) {
  if (!note) return null;
  return <p className={note.kind === 'error' ? 'eda-alert' : 'eda-hint'} role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>;
}

/** Card shell shared by all evidence panels. */
export function Card({title, icon: Icon, extra, legend, note, children, className = '', level = 'h2', ...rest}) {
  return (
    <section className={`eda-card ${className}`} {...rest}>
      {(title || extra) && <SectionHeading title={title} icon={Icon} extra={extra} legend={legend} level={level}/>}
      {children}
      {note && <p className="eda-card-note">{note}</p>}
    </section>
  );
}

/** Frozen task requirement summary. */
export function AcceptanceRail({run}) {
  const gates=overviewAcceptanceChecks(run);
  const missing=acceptanceDetailsMissing(gates);
  const labels={functional:lz('功能回归','Function'),timing:lz('典型角时序','Typical-corner timing'),physical:lz('物理检查','Physical checks'),complete:lz('流程完整性','Completeness'),acceptance:lz('独立验收','Acceptance')};
  const status=state=>state==='pass' ? tr('wbpanel.status.pass','Pass') : state==='fail' ? tr('wbpanel.status.fail','Fail') : state==='waived' ? tr('wbpanel.gate.waived','Waived') : tr('wbpanel.status.unknown','Not evaluated');
  const basis={functional:lz('冻结测试台与功能回归','Frozen testbench and functional regression'),timing:lz('已记录的 Setup / Hold','Recorded setup and hold checks'),physical:lz('已记录的物理检查报告','Recorded physical check reports'),complete:lz('RTL → GDSII 必要阶段与产物','Required RTL → GDSII stages and artifacts'),acceptance:lz('独立验证器结论','Independent verifier verdict')};
  const rows=gates.map(gate=>({id:gate.id,results:gate.results,label:gate.id==='timing' && run?.flowCorners?.length?gate.label:labels[gate.id]||gate.label,state:gate.state,status:gate.statusLabel||(missing && gate.state==='unknown'?lz('明细未记录','Detail not recorded'):status(gate.state)),detail:gate.detail||basis[gate.id]||gate.label,attributes:{'data-eda-gate':gate.id,'data-eda-gate-state':gate.state}}));
  return <>
    <StageLedger rows={rows} acceptance data-eda-impl-checks data-eda-acceptance-rail/>
    {gates.some(gate=>gate.external) && <details><summary>{lz('适用条件与豁免','Conditions and waivers')}</summary>
      {gates.filter(gate=>gate.external).map(gate=><article className="eda-location-row" key={gate.id}><strong>{gate.label}</strong><p>{gate.detail}</p>{gate.evidence?.map(file=><code key={file}>{file}</code>)}{gate.missingEvidence?.length>0 && <p className="eda-alert">{tr('wbpanel.gate.missingEvidence','Missing evidence: ')}{gate.missingEvidence.join(', ')}</p>}</article>)}
    </details>}
  </>;
}

/** Design input files discovered by the native bridge. */
function InputFilePreview({entry, cwd, sessionId}) {
  const [preview, setPreview] = useState(null);
  const load = async () => {
    setPreview({status:'loading'});
    try {
      const result = await optionalBridge.readDesignInput(cwd, entry.relPath, sessionId);
      if (!result.ok) throw Error(result.message);
      const preview = result.value;
      const readWindow = async options => {
        const response = await optionalBridge.readDesignInput(cwd, entry.relPath, sessionId, options);
        if (!response.ok) throw Error(response.message);
        if (options.mode) return response.value;
        return response.value.rows ? response.value : previewWindow(response.value, options);
      };
      const review=async (request={})=>{
        const response=await optionalBridge.reviewDesignInput({sessionId,file:entry.relPath,absolutePath:preview.absolutePath,
          operation:request.operation??'inspect',changeId:request.changeId,hunkId:request.hunkId,includeText:request.includeText});
        if(!response.ok)throw Error(response.message??lz('文件审阅不可用','File review is unavailable'));
        return response.value;
      };
      setPreview({status:'ok', ...preview, readWindow, review});
    } catch (error) { setPreview({status:'error', error:errorMessage(error)}); }
  };
  const draft=entry.origin==='session-draft';
  const filePath=preview?.absolutePath ?? (draft ? null : joinPath(cwd,entry.relPath));
  return <DetailButton id={`input:spec:${entry.relPath}`} title={entry.relPath} className="eda-file-name eda-input-preview-trigger" trigger={draft ? <>{entry.name} <span className="eda-meta-pill">{lz('会话草稿','Session draft')}</span></> : entry.name} onOpen={() => void load()}
    footerActions={<button type="button" className="eda-btn eda-btn-outline" disabled={!filePath} onClick={() => void revealPath(filePath)}>{lz('定位文件','Reveal file')}</button>}
    sidebarPreview={preview?.status==='ok' ? {...preview,path:entry.relPath,kind:'code'} : null}>
    <p className="eda-input-preview-path">{filePath ?? entry.relPath}</p>
    {preview?.status==='loading' && <p role="status">{lz('正在读取…','Reading…')}</p>}
    {preview?.status==='error' && <p role="alert">{preview.error}</p>}
    {preview?.status==='ok' && <><DesignInputCode text={preview.text} fileName={entry.relPath} emptyLabel={lz('（空文件）','(empty file)')}/>{preview.truncated && <p>{lz('已截取预览','Preview truncated')}</p>}</>}
  </DetailButton>;
}

function DesignInputsPanel({designInputs, onRefresh}) {
  const entries = designInputs?.status === 'ok' && Array.isArray(designInputs.entries) ? designInputs.entries : [];
  const cwd = designInputs?.cwd || '';
  return (
    <div className="eda-stack eda-design-inputs" data-eda-design-inputs data-eda-design-inputs-status={designInputs?.status || 'unknown'}>
      <div className="eda-row">
        <span className="eda-hint">{tr('wbpanel.field.projectDir', 'Project dir')}</span>
        <code className="eda-path" title={cwd}>{cwd ? baseName(cwd) : tr('wbpanel.unknown.unbound', 'Not bound')}</code>
      </div>
      {designInputs?.status === 'unsupported' && <p className="eda-hint">{tr('wbpanel.inputs.noBridge', 'The project file service is not ready. The file list is temporarily unavailable.')}</p>}
      {designInputs?.status === 'error' && <p className="eda-alert">{tr('wbpanel.error.readFailedFiles', 'Cannot read project files: ')}{designInputs.error || tr('wbpanel.unknown.error', 'Unknown error')}</p>}
      {designInputs?.status === 'ok' && entries.length === 0 && (
        <div className="eda-empty"><strong>{tr('wbpanel.inputs.empty', 'No recognizable design inputs')}</strong></div>
      )}
      {entries.length > 0 && (
        <ul tabIndex={0} className="eda-file-list">
          {entries.map(entry => (
            <li key={entry.relPath} className="eda-file-row">
              <span className="eda-file-icon"><IconFile size={13} /></span>
              <InputFilePreview key={`${cwd}/${entry.relPath}/${entry.origin??'project'}`} entry={entry} cwd={cwd} sessionId={designInputs.sessionId}/>
              <span className="eda-pill eda-pill-muted">{designInputKindLabel(entry.kind)}</span>
              {['declared','missing'].includes(entry.participation) && <span className={`eda-pill ${entry.participation==='missing'?'eda-pill-bad':'eda-pill-muted'}`}>{entry.participation==='declared' ? lz('清单引用','Filelist reference') : lz('缺失依赖','Missing dependency')}</span>}
              <span className="eda-file-meta">{fmtBytes(entry.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="eda-row">
        <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" disabled={!cwd} onClick={onRefresh}>
          <IconRefresh size={13} />{tr('wbpanel.action.rescan', 'Rescan')}
        </button>
      </div>
    </div>
  );
}

/** Ordered execution stages and their sealed checkpoint reuse. */
export function StageRail({run, onOpenStage}) {
  const stages = stageStates(run);
  const stateLabel=state=>({done:lz('已完成','Complete'),active:lz('进行中','Running'),blocked:lz('等待条件','Waiting'),failed:lz('未通过','Failed'),todo:lz('待执行','Pending'),unknown:lz('未记录','Not recorded')})[state]||lz('待核对','To review');
  return <StageLedger breathing={run?.live === true && !run.stale} rows={stages.map(stage=>{
    const directoryKey = stage.key === 'signoff' ? 'verify' : stage.key;
    return {
      id:stage.key, label:stage.label, state:stage.state,
      status:stage.reused?lz('已复用','Reused'):stage.statusLabel||stateLabel(stage.state),
      detail:stage.description, progress:run?.stageProgress?.[stage.key],
      open:onOpenStage && run?.stageDirectories?.[directoryKey] ? ()=>onOpenStage(directoryKey) : null,
      attributes:{'data-eda-stage':stage.key,'data-eda-stage-state':stage.state},
    };
  })} data-eda-pipeline/>;
}

/** Flow console: stage timeline, activity and the newest log tail. */
export function FlowConsole({run, logTail, onOpenRunDir, onOpenLog, onOpenLogLine, onControl, children}) {
  const actions = Array.isArray(run?.actions) ? run.actions.slice(-14).reverse() : [];
  const logText = logTail?.status === 'ok' && typeof logTail.text === 'string' ? logTail.text : '';
  const convergence = run?.logTail?.path === logTail?.path ? run?.logTail?.convergence : null;
  const status=flowPresentation(run);
  const stages=stageStates(run);
  const stageLabel=key=>stages.find(stage=>stage.key===key)?.label || {
    input: lz('输入核对','Input review'),
    failure: lz('故障诊断','Failure review'),
  }[key] || key;
  const actionLabels={
    review: lz('审阅','Review'), advance: lz('推进','Advance'), verify: lz('验收','Verify'),
    restart: lz('恢复','Restore'), begin: lz('创建运行','Create run'), power: lz('功耗','Power'),
    state: lz('查询状态','Read state'), repair_options: lz('修复建议','Repair suggestions'),
    route_probe: lz('布线探针','Route probe'),
  };
  const sourceLabels={
    model: lz('模型','Model'), operator: lz('操作人','Operator'),
    'external-api': lz('外部 API','External API'), 'rule-controller': lz('执行器','Executor'),
  };
  const activityNote=run?.lifecycleNote || run?.lastError;
  return (
    <div className="eda-stack" data-eda-flow data-eda-flow-state={status.state}>
      {remoteStatusUnconfirmed(run) && (
        <RunStatusSurface role="status" tone={status.tone} title={status.title} detail={status.detail}/>
      )}
      {children}
      {run?.modelDecision && <Card title={lz('阶段决策','Stage decision')} icon={IconFlow} data-eda-stage-decision>
        <p className="eda-hint eda-flow-decision-source">{[
          run.modelDecision.source==='external-api' ? lz('来源：外部 API','Source: external API') : lz('来源：模型','Source: model'),
          run.modelDecision.source==='external-api' ? run.modelDecision.review_request_id : run.modelDecision.model_step,
          stageLabel(run.modelDecision.phase),
        ].filter(Boolean).join(lz('，', ', '))}</p>
        <p style={{overflowWrap:'anywhere'}}>{run.modelDecision.decision?.reason}</p>
        <details><summary>{lz('查看审阅依据','View review evidence')}</summary>
          <p style={{overflowWrap:'anywhere'}}>{run.modelDecision.findings}</p>
          {(run.modelDecision.evidence||[]).map(row=><p key={row.path} className="eda-path" style={{overflowWrap:'anywhere'}}>{row.path}{row.sha256 && <> ({row.sha256})</>}</p>)}
        </details>
      </Card>}
      <div className="eda-grid eda-grid-2 eda-flow-evidence">
        <Card title={tr('wbpanel.flow.activity', 'Run activity')} icon={IconActivity}>
          {activityNote && <p className="eda-hint eda-flow-activity-note" data-eda-lifecycle-note>{activityNote}</p>}
          {actions.length === 0 ? (
            <div className="eda-empty"><strong>{tr('wbpanel.activity.none', 'No actions recorded')}</strong></div>
          ) : (
            <ul className="eda-activity" data-eda-activity>
              {actions.map((action, index) => (
                <li key={`${action.at}-${index}`} className={`eda-activity-item${action.ok === false ? ' is-failed' : ''}`}>
                  <span className="eda-activity-time" title={fmtDate(action.at)}>{fmtRelativeTime(action.at)}</span>
                  <span className="eda-activity-name" title={action.error || action.modelStep || ''}>{[
                    actionLabels[action.action] || action.action,
                    stageLabel(action.stage),
                    action.source && (sourceLabels[action.source] || lz('来源未记录','Source unrecorded')),
                  ].filter(Boolean).join(lz('，', ', '))}</span>
                  <span className="eda-activity-status">{action.ok === false ? tr('wbpanel.status.failed', 'Failed') : finite(action.seconds) ? fmtDuration(action.seconds) : tr('wbpanel.action.done', 'Done')}</span>
                </li>
              ))}
            </ul>
          )}
          {run && onControl && status.action!=='none' && <div className="eda-row eda-flow-actions">
            <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-flow-next={status.action}
              onClick={()=>onControl(status.action)}>{status.label}</button>
            {status.action==='delivery' && run.verdictPassed===true && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline"
              data-eda-flow-optimize onClick={()=>onControl('ppa')}>{lz('比较优化方案','Compare optimization options')}</button>}
          </div>}
        </Card>
        <Card title={tr('wbpanel.flow.logTitle', 'Latest log')} icon={IconFile} data-eda-run-log extra={<>
          {logTail?.path && <code className="eda-path" title={logTail.path}>{baseName(logTail.path)}</code>}
          {(convergence || logText || logTail?.status === 'open-only') && onOpenLog && <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet" onClick={onOpenLog}>{lz('查看日志','Open log')}</button>}
          <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet" disabled={!run?.evidenceDir} onClick={onOpenRunDir}>{tr('wbpanel.action.openRunDir', 'Open run dir')}</button>
        </>}>
          {convergence ? <RoutingConvergence {...convergence}/> : logText ? <pre className="eda-log" data-eda-log-tail>{logText.split(/\r?\n/).map((line,index)=><React.Fragment key={index}>{index>0&&'\n'}{logTail.path&&onOpenLogLine&&reportSeverity(line)==='error'?
            <button type="button" className="eda-log-error-link" title={lz('跳转到日志原文','Jump to the original log line')} onClick={()=>onOpenLogLine(line.trim().slice(0,500))}>{line}</button>:line}</React.Fragment>)}</pre> : (
            <div className="eda-empty" data-eda-log-tail-status={logTail?.status || 'empty'}>
              <strong>{logTail?.status === 'open-only' ? lz('在日志查看器中打开完整日志。','Open the full log in the log viewer.') : tr('wbpanel.log.none', 'No log available yet.')}</strong>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

export function AnalysisEvidencePanel({run}) {
  const power = run?.power;
  const rows = power?.corners || [];
  const unknown = lz('未记录', 'Not recorded');
  const conditions = <DetailButton id="analysis-conditions" title={lz('分析条件', 'Analysis conditions')}><dl className="eda-defs">
      {power?.measurementType==='gate_vcd' && <><div><dt>{lz('采样窗口','Capture window')}</dt><dd>{power.window?.duration_ns} ns · {power.scope}</dd></div><div><dt>{lz('已回标 / 未回标引脚','Annotated / unannotated pins')}</dt><dd>{power.annotation?.vcd} / {power.annotation?.unannotated}</dd></div></>}
      <div><dt>{lz('功耗方法', 'Power method')}</dt><dd>{power?.method || unknown}</dd></div>
      <div><dt>{lz('活动率依据', 'Activity assumptions')}</dt><dd>{power?.activityAssumption === 'OpenSTA default activity; no VCD/SAIF workload applied' ? lz('OpenSTA 默认活动率','OpenSTA default activity') : power?.activityAssumption || unknown}</dd></div>
      <div><dt>{lz('分析范围', 'Analysis scope')}</dt><dd>{power?.coverageScope || unknown}</dd></div>
      <div><dt>{lz('配置 SHA256', 'Configuration SHA256')}</dt><dd className="is-mono">{power?.configSha256 || unknown}</dd></div>
    </dl></DetailButton>;
  const metrics = [['internalW',lz('内部','Internal')],['switchingW',lz('翻转','Switching')],
    ['leakageW',lz('漏电','Leakage')],['totalW',lz('合计','Total')]].filter(([key])=>rows.some(row=>finite(row[key])));
  const vectorless = power?.measurementType === 'vectorless' || /vectorless|no VCD\/SAIF/i.test(power?.activityAssumption || '') ||
    (!power?.activityAssumption && (power?.estimated === true || power?.status === 'estimated' && !power?.measurementType));
  const activity = vectorless ? lz('无（向量无关估算）','None (vectorless estimate)') : power?.activityAssumption || unknown;
  const corner = power?.corner || power?.totalCorner;
  return <Card title={lz('功耗分析', 'Power analysis')} icon={IconBolt} extra={conditions} data-eda-analysis-basis>
    <div className="eda-row eda-condition-summary"><span className="eda-meta-pill">{lz('激励来源：','Activity source: ')}{activity}</span><span className="eda-meta-pill">{corner ? `${lz('分析角','Analysis corner')} ${corner}` : lz('分角结果见下表','Per-corner results below')}</span></div>
    {rows.length > 0 && metrics.length > 0 ? <TableRegion label={lz('分角功耗','Power by corner')}>
      <table className="eda-table"><thead><tr><th scope="col">{lz('分析角','Corner')}</th>
        {metrics.map(([key,label]) => <th key={key} className="is-num" scope="col"><ColumnLabel unit="W">{label}</ColumnLabel></th>)}
      </tr></thead><tbody>{rows.map((row,i) => <tr key={row.corner || i}>
        <th scope="row">{row.corner || unknown}</th>
        {metrics.map(([key]) => <td key={key} className="is-num">{fmtMetric(row[key],'W',{withUnit:false})}</td>)}
      </tr>)}</tbody></table>
    </TableRegion> : <p className="eda-chart-empty">{lz('暂无分角功耗指标','No per-corner power measurements')}</p>}
  </Card>;
}

/** Violation center: category summary, filters, evidence-backed issue rows. */
export function ViolationCenter({run, issues, onRepair, onOpenReport, onOpenRunDir, onAcceptance, onLocate, focus}) {
  const [filter, setFilter] = useViewOption('issueSeverity');
  const [categoryFilter, setCategory] = useViewOption('issueCategory');
  const [query, setQuery] = useViewOption('issueQuery');
  const [metricFocus,setMetricFocus] = useState(focus);
  useEffect(()=>{setMetricFocus(focus);setFilter('all');setCategory('all');setQuery('');},[focus,run?.id]);
  const physicalViolations = physicalViolationCount(run);
  const labels = issueCategories();
  const categories = Object.entries(labels).map(([id,label])=>[id,label,issues.filter(issue=>issue.category===label).length]).filter(([, ,count])=>count>0);
  const paths = prioritizedTimingPaths(run?.engineering?.paths);
  const selectFilter = (severity,category) => {setMetricFocus(null);setFilter(severity);setCategory(category);};
  const shown = issues.filter(issue => {
    if (metricFocus==='setup' && issue.id!=='setup') return false;
    if (metricFocus==='hold' && issue.id!=='hold') return false;
    if (metricFocus==='violations' && issue.category!==labels.physical && !/^external-(drc|lvs|routing)/.test(issue.id)) return false;
    if (categoryFilter !== 'all' && issue.category !== labels[categoryFilter]) return false;
    if (filter !== 'all' && issue.severity !== filter) return false;
    const needle = query.trim().toLowerCase();
    return needle === '' || `${issue.title} ${issue.detail} ${issue.category}`.toLowerCase().includes(needle);
  });
  const [note, , action] = useActionNote();
  const noIssues=run?.verdictPassed===true && issues.length===0;
  return (
    <div data-eda-issues>
      <Card
        title={tr('wbpanel.issues.title', 'Design issues')}
        icon={IconAlert}
      >
        {issues.length > 0 && <div className="eda-issue-toolbar">
          <div className="eda-segmented eda-issue-filters" role="group" aria-label={tr('wbpanel.issues.filterAria', 'Issue filter')}>
            {[['all', tr('wbpanel.filter.all', 'All')], ['error', tr('wbpanel.filter.error', 'To fix')], ['pending', tr('wbpanel.filter.pending', 'To verify')]].map(([id, label]) => (
              <button type="button" key={id} aria-pressed={!metricFocus && categoryFilter === 'all' && filter === id} onClick={() => selectFilter(id,'all')}>
                {label} <small>{issueGroupLabel(id === 'all' ? issues.length : issues.filter(issue => issue.severity === id).length, {short:true})}</small>
              </button>
            ))}
            {categories.map(([id,label,count])=><button key={id} type="button" data-eda-issue-filter={id}
              aria-pressed={(metricFocus==='violations' && id==='physical') || (metricFocus==='setup'||metricFocus==='hold') && id==='timing' || categoryFilter===id}
              onClick={()=>selectFilter('all',id)}>{label} <small>{id==='physical' && physicalViolations!==null
                ? `${violationCountLabel(physicalViolations)} (${issueGroupLabel(count,{short:true})})` : issueGroupLabel(count,{short:true})}</small></button>)}
          </div>
          <input className="eda-input" aria-label={tr('wbpanel.issues.searchAria', 'Search design issues')} placeholder={tr('wbpanel.issues.searchPlaceholder', 'Search issues, categories, or evidence…')} value={query} onChange={event => setQuery(event.target.value)} />
        </div>}
        {!run ? (
          <EvidenceEmpty title={tr('wbpanel.issues.startTitle', 'Start with a run that has evidence')}>
            {lz('开始设计运行后，检查结果会显示在这里。', 'Start a design run to see its check results here.')}
          </EvidenceEmpty>
        ) : noIssues ? (
          <>
            <div className="eda-empty"><strong>{lz('没有待处理的违例','No open violations')}</strong></div>
            {onAcceptance && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline eda-issue-acceptance-link"
              data-eda-issue-acceptance onClick={onAcceptance}>{tr('mission.action.delivery','View artifacts and acceptance')}<IconArrowRight size={13}/></button>}
          </>
        ) : shown.length === 0 ? (
          <EvidenceEmpty title={issues.length ? tr('wbpanel.issues.noMatches', 'No matching issues') : tr('wbpanel.issues.noResults', 'No check results yet')}>
            {issues.length ? lz('修改搜索词或切换筛选条件。', 'Change the search term or choose a different filter.') : lz('等相关检查完成后查看结果。', 'Check back when the checks complete.')}
          </EvidenceEmpty>
        ) : (
          <ul className="eda-issue-list">
            {shown.map(issue => {
              const isTiming = ['setup','hold'].includes(issue.id);
              const evidence = isTiming ? timingIssueEvidence(run,issue.id,issue.metric,paths) : null;
              const location = evidence?.locate ?? markerIssueLocation(run?.engineering?.markers,issue);
              const reportPath = evidence?.reportPath || issue.reportPath || (isTiming && run?.reportFiles?.find(row=>row.kind==='timing' || /timing|sta|checks/i.test(row.relPath))?.relPath);
              return (
              <li key={issue.id} className={`eda-issue-row is-${issue.severity}`} data-eda-issue={issue.id} data-eda-issue-category={issue.category}>
                <span className="eda-issue-icon" aria-hidden="true">{issue.severity === 'error' ? <IconAlert size={13} /> : <IconWarning size={13} />}</span>
                <div className="eda-issue-body">
                  <div className="eda-issue-title">
                    {issue.title}
                    <span className="eda-pill eda-pill-muted">{issue.category}</span>
                    <span className="eda-pill eda-pill-muted">{issue.severity === 'error' ? tr('wbpanel.filter.error', 'To fix') : tr('wbpanel.filter.pending', 'To verify')}</span>
                  </div>
                  {evidence ? <dl className="eda-issue-facts" data-eda-issue-timing>
                    <div><dt>WNS</dt><dd>{fmtNs(issue.metric)}</dd></div>
                    <div><dt>TNS</dt><dd>{finite(evidence.tns) ? fmtNs(evidence.tns) : '—'}</dd></div>
                    <div><dt>{lz('违例端点','Failing endpoints')}</dt><dd>{finite(evidence.endpoints) ? fmt(evidence.endpoints,0) : '—'}</dd></div>
                    <div><dt>{lz('时钟组','Clock group')}</dt><dd>{evidence.path?.group || '—'}</dd></div>
                    <div className="eda-issue-endpoint"><dt>{lz('最差路径起点','Worst path start')}</dt><dd>{endpointLabel(evidence.path?.startpoint)}</dd></div>
                    <div className="eda-issue-endpoint"><dt>{lz('最差路径终点','Worst path end')}</dt><dd>{endpointLabel(evidence.path?.endpoint)}</dd></div>
                  </dl> : <p className="eda-issue-detail">{issue.detail}</p>}
                </div>
                <div className="eda-issue-actions">
                  {onLocate && location && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-issue-locate onClick={()=>onLocate(location.kind,location.value)}>{lz('在版图中定位','Locate in layout')}</button>}
                  {evidence?.path && <TimingPathDetail row={evidence.path} id={`issue-path:${issue.id}`} title={lz('显示关键路径','Show critical path')} onOpenReport={onOpenReport}/>}
                  {reportPath && (
                    <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet" onClick={() => onOpenReport?.(reportPath, issue.title)}>{tr('wbpanel.action.viewReport', 'View report')}</button>
                  )}
                  <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet" disabled={!run?.evidenceDir} onClick={() => void action(() => onOpenRunDir?.(), tr('wbpanel.action.runDirOpened', 'Run dir opened'))}>{tr('wbpanel.field.runDir', 'Run dir')}</button>
                </div>
              </li>
            );})}
          </ul>
        )}
        {issues.length > 0 && <div className="eda-row" style={{marginTop: 12}}>
          <button type="button" className="eda-btn eda-btn-primary" disabled={!run} onClick={() => onRepair?.()}>
            {tr('wbpanel.issues.askAgent', 'Ask the Agent to analyze and fix')}
          </button>
          <span className="eda-spacer" />
          <Note note={note} />
        </div>}
      </Card>
    </div>
  );
}

function specFields() {
  return [
    ['name', tr('wbpanel.spec.name', 'Design name'), 'text', tr('wbpanel.spec.optional', 'Optional')],
    ['top', tr('wbpanel.field.top', 'Top module'), 'text', tr('wbpanel.spec.topPlaceholder', 'Required (e.g. dut)')],
    ['clock', tr('wbpanel.spec.clock', 'Clock name'), 'text', tr('wbpanel.spec.clockPlaceholder', 'clk')],
    ['periodNs', tr('wbpanel.field.periodNs', 'Target period (ns)'), 'number', tr('wbpanel.spec.periodPlaceholder', 'e.g. 5')],
    ['reset', tr('wbpanel.spec.reset', 'Reset signal'), 'text', ''],
    ['pdk', tr('wbpanel.spec.pdk', 'PDK'), 'platform', ''],
    ['testbench', tr('wbpanel.spec.testbench', 'Testbench path'), 'text', tr('wbpanel.spec.testbenchPlaceholder', 'Project-relative path')],
    ['maxAreaUm2', `${tr('wbpanel.field.maxAreaUm2', 'Area limit')} (${metricUnit('um2')})`, 'number', ''],
    ['maxPowerMw', tr('wbpanel.field.maxPowerMw', 'Power limit (mW)'), 'number', ''],
  ];
}

/** Spec Studio: write a machine-readable spec into the project for Spec→GDSII. */
export function SpecStudio({cwd, spec, task, designInputs, onPrepareTask, onRefresh, sessionId, constraints, actions}) {
  const bridge = desktopBridge();
  const requirement = requirementSummary(task);
  const confirmed = requirement?.confirmed ? requirement : null;
  const definition = task?.task?.requirements?.definition ?? task?.task?.definition;
  const confirmedSpec = confirmed ? {
    top: confirmed.top,
    clock: confirmed.clock,
    periodNs: confirmed.period,
    pdk: definition?.pdk,
    targets: {maxAreaUm2: confirmed.maxArea, maxPowerMw: definition?.limits?.max_power},
    testbench: confirmed.acceptance?.contract?.testbench,
    functionalSpec: confirmed.functionalSpec,
    interfaceSpec: confirmed.interfaceSpec,
  } : null;
  const sessionSpec = spec?.status === 'ok' ? spec.spec : confirmedSpec;
  const sessionSpecIdentity = spec?.status === 'ok' && spec.sha256 ? spec.sha256 : JSON.stringify(sessionSpec);
  const emptyForm = {name: '', top: '', clock: 'clk', periodNs: '', reset: '', pdk: DEFAULT_PDK, testbench: '', maxAreaUm2: '', maxPowerMw: '', sources: '', functionalSpec: '', interfaceSpec: '', acceptanceNotes: '', notes: ''};
  const fromSpec = value => {
    if (!value || typeof value !== 'object') return {...emptyForm};
    const toText = item => (typeof item === 'number' && Number.isFinite(item) ? String(item) : '');
    return {
      name: value.name || '',
      top: value.top || '',
      clock: value.clock || 'clk',
      periodNs: toText(value.periodNs),
      reset: value.reset || '',
      pdk: value.pdk || DEFAULT_PDK,
      testbench: value.testbench || '',
      maxAreaUm2: toText(value.targets?.maxAreaUm2),
      maxPowerMw: toText(value.targets?.maxPowerMw),
      sources: Array.isArray(value.sources) ? value.sources.join('\n') : '',
      functionalSpec: value.functionalSpec || '',
      interfaceSpec: value.interfaceSpec || '',
      acceptanceNotes: value.acceptanceNotes || '',
      notes: value.notes || '',
    };
  };
  const [form, setForm] = useState(() => fromSpec(sessionSpec));
  const [errors, setErrors] = useState({});
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState(cwd || '');
  const [inputs, setInputs] = useState(designInputs);
  const [dirty, setDirty] = useState(false);
  const [pendingDirectory, setPendingDirectory] = useState(null);
  const [sourceCheck, setSourceCheck] = useState(null);
  const frozen = Boolean(confirmed && (!directory || directory === cwd));
  const storedSpec = spec?.status === 'ok' ? spec.spec : null;
  const view = frozen ? fromSpec({...storedSpec, ...Object.fromEntries(Object.entries(confirmedSpec).filter(([,value])=>value!=null)),
    targets:{...storedSpec?.targets,...Object.fromEntries(Object.entries(confirmedSpec.targets).filter(([,value])=>value!=null))}}) : form;
  const sourceSelectors = text => text.split('\n').map(line=>line.trim()).filter(Boolean);
  useEffect(() => {
    const selectors = sourceSelectors(view.sources);
    setSourceCheck(null);
    if (frozen || !directory || !selectors.length) return;
    let active = true;
    const timer = setTimeout(() => void resolveSpecSources(directory, selectors).then(result => {
      if (active) setSourceCheck(result);
    }).catch(() => { if (active) setSourceCheck({ok:false,code:'unreadable',entries:[]}); }), 260);
    return () => { active = false; clearTimeout(timer); };
  }, [directory, frozen, view.sources]);
  const directoryRequest = useRef(0);
  const draftKey = target => `eda-spec-draft:${sessionId || 'new'}:${target}`;
  const readDraft = target => { try { const value = JSON.parse(sessionStorage.getItem(draftKey(target)) || 'null'); return value && Object.keys(emptyForm).every(key => typeof value[key] === 'string') ? value : null; } catch { return null; } };
  useEffect(() => { if (dirty && directory) { try { sessionStorage.setItem(draftKey(directory), JSON.stringify(form)); } catch {} } }, [form, dirty, directory]);
  useEffect(() => { const saved = readDraft(cwd); if (saved) { setForm(saved); setDirty(true); } }, [cwd]);
  const loadedSpecRef = useRef(null);
  // Refresh the baseline when a saved file or the confirmed contract changes.
  // Keep local edits scoped to the current design directory.
  useEffect(() => {
    if (dirty || readDraft(directory || cwd) || !sessionSpec || (directory && directory !== cwd)) return;
    if (loadedSpecRef.current === sessionSpecIdentity) return;
    loadedSpecRef.current = sessionSpecIdentity;
    setForm(fromSpec(sessionSpec));
  }, [sessionSpecIdentity, directory, cwd, dirty]);
  useEffect(() => {
    setDirectory(cwd || '');
  }, [cwd]);
  // Session-level design inputs only describe the session project directory; when the
  // user picks another project in the studio, the local rescan result wins.
  useEffect(() => {
    if (!directory || directory === cwd) setInputs(designInputs);
  }, [designInputs, directory, cwd]);
  const rescan = useCallback(async target => {
    const dir = target || directory || cwd;
    if (!dir || typeof optionalBridge.listDesignInputs !== 'function') return;
    try {
      const listed = await optionalBridge.listDesignInputs(dir);
      setInputs(listed && listed.ok === true
        ? {status: 'ok', cwd: dir, entries: Array.isArray(listed.entries) ? listed.entries : []}
        : {status: 'error', cwd: dir, error: listed?.message || tr('wbpanel.inputs.readFailedShort', 'Cannot read project files')});
    } catch (error) {
      setInputs({status: 'error', cwd: dir, error: errorMessage(error)});
    }
  }, [directory, cwd]);
  const switchDirectory = async target => {
    const request = ++directoryRequest.current;
    setBusy(true);
    try {
      const read = await optionalBridge.readSpec(target);
      if (request !== directoryRequest.current) return;
      if (!read?.ok && read?.code !== 'not-found') throw Error(read?.message || lz('无法读取规格', 'Cannot read specification'));
      const draft = readDraft(target);
      setDirectory(target); setErrors({}); setNote(null);
      setForm(draft || fromSpec(read.ok ? read.spec : target === cwd ? confirmedSpec : null));
      setDirty(Boolean(draft));
      loadedSpecRef.current = read.sha256 || null;
      await rescan(target);
    } catch (error) { setNote({kind:'error', text:errorMessage(error)}); }
    finally { if (request === directoryRequest.current) setBusy(false); }
  };
  const chooseDirectory = async () => {
    try {
      const picked = await pickDirectory(tr('wbpanel.spec.pickDirTitle', 'Pick a chip design project directory'));
      if (picked && !picked.cancelled && Array.isArray(picked.paths) && picked.paths[0]) {
        const target = picked.paths[0];
        if (dirty && target !== directory) setPendingDirectory(target);
        else await switchDirectory(target);
      }
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const update = key => event => { setDirty(true); setForm(current => ({...current, [key]: event.target.value})); };
  const chooseSources = async () => {
    try {
      const result = await pickFiles(lz('选择项目源文件或 .f 文件列表', 'Choose project sources or .f filelists'));
      if (result.cancelled) return;
      const root = directory.replaceAll('\\','/').replace(/\/+$/, '') + '/';
      const compare = text => /^[a-z]:|^\/\//i.test(root) ? text.toLowerCase() : text;
      const selected = result.paths.map(path=>path.replaceAll('\\','/'));
      if (selected.some(path=>!compare(path).startsWith(compare(root)))) throw Error(lz('请选择项目目录内的文件。','Choose files inside the project directory.'));
      setDirty(true);
      setForm(current=>({...current,sources:[...new Set([...sourceSelectors(current.sources),...selected.map(path=>path.slice(root.length))])].join('\n')}));
    } catch (error) { setNote({kind:'error',text:errorMessage(error)}); }
  };
  const numbered = value => {
    if (String(value).trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const buildPayload = () => ({
    name: form.name.trim() || undefined,
    top: form.top.trim(),
    clock: form.clock.trim() || 'clk',
    periodNs: numbered(form.periodNs),
    reset: form.reset.trim() || null,
    pdk: form.pdk.trim() || null,
    sources: sourceSelectors(form.sources),
    testbench: form.testbench.trim() || null,
    targets: {
      ...(finite(numbered(form.maxAreaUm2)) ? {maxAreaUm2: numbered(form.maxAreaUm2)} : {}),
      ...(finite(numbered(form.maxPowerMw)) ? {maxPowerMw: numbered(form.maxPowerMw)} : {}),
    },
    functionalSpec: form.functionalSpec.trim(),
    interfaceSpec: form.interfaceSpec.trim() || undefined,
    acceptanceNotes: form.acceptanceNotes.trim() || undefined,
    notes: form.notes.trim() || undefined,
  });
  const validate = payload => {
    const next = {};
    try { payload.pdk=platformId(payload.pdk); }
    catch { next.pdk=lz('请选择支持的工艺。','Select a supported PDK.'); }
    if (!payload.top) next.top = tr('wbpanel.spec.errTop', 'Enter a top module name.');
    else if (!/^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(payload.top)) next.top = tr('wbpanel.spec.errTopChars', 'Use letters, digits, underscore or $, and do not start with a digit.');
    if (!payload.functionalSpec) next.functionalSpec = tr('wbpanel.spec.errFunctional', 'Enter a verifiable functional spec.');
    if (form.periodNs !== '' && !(finite(payload.periodNs) && payload.periodNs > 0)) next.periodNs = tr('wbpanel.spec.errPeriod', 'Target period must be a positive number (ns).');
    if (form.maxAreaUm2 !== '' && !(finite(payload.targets.maxAreaUm2) && payload.targets.maxAreaUm2 > 0)) next.maxAreaUm2 = tr('wbpanel.spec.errMaxArea', 'Area limit must be a positive number.');
    if (form.maxPowerMw !== '' && !(finite(payload.targets.maxPowerMw) && payload.targets.maxPowerMw > 0)) next.maxPowerMw = tr('wbpanel.spec.errMaxPower', 'Power limit must be a positive number.');
    return next;
  };
  const save = async (andTask = false) => {
    if (frozen || busy) return {saved:false,reason:frozen?'frozen':'busy'};
    setNote(null);
    setErrors({});
    const target = directory || cwd;
    if (!target) {
      setNote({kind: 'error', text: tr('wbpanel.spec.noDir', 'No design directory bound yet.')});
      return {saved:false,reason:'no-directory'};
    }
    const payload = buildPayload();
    const localErrors = validate(payload);
    if (Object.keys(localErrors).length > 0) {
      setErrors(localErrors);
      return {saved:false,errors:localErrors};
    }
    if (typeof writeSpec !== 'function') {
      setNote({kind: 'error', text: tr('wbpanel.spec.noBridge', 'The project file service is not ready. The spec cannot be saved yet.')});
      return {saved:false,reason:'unavailable'};
    }
    setBusy(true);
    let savedPath;
    try {
      let resolvedSources=payload.sources;
      if (payload.sources.length) {
        const checked = await resolveSpecSources(target, payload.sources);
        setSourceCheck(checked);
        if (!checked?.ok) return {saved:false,sourceCheck:checked};
        resolvedSources=checked.files;
      }
      const result = await writeSpec(target, payload);
      if (!result || result.ok !== true) {
        setErrors(Object.fromEntries(Object.entries(result?.errors || {}).map(([key, value]) => [key.replace(/^targets\./, ''), value])));
        if (!result?.errors) setNote({kind: 'error', text: result?.message || tr('wbpanel.spec.writeFailed', 'Failed to write the spec file.')});
        return {saved:false,errors:result?.errors,message:result?.message};
      }
      savedPath=result.path;
      setDirty(false);
      try { sessionStorage.removeItem(draftKey(target)); } catch {}
      setNote({kind: 'done', text: `${tr('wbpanel.spec.saved', 'Saved')} ${result.path} (${fmtBytes(result.bytes)})`});
      if (target === (cwd || '')) {
        await onRefresh?.();
      } else {
        void rescan(target);
      }
      if (andTask && result.path) await onPrepareTask?.({...payload,sources:resolvedSources}, result.path, target);
      return {saved:true,path:result.path,prepared:!!(andTask && result.path && onPrepareTask)};
    } catch (error) {
      const message=errorMessage(error);
      setNote({kind: 'error', text:message});
      return savedPath ? {saved:true,path:savedPath,prepared:false,message} : {saved:false,message};
    } finally {
      setBusy(false);
    }
  };
  useEffect(()=>{
    if(!actions)return;
    actions.current=async args=>{
      if(args.action==='spec-state')return {directory,frozen,dirty,fields:view};
      if(args.action==='spec-save')return save(args.prepare===true);
      if(!directory || frozen || busy)throw Error(lz('当前规格不可编辑','The current specification is read-only'));
      if(args.action==='spec-edit'){
        setDirty(true);
        setForm(current=>({...current,...args.fields}));
        return {fields:{...form,...args.fields}};
      }
      const checked=await resolveSpecSources(directory,args.sources);
      setDirty(true);
      setForm(current=>({...current,sources:args.sources.join('\n')}));
      setSourceCheck(checked);
      return checked;
    };
    return ()=>{actions.current=null;};
  });
  const specField = ([key, label, type, placeholder]) => (
    <label key={key} className="eda-field">
      <span>{label}</span>
      {type==='platform' ? (() => {
        let selection=view.pdk;
        try {selection=platformId(selection);} catch {}
        return <>
          {frozen ? <input className="eda-input" data-eda-spec-field={key} aria-label={label} value={PDK_PLATFORMS[selection]?.label || selection} readOnly/> : <WorkbenchSelect id="specPdk" label={label} value={selection} placeholder={selection}
            options={Object.entries(PDK_PLATFORMS).map(([id,item])=>({id,label:item.label}))}
            onChange={value=>update(key)({target:{value}})}/>}
        </>;
      })() : <input
        className={`eda-input${['top','clock','reset','testbench'].includes(key) ? ' eda-mono' : ''}`}
        type={type}
        step={type === 'number' ? 'any' : undefined}
        data-eda-spec-field={key}
        value={view[key]}
        readOnly={frozen}
        placeholder={placeholder}
        onChange={update(key)}
        spellCheck={false}
      />}
      {errors[key] && <em className="eda-hint" style={{color: 'var(--eda-bad-text)', fontStyle: 'normal'}}>{errors[key]}</em>}
    </label>
  );
  if (!cwd && !directory) {
    return (
      <Card title={tr('wbpanel.spec.workbenchTitle', 'Spec studio')} icon={IconSpec}>
        <div className="eda-empty">
          <strong>{tr('wbpanel.spec.noDirTitle', 'No design directory bound')}</strong>
          {bridge?.pickDirectory && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-directory" onClick={() => void chooseDirectory()}>{tr('wbpanel.spec.chooseDir', 'Choose design directory')}</button>}
        </div>
      </Card>
    );
  }
  return (
    <div className="eda-grid eda-grid-2" data-eda-spec-studio>
      {pendingDirectory && <Modal open title={lz('规格有未保存的修改', 'Unsaved specification changes')} onClose={() => setPendingDirectory(null)}>
        <p>{lz('当前草稿已按目录保存在本次窗口中，切换回来可以继续编辑。', 'The draft is stored for this directory in this window. Return to continue editing.')}</p>
        <div className="eda-row eda-draft-actions"><Button data-modal-autofocus variant="primary" onClick={() => setPendingDirectory(null)}>{lz('继续编辑', 'Keep editing')}</Button><Button onClick={() => { const target=pendingDirectory; setPendingDirectory(null); void switchDirectory(target); }}>{lz('保留草稿并切换', 'Keep draft and switch')}</Button><Button className="eda-discard-draft" onClick={() => { const target=pendingDirectory; try { sessionStorage.removeItem(draftKey(directory)); } catch {} setPendingDirectory(null); setDirty(false); void switchDirectory(target); }}>{lz('放弃草稿并切换', 'Discard draft and switch')}</Button></div>
      </Modal>}
      <Card
        title={tr('wbpanel.spec.title', 'Design spec')}
        icon={IconSpec}
        className="eda-stack eda-spec-form"
        data-eda-confirmed-spec={frozen ? '' : undefined}
        extra={frozen ? <span className="eda-pill eda-pill-good">{lz('已冻结','Frozen')}</span> : null}
      >
        <div className="eda-row eda-spec-directory">
          <span className="eda-hint">{tr('wbpanel.spec.designDir', 'Design directory')}</span>
          <span className="eda-path is-truncated" title={directory}>{directory || tr('wbpanel.unknown.notSelected', 'Not selected')}</span>
          {bridge?.pickDirectory && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-directory" disabled={busy} onClick={() => void chooseDirectory()}>
            <IconFolder size={13} />{tr('wbpanel.action.changeDir', 'Change directory')}
          </button>}
        </div>
        <div className="eda-grid eda-grid-3">
          {specFields().map(specField)}
        </div>
        <div className="eda-field">
          <span className="eda-row">
            <label htmlFor="eda-spec-sources">{lz('源文件','Source files')}</label>
            <span className="eda-spacer"/>
            {!frozen && bridge?.pickFiles && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-sources" onClick={()=>void chooseSources()} disabled={busy}><IconFolder size={13}/>{lz('选择文件','Choose files')}</button>}
          </span>
          <textarea id="eda-spec-sources" className="eda-textarea eda-mono" rows={3} data-eda-spec-field="sources" value={view.sources} readOnly={frozen}
            onChange={update('sources')} placeholder={'rtl/**/*.sv\nrtl/sources.f'} spellCheck={false}/>
          {!frozen && <small className="eda-hint">{lz('每行一个项目路径、glob 或 .f 文件列表。','One project path, glob, or .f filelist per line.')}</small>}
          {!frozen && sourceSelectors(view.sources).length > 0 && <div role="status" data-eda-source-validation>
            {!sourceCheck ? lz('正在检查文件…','Checking files…') : sourceCheck.ok ? lz(`已找到 ${sourceCheck.files.length} 个文件`, `Found ${sourceCheck.files.length} files`)
              : <ul>{(sourceCheck.entries || []).filter(entry=>entry.code).map(({input,code})=><li key={input}><code>{input}</code> <span className="eda-meta-pill">{{'outside':lz('超出项目目录','Outside the project'),'missing':lz('文件不存在','File not found'),'no-match':lz('没有匹配项','No matching files'),cycle:lz('文件列表循环引用','Cyclic filelist'),limit:lz('超过扫描上限','Scan limit reached'),filelist:lz('文件列表选项不受支持','Unsupported filelist option')}[code] || lz('无法读取','Unreadable')}</span></li>)}</ul>}
            {sourceCheck && !sourceCheck.ok && !sourceCheck.entries?.length && lz('无法检查源文件列表。','Could not check the source list.')}
          </div>}
        </div>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.functional', 'Functional spec')}</span>
          <textarea className="eda-textarea" rows={4} data-eda-spec-field="functionalSpec" value={view.functionalSpec} readOnly={frozen} onChange={update('functionalSpec')} placeholder={tr('wbpanel.spec.functionalPlaceholder', 'Describe behavior, interface timing, reset, and edge cases.')} />
          {errors.functionalSpec && <em className="eda-hint" style={{color: 'var(--eda-bad-text)', fontStyle: 'normal'}}>{errors.functionalSpec}</em>}
        </label>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.interface', 'Interface spec')}</span>
          <textarea className="eda-textarea" rows={2} data-eda-spec-field="interfaceSpec" value={view.interfaceSpec} readOnly={frozen} onChange={update('interfaceSpec')} placeholder={tr('wbpanel.spec.interfacePlaceholder', 'Port direction, width, and protocol.')} />
        </label>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.acceptanceNotes', 'Acceptance notes')}</span>
          <textarea className="eda-textarea" rows={2} data-eda-spec-field="acceptanceNotes" value={view.acceptanceNotes} readOnly={frozen} onChange={update('acceptanceNotes')} placeholder={tr('wbpanel.spec.acceptancePlaceholder', 'Only with a real fixed test or reference model.')} />
        </label>
        {!frozen && <div className="eda-row">
          <button type="button" className="eda-btn eda-btn-outline" data-eda-spec-action="save" disabled={busy} onClick={() => void save(false)}>
            <IconSave size={14} />{busy ? tr('wbpanel.action.saving', 'Saving…') : tr('wbpanel.action.saveSpec', 'Save spec')}
          </button>
          <button type="button" className="eda-btn eda-btn-primary" data-eda-spec-action="save-task" disabled={busy} onClick={() => void save(true)}>
            {tr('wbpanel.action.saveAndTask', 'Save and create Spec→GDSII task')}
          </button>
        </div>}
        {note && <Note note={note} />}
      </Card>
      <div className="eda-stack eda-spec-aside">
        <Card title={tr('wbpanel.spec.designInputs', 'Design inputs')} icon={IconPackage} className="eda-spec-inputs-card">
          <DesignInputsPanel designInputs={directory === cwd ? designInputs : inputs} onRefresh={directory === cwd ? onRefresh : () => void rescan()} />
        </Card>
        {constraints?.(directory === cwd ? designInputs : inputs, directory === cwd)}
      </div>
    </div>
  );
}

function ArtifactTile({kind, entry, runDir, readFile, imageUrl}) {
  const [preview, setPreview] = useState(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const load = async () => {
    const current = ++request.current;
    if (!['def', 'lef', 'nl', 'sdc'].includes(kind)) return;
    setPreview({status:'loading'});
    try {
      if (typeof readFile !== 'function') throw Error(lz('文件读取暂不可用', 'File reading is unavailable'));
      const loaded = await readFile(entry.path);
      if (current === request.current) setPreview({status:'ok', ...loaded});
    } catch (error) { if (current === request.current) setPreview({status:'error', error:errorMessage(error)}); }
  };
  const [note, , action] = useActionNote();
  return <DetailButton id={`artifact-${kind}`} title={baseName(entry.path)} className="eda-artifact" data-eda-artifact={kind} onOpen={() => void load()}
    footerActions={<>
      <button type="button" className="eda-btn eda-btn-outline" disabled={!runDir} onClick={() => void action(() => openPath(joinPath(runDir, entry.path)), lz('已请求关联查看器','Requested associated viewer'))}>{lz('在关联应用中打开','Open in associated app')}</button>
      <button type="button" className="eda-btn eda-btn-outline" disabled={!runDir} onClick={() => void action(() => revealPath(joinPath(runDir, entry.path)), lz('已定位文件','File revealed'))}>{lz('定位文件','Reveal file')}</button>
    </>}
    sidebarPreview={preview?.status==='ok' ? {...preview,path:entry.relPath || entry.path,absolutePath:preview.path,kind:'code'} : null}
    trigger={<><span className="eda-artifact-kind">{kind.toUpperCase()}</span><span className="eda-artifact-path" title={entry.path}>{baseName(entry.path)}</span><span className="eda-artifact-size">{fmtBytes(entry.bytes)}</span></>}>
    <dl className="eda-defs eda-artifact-facts">
      <div><dt>{lz('文件路径','File path')}</dt><dd>{entry.path}</dd></div>
      <div><dt>{lz('文件大小','File size')}</dt><dd>{fmtBytes(entry.bytes)}</dd></div>
      {entry.sha256 && <div><dt>SHA256</dt><dd>{entry.sha256}</dd></div>}
    </dl>
    <Note note={note}/>
    {kind === 'gds' && imageUrl && <div className="eda-artifact-layout"><img src={imageUrl} alt={lz('GDS 版图','GDS layout')}/></div>}
    {preview?.status === 'loading' && <p role="status">{lz('正在读取…','Reading…')}</p>}
    {preview?.status === 'error' && <p role="alert">{preview.error}</p>}
    {preview?.status === 'ok' && <><div data-eda-artifact-preview><DesignInputCode text={preview.text} fileName={entry.relPath || entry.path || entry.name} emptyLabel={lz('（空文件）','(empty file)')}/></div>{preview.truncated && <p>{lz('已截取预览','Preview truncated')}</p>}</>}
  </DetailButton>;
}

/** Layout preview and deliverable files for the selected run. */
export function DeliveryPanel({run, layout, workspace, onRefresh, readArtifactFile, inspection, openLayoutWindow, visible, onOpenReport, onLocations}) {
  const [error,setError]=useState(null);
  const menu=useRef(null);
  const menuTrigger=useRef(null);
  const attempt = Number.isInteger(run?.attempts) ? 'attempt-'+String(run.attempts).padStart(2,'0') : null;
  const runDir = run?.evidenceDir && workspace ? absolutePath(workspace,run.evidenceDir) : '';
  const preview = useLayoutPreview({run,layout:inspection.checkpoint?null:layout,
    visible:visible && !inspection.checkpoint && inspection.mode==='preview',onRefresh,dir:inspection.dir,attempt});
  const imageUrl = !inspection.checkpoint && preview.thumbnail?.url;
  const vector = inspection.model && (inspection.mode==='interactive' || !imageUrl);
  const source = vector ? (inspection.source?.adapter || layoutSourceLabel(inspection.source?.geometry)) : imageUrl ? lz('GDS 预览','GDS preview') : null;
  const context = [run.top || run.benchmark, run.id, attempt,
    inspection.selectedStage || inspection.latestLabel,
    vector && inspection.heatmap==='density' ? lz('布局密度','Placement density') :
      vector && inspection.heatmap==='congestion' ? lz('布线拥塞','Routing congestion') : source,
  ].filter(Boolean).join(' · ');
  const expand = async () => {
    if (vector) {
      const upgrade=inspection.canDownload && inspection.source?.sampled;
      const model=upgrade ? await inspection.loadCheckpoint() : inspection.model;
      const {hidden,heatmap,markers}=inspection;
      const focus=upgrade ? null : inspection.focus;
      const {die,units,layers,nets,instances,lod,overflowMax,chunks,folder,truncated}=model;
      return layoutWindow('open',{context,locale:lz('zh','en'),chunkDirectory:folder?absolutePath(workspace,folder):undefined,inspection:{
        model:{die,units,layers,instancePages:model.instancePages,nets:folder?[]:nets,instances:folder?[]:instances,lod,overflowMax,chunks,truncated,[heatmap]:model[heatmap]},
        hidden,heatmap,focus,markers:markers.map(({x,y})=>({x,y})),
      }});
    }
    if (imageUrl) return layoutWindow('open',{context,locale:lz('zh','en'),bytes:preview.thumbnail.bytes});
    throw Error(lz('当前没有可放大的版图','No layout is available to enlarge'));
  };
  useEffect(()=>{
    openLayoutWindow.current=expand;
    return ()=>{openLayoutWindow.current=null;};
  },[openLayoutWindow,context,vector,inspection.model,inspection.hidden,inspection.heatmap,inspection.focus,inspection.markers,inspection.canDownload,inspection.source,preview.thumbnail]);

  function toggleMenu() {
    const panel=menu.current;
    if (panel.matches(':popover-open')) { panel.hidePopover(); return; }
    const trigger=menuTrigger.current.getBoundingClientRect();
    panel.style.top=Math.min(trigger.bottom+4,window.innerHeight-100)+'px';
    panel.style.right=Math.max(8,window.innerWidth-trigger.right)+'px';
    panel.showPopover();
    panel.querySelector('button')?.focus();
  }
  function act(operation) {
    setError(null);
    void Promise.resolve().then(operation).catch(reason=>setError(reason.message));
  }
  const toolbar=<div className="eda-layout-header-actions">
    {inspection.stageViews.length>0 && <WorkbenchSelect id="layoutCheckpoint" label={lz('版图检查点','Layout checkpoint')}
      value={inspection.selectedStage} onChange={inspection.selectStage}
      options={[{id:'',label:inspection.latestLabel},...inspection.stageViews.map(item=>({id:item.stage,label:item.adapter ? item.stage+' · '+item.adapter : layoutSourceLabel((item.odb || item.remoteStamp || item.cached) ? item.odbPath : item.path)}))]}/>}
    {source && !inspection.stageViews.length && <span className="eda-layout-source" data-eda-layout-source title={inspection.source?.geometry || source}>{source}</span>}
    <div className="eda-layout-modes" role="group" aria-label={lz('版图模式','Layout mode')}>
      <button type="button" aria-pressed={inspection.mode==='preview'} onClick={inspection.preview}>{lz('预览','Preview')}</button>
      <button type="button" aria-pressed={inspection.mode==='interactive'} disabled={!inspection.available} onClick={()=>{void inspection.open().catch(()=>{});}}>{lz('交互','Interactive')}</button>
    </div>
    <button type="button" className="eda-layout-header-icon" data-eda-layout-expand disabled={!vector && !imageUrl}
      title={lz('放大查看','Enlarge layout')} aria-label={lz('放大查看','Enlarge layout')} onClick={()=>act(expand)}>
      <IconExpand size={16}/>
    </button>
    {(runDir || !inspection.checkpoint && preview.stale) && <>
      <button ref={menuTrigger} type="button" className="eda-layout-header-icon" aria-label={lz('更多版图操作','More layout actions')}
        title={lz('更多版图操作','More layout actions')} onClick={toggleMenu}><IconMore size={17}/></button>
      <div popover="auto" ref={menu} className="eda-layout-menu">
        {!inspection.checkpoint && preview.stale && !preview.running && <button type="button" onClick={()=>{menu.current.hidePopover();void preview.render();}}><IconRefresh size={14}/>{lz('生成版图预览','Render preview')}</button>}
        {runDir && <button type="button" onClick={()=>{menu.current.hidePopover();act(()=>openPath(runDir));}}><IconFolder size={14}/>{lz('打开运行目录','Open run directory')}</button>}
      </div>
    </>}
  </div>;
  const delivery=run?.agentCore?.deliveryValid&&run.agentCore.delivery;
  const pinned=delivery&&/^dsh-[a-z0-9-]+$/i.test(delivery.tag);
  const artifacts=pinned?delivery.artifacts??{}:run?.agentCore?.deliveryValid===false?{}:run?.artifacts??{};
  const deliveryDir=pinned&&workspace?absolutePath(workspace,'desktop/eda/.runtime/runs/'+delivery.tag):runDir;
  const same=!pinned||delivery.runId===run.id&&delivery.attempt===run.attempts;
  const gdsList=['gds','def','lef','nl','odb','sdc'].filter(kind=>artifacts[kind]?.path);
  return (
    <div className="eda-stack">
      <div className="eda-grid eda-delivery-pair" data-eda-delivery-pair>
        <Card title={lz('版图','Layout')} icon={IconLayers} className="eda-implementation-card" extra={toolbar} data-eda-workbench-implementation>
          <div className="eda-layout-frame" data-eda-impl-layout>
            <LayoutViewport viewKey={inspection.key} inspection={inspection} preview={inspection.checkpoint?{}:preview} metadata={layout?.metadata}
              onLog={file=>onOpenReport?.(attempt+'/'+file)} onLocations={onLocations}/>
            {error && <div className="eda-layout-message" role="alert">{error}</div>}
          </div>
        </Card>
          <Card title={tr('wbpanel.delivery.artifacts', 'Artifacts')} icon={IconPackage} className="eda-artifacts-card" data-eda-workbench-artifacts>
            {pinned&&<p>{lz('已选交付','Selected delivery')} · {delivery.runId} / #{delivery.attempt} · {delivery.snapshot.slice(0,12)}</p>}
            {gdsList.length === 0 ? (
              <div className="eda-empty">
                <strong>{tr('wbpanel.delivery.noArtifacts', 'No artifacts yet')}</strong>
              </div>
            ) : (
              <div className="eda-artifact-grid">
                {gdsList.map(kind => {
                  const entry = artifacts[kind] || {};
                  return (
                    <ArtifactTile key={`${delivery?.snapshot??run.id}-${kind}`} kind={kind} entry={entry} runDir={deliveryDir} readFile={p=>readArtifactFile(p,delivery?.snapshot)} imageUrl={same?imageUrl:null}/>
                  );
                })}
              </div>
            )}
          </Card>
      </div>
    </div>
  );
}

/** Additional file and runtime preferences in the native General settings. */
function SettingsRow({label, inputId, hint, stacked = false, children, ...props}) {
  return (
    <div className={`eda-setting-row${stacked ? ' is-stacked' : ''}`} {...props}>
      <div className="eda-setting-copy">
        {inputId ? <label htmlFor={inputId}>{label}</label> : <div>{label}</div>}
        {hint && <p id={inputId ? `${inputId}-hint` : undefined}>{hint}</p>}
      </div>
      <div className="eda-setting-control">{children}</div>
    </div>
  );
}

function DirectorySettingField({id, label, hint, value, onChange, onChoose, disabled}) {
  return <SettingsRow stacked label={label} inputId={`eda-setting-${id}`} hint={hint}>
    <Input data-modal-autofocus id={`eda-setting-${id}`} aria-describedby={`eda-setting-${id}-hint`} className="eda-setting-input" type="text" data-eda-setting={id} value={value} onChange={onChange} disabled={disabled} spellCheck={false} />
    <div className="eda-setting-actions">
      <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="choose-directory" disabled={disabled} onClick={onChoose}>{tr('wbpanel.action.chooseDir', 'Choose directory')}</Button>
    </div>
  </SettingsRow>;
}

function PanelChoices({disabledPanels, busy, onChange}) {
  return <>
    {panelCatalog.filter(panel => !panel.required).map(({id, zh, en}) => (
      <SettingsRow key={id} label={lz(zh, en)} inputId={`eda-panel-${id}`}>
        <input id={`eda-panel-${id}`} type="checkbox" disabled={busy}
          checked={!disabledPanels.includes(id)}
          onChange={event => onChange(event.target.checked
            ? disabledPanels.filter(item => item !== id)
            : [...disabledPanels, id])} />
      </SettingsRow>
    ))}
    <div className="eda-setting-actions">
      <Button variant="toolbar" className="eda-setting-launch" disabled={busy || !disabledPanels.length}
        onClick={() => onChange([])}>{lz('恢复默认', 'Restore defaults')}</Button>
    </div>
  </>;
}

function InstalledComponents({info}) {
  if (!info?.versions) return null;
  const names = {
    shell: lz('桌面端', 'Desktop'), runtime: 'DSH', host: 'Host',
    client: lz('工作台', 'Workbench'), core: 'ChipGO Core', engine: 'EDA Engine',
  };
  const updates = info.changed.map(id => names[id]).join(lz('、', ', '));
  const status = info.rolledBack ? lz('已恢复上次可用的组合', 'Restored the last healthy set')
    : info.restart ? lz('需要重启', 'Restart required')
    : updates ? lz('本次已更新 ', 'Updated on this launch · ') + updates
    : lz('随安装包更新', 'Updated with the installer');
  return <SettingsRow label={lz('组件版本', 'Component versions')} hint={status} data-eda-components>
    <details>
      <summary style={{cursor:'pointer'}}>DSH {info.versions.runtime}</summary>
      <dl style={{display:'grid',gridTemplateColumns:'auto auto',gap:'6px 16px',fontSize:'12px'}}>
        {Object.entries(names).map(([id,label])=><React.Fragment key={id}>
          <dt>{label}</dt><dd style={{margin:0,textAlign:'right'}}>{info.versions[id]}</dd>
        </React.Fragment>)}
      </dl>
    </details>
  </SettingsRow>;
}

export function SettingsPanel() {
  const [state, setState] = useState({status: 'loading', settings: null});
  const [form, setForm] = useState({workspace: '', defaultWorkspace: ''});
  const [errors, setErrors] = useState({});
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [restartPending, setRestartPending] = useState(false);
  const runtimeUnchanged = (form.workspace || '').trim() === (state.settings?.workspace || '');
  const language = tr('__lang', 'en');
  // Transient messages can include host-localized validation text. Drop stale
  // messages on a language switch while retaining the user's unsaved fields.
  useEffect(() => {
    setNote(null);
    setErrors({});
  }, [language]);
  const apply = settings => {
    if (!settings) return;
    setForm({
      workspace: settings.workspace || '', defaultWorkspace: settings.defaultWorkspace || '',
      externalEditor: settings.externalEditor ?? 'VS Code',
      disabledPanels: settings['chipgo.ui']?.disabledPanels ?? [],
    });
  };
  useEffect(() => {
    let alive = true;
    loadSettings()
      .then(result => {
        if (!alive) return;
        if (!result || result.ok !== true) throw new Error(tr('wbpanel.settings.loadFailed', 'Cannot read settings'));
        apply(result.settings);
        setState({status: 'ready', settings: result.settings});
      })
      .catch(error => { if (alive) setState({status: 'error', settings: null, error: errorMessage(error)}); });
    return () => { alive = false; };
  }, []);
  const update = key => event => setForm(current => ({...current, [key]: event.target.value}));
  const persist = async () => {
    setBusy(true);
    setErrors({});
    setNote(null);
    try {
      const patch = {
        directory: {defaultWorkspace: form.defaultWorkspace.trim()},
        external: {externalEditor: form.externalEditor},
        panels: {'chipgo.ui': {disabledPanels: form.disabledPanels}},
        runtime: {workspace: form.workspace.trim()},
      }[editor];
      const result = await saveSettings(patch);
      if (!result || result.ok !== true) {
        setErrors((result && result.errors) || {form: tr('wbpanel.settings.saveFailed', 'Save failed')});
        return;
      }
      apply(result.settings);
      setState({status: 'ready', settings: result.settings});
      if (editor === 'runtime') setRestartPending(true);
      setNote({kind: 'done', text: editor==='external' || editor==='panels' ? lz('已保存','Saved') : editor === 'directory'
          ? tr('wbpanel.settings.directorySaved', 'Saved. New conversations will use this directory.')
          : tr('wbpanel.settings.runtimeSaved', 'Saved. Restart the service to apply environment changes.')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setBusy(false);
    }
  };
  const restartSavedRuntime = async () => {
    setBusy(true);
    setNote({kind:'done', text:tr('wbpanel.settings.savedRestarting', 'Saved. Restarting the service…')});
    try {
      await restartHost();
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setBusy(false);
    }
  };
  const chooseWorkspace = async (key = 'workspace') => {
    try {
      const result = await pickDirectory(key === 'defaultWorkspace' ? tr('wbpanel.settings.defaultWorkspace', 'Default conversation directory') : tr('wbpanel.settings.pickWorkspace', 'Choose tool directory'));
      if (result && !result.cancelled && Array.isArray(result.paths) && result.paths[0]) {
        setForm(current => ({...current, [key]: result.paths[0]}));
      }
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const [storageInfo, setStorageInfo] = useState(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageDraft, setStorageDraft] = useState('');
  const [storageRestartRequired, setStorageRestartRequired] = useState(false);
  const openEditor = name => {
    apply(state.settings);
    setStorageDraft(storageInfo?.dataDir || '');
    setErrors({});
    setNote(null);
    setEditor(name);
  };
  useEffect(() => {
    const show = event => {
      if (!['directory','storage','runtime','external','panels'].includes(event.detail) || busy || storageBusy || editor) return;
      openEditor(event.detail);
      event.preventDefault();
    };
    window.addEventListener('chipgo-settings-editor', show);
    return () => window.removeEventListener('chipgo-settings-editor', show);
  });
  const closeEditor = () => {
    if (busy || storageBusy) return;
    setEditor(null);
    setErrors({});
    setNote(null);
    apply(state.settings);
  };
  useEffect(() => {
    let alive = true;
    getStorageInfo()
      .then(result => { if (alive && result && result.ok === true) setStorageInfo(result); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const changeStorageDir = async () => {
    try {
      const picked = await chooseStorageDir();
      if (!picked || picked.cancelled || !Array.isArray(picked.paths) || !picked.paths[0]) return;
      setStorageDraft(picked.paths[0]);
      setNote(null);
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const saveStorageDir = async () => {
    setStorageBusy(true);
    setNote(null);
    try {
      const target = storageDraft.trim();
      if (!target || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(target)) {
        setNote({kind: 'error', text: tr('wbpanel.settings.absoluteDirectory', 'Enter an absolute directory path.')});
        return;
      }
      const result = await setStorageDir(target);
      if (!result || result.ok !== true) {
        setNote({kind: 'error', text: (result && result.message) || tr('wbpanel.settings.storageFailed', 'Could not change the data directory')});
        return;
      }
      setStorageInfo(current => current ? {...current, dataDir: result.dir, relocated: true} : current);
      setStorageDraft(result.dir);
      const needsRestart = storageRestartRequired || result.restartRequired === true;
      setStorageRestartRequired(needsRestart);
      setNote({kind: 'done', text: needsRestart
        ? tr('wbpanel.settings.storageChanged', 'Data directory updated. Restart the application to finish the switch.')
        : tr('wbpanel.settings.saved', 'Saved.')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setStorageBusy(false);
    }
  };
  const [detecting, setDetecting] = useState(false);
  const detectWorkspace = async () => {
    setDetecting(true);
    setNote(null);
    try {
      const result = await detectEdaWorkspace();
      const candidates = result && result.ok === true && Array.isArray(result.candidates) ? result.candidates : [];
      if (candidates.length === 0) {
        setNote({kind: 'error', text: tr('wbpanel.settings.detectEmpty', 'No tool directory found. Choose it manually.')});
        return;
      }
      if (candidates.length > 1) {
        setNote({kind: 'error', text: tr('wbpanel.settings.binding.ambiguous-detected')});
        return;
      }
      const [best] = candidates;
      setForm(current => ({...current, workspace: best.workspace}));
      setNote({kind: 'done', text: tr('wbpanel.settings.detectFound', 'Found a tool directory in {project}. Save and restart the service to apply.').replace('{project}', best.project)});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setDetecting(false);
    }
  };
  if (state.status === 'loading') return <div className="eda-general-settings"><p role="status">{tr('wbpanel.settings.loading', 'Reading settings…')}</p></div>;
  if (state.status === 'error') {
    return <div className="eda-general-settings"><p role="alert">{tr('wbpanel.settings.unavailable', 'Settings unavailable: ')}{state.error}</p></div>;
  }
  const bindingReason = state.settings?.workspaceBinding?.reason;
  const bindingIssue = ['invalid-explicit', 'ambiguous-detected'].includes(bindingReason)
    ? tr('wbpanel.settings.binding.' + bindingReason)
    : null;
  const directoryTitle = tr('wbpanel.settings.defaultWorkspace', 'Default conversation directory');
  const storageTitle = tr('wbpanel.settings.storageDir', 'Conversation data directory');
  const runtimeTitle = tr('wbpanel.settings.env', 'Execution environment');
  const externalTitle=lz('外部编辑器','External editor');
  const panelsTitle = lz('工作台面板', 'Workbench panels');
  const editorTitle = {directory:directoryTitle, storage:storageTitle, runtime:runtimeTitle, external:externalTitle, panels:panelsTitle}[editor];
  return (
    <>
      <div className="eda-general-settings" data-eda-settings>
        <SettingsRow label={directoryTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="directory" aria-haspopup="dialog" onClick={() => openEditor('directory')}>{tr('wbpanel.settings.editDirectory', 'Set directory')}</Button>
        </SettingsRow>
        <SettingsRow label={storageTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="storage" aria-haspopup="dialog" onClick={() => openEditor('storage')}>{tr('wbpanel.settings.editDirectory', 'Set directory')}</Button>
        </SettingsRow>
        {bindingIssue && <p role="status" className="eda-hint" data-eda-settings-binding>{bindingIssue}</p>}
        <InstalledComponents info={state.settings?.componentSet} />
        <SettingsRow label={runtimeTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="runtime" aria-haspopup="dialog" onClick={() => openEditor('runtime')}>{tr('wbpanel.settings.configure', 'Configure')}</Button>
        </SettingsRow>
        <SettingsRow label={externalTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="external" aria-haspopup="dialog" onClick={()=>openEditor('external')}>
            {state.settings?.externalEditor==='system'?lz('关联应用','Associated app'):state.settings?.externalEditor??'VS Code'}
          </Button>
        </SettingsRow>
        {Array.isArray(state.settings?.['chipgo.ui']?.disabledPanels) && <SettingsRow label={panelsTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="panels" aria-haspopup="dialog"
            onClick={() => openEditor('panels')}>{tr('wbpanel.settings.configure', 'Configure')}</Button>
        </SettingsRow>}
      </div>
      <Modal open={editor !== null} onClose={closeEditor} title={editorTitle}
        closeLabel={tr('wbpanel.settings.close', 'Close')} className="eda-setting-dialog" contentClassName="eda-setting-dialog-content" backdropBlur={false}
        footer={<div className="eda-setting-actions">
          <Button variant="toolbar" className="eda-setting-launch" disabled={busy || storageBusy} onClick={closeEditor}>{tr('wbpanel.settings.close', 'Close')}</Button>
          {editor === 'storage' && storageRestartRequired && <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="storage-relaunch" disabled={storageBusy} onClick={() => void relaunchApp()}>{tr('wbpanel.settings.storageRestart', 'Restart app')}</Button>}
          {editor === 'runtime' && restartPending && runtimeUnchanged ?
            <Button variant="primary" className="eda-setting-button" data-eda-settings-action="restart" disabled={busy} onClick={() => void restartSavedRuntime()}>{lz('重启服务','Restart service')}</Button> :
          <Button variant="primary" className="eda-setting-button" data-eda-settings-action="save" disabled={busy || storageBusy || (editor === 'storage' && storageInfo?.canRelocate !== true)} onClick={() => void (editor === 'storage' ? saveStorageDir() : persist())}>{tr('wbpanel.settings.save', 'Save')}</Button>}
        </div>}>
        <div className="eda-settings-form" data-eda-settings-editor={editor}>
          {editor === 'panels' && <PanelChoices busy={busy} disabledPanels={form.disabledPanels} onChange={disabledPanels => {
            setForm(current => ({...current, disabledPanels}));
            setNote(null);
            setErrors({});
          }}/>}
          {editor==='external'&&<SettingsRow label={externalTitle} inputId="eda-setting-external">
            <select id="eda-setting-external" className="eda-input" value={form.externalEditor} onChange={update('externalEditor')}>
              {['VS Code','GVim','Emacs','system'].map(name=><option key={name} value={name}>{name==='system'?lz('关联应用','Associated app'):name}</option>)}
            </select>
          </SettingsRow>}
          {editor === 'directory' && <DirectorySettingField id="defaultWorkspace" label={directoryTitle} hint={tr('wbpanel.settings.defaultWorkspaceHint', 'Leave empty to use workspaces/default-workspace in your user data directory for new conversations.')} value={form.defaultWorkspace} onChange={update('defaultWorkspace')} onChoose={() => void chooseWorkspace('defaultWorkspace')} disabled={busy} />}
          {editor === 'storage' && <DirectorySettingField id="storageDirectory" label={storageTitle} hint={tr('wbpanel.settings.storageDefault', 'Stores conversations, attachments and preferences. Restart the app after changing this directory.')} value={storageDraft} onChange={event => setStorageDraft(event.target.value)} onChoose={() => void changeStorageDir()} disabled={storageBusy || storageInfo?.canRelocate !== true} />}
          {editor === 'runtime' && <>
            <SettingsRow label={lz('本地工具环境','Local tool environment')} inputId="eda-setting-docker">
              <Input id="eda-setting-docker" className="eda-setting-input" type="text" value="Docker · linux/amd64" readOnly />
            </SettingsRow>
            <SettingsRow stacked label={tr('wbpanel.settings.workspace', 'Tool directory')} inputId="eda-setting-workspace" hint={tr('wbpanel.settings.workspaceHint', 'Directory containing the design tools and scripts. Separate from conversation files.')}>
              <Input id="eda-setting-workspace" aria-describedby="eda-setting-workspace-hint" className="eda-setting-input" type="text" data-eda-setting="workspace" value={form.workspace} onChange={update('workspace')} spellCheck={false} />
              <div className="eda-setting-actions">
                <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="detect-workspace" disabled={busy || detecting} onClick={() => void detectWorkspace()}>{tr('wbpanel.settings.detectWorkspace', 'Auto-detect')}</Button>
                <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="pick-workspace" onClick={() => void chooseWorkspace()}>{tr('wbpanel.action.chooseDir', 'Choose directory')}</Button>
              </div>
            </SettingsRow>
          </>}
          {Object.keys(errors).length > 0 && <ul className="eda-setting-errors" role="alert" data-eda-settings-errors>{Object.entries(errors).map(([field, message]) => <li key={field}>{message}</li>)}</ul>}
          {note && <p className="eda-setting-feedback" role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>}
        </div>
      </Modal>
    </>
  );
}

/** Read-only report/evidence viewer. */
export function ReportModal({report, actions, onClose, onOpenSidebar, onCite, onProbe,onCompare,readerOptions}) {
  const ref = useRef(null);
  const [treeOpen,setTreeOpen]=useState(false);
  useEffect(() => {
    if (report) ref.current?.showModal();
    return () => ref.current?.close();
  }, [report]);
  if (!report) return null;
  const lines = report.field && typeof report.text === 'string' ? report.text.split('\n') : [];
  const field = report.field?.match(/^metrics\[(\d+)\]\.value$/);
  const key = JSON.stringify(report.field?.split('.').at(-1));
  const fieldLines = field ? lines.flatMap((line,index) => /^\s+"value"\s*:/.test(line) ? [index] : []) : [];
  const parents = report.field?.split('.').slice(0,-1) ?? [];
  let first = 0;
  for (const parent of parents) {
    const index = lines.findIndex((line,i) => i >= first && line.includes(`${JSON.stringify(parent)}:`));
    if (index !== -1) first = index;
  }
  const literal = lines.findIndex(line => line.includes(`${JSON.stringify(report.field)}:`));
  const mark = field ? fieldLines[Number(field[1])] : literal >= 0 ? literal : lines.findIndex((line,index) => index >= first && line.includes(`${key}:`));
  return (
    <dialog ref={ref} className="eda-modal" onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby="eda-report-title">
      <header className="eda-modal-head">
        <IconFile size={15} />
        <strong id="eda-report-title" title={report.path}>{report.title}</strong>
        <span className="eda-spacer" />
        <button type="button" className="eda-icon-button" aria-label={tr('wbpanel.report.closeAria', 'Close report')} onClick={onClose}><IconClose size={16} /></button>
      </header>
      {report.status==='ok' ? <ReportReader report={report} fieldLine={mark>=0?mark+1:null} actions={actions} onOpenSidebar={onOpenSidebar} onCite={onCite} onProbe={onProbe} onCompare={onCompare}
        treeOpen={treeOpen} setTreeOpen={setTreeOpen} {...readerOptions}/> :
      <div className="eda-modal-body eda-report-scroll" role="region" aria-labelledby="eda-report-title" tabIndex={0}>
        {report.status === 'loading' && <p className="eda-hint">{tr('wbpanel.report.loading', 'Reading report…')}</p>}
        {report.status === 'error' && <p className="eda-alert">{report.error}</p>}
      </div>}
    </dialog>
  );
}
