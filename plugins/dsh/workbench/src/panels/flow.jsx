import React from 'react';
import {useEffect, useState} from 'react';
import {useViewOption} from '../view-options.js';
import {ColumnLabel, NoResults, RunStatusSurface, StageLedger, TableRegion} from '../surfaces.jsx';
import {DetailButton} from '../details.jsx';
import {TimingPathDetail} from '../timing-details.jsx';
import {RoutingConvergence} from '../routing-convergence.jsx';
import {endpointLabel, issueCategories, markerIssueLocation, prioritizedTimingPaths, timingIssueReports} from '../physical-locations.mjs';
import {tr, lz} from '../i18n.js';
import {acceptanceDetailsMissing, flowPresentation, remoteStatusUnconfirmed, finite, fmt, fmtMetric, fmtDate, fmtDuration, fmtNs, fmtRelativeTime, overviewAcceptanceChecks, issueGroupLabel, physicalViolationCount, stageStates, violationCountLabel} from '../format.mjs';
import {baseName} from '../bridge.js';
import {reportSeverity} from '../reader/report-reader.jsx';
import {IconActivity, IconAlert, IconArrowRight, IconFile, IconFlow, IconBolt, IconWarning} from '../icons.jsx';

import {Card,useActionNote,Note} from '../panels/card.jsx';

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

export function AnalysisResultsPanel({run}) {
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
          <NoResults title={tr('wbpanel.issues.startTitle', 'Start with a run that has evidence')}>
            {lz('开始设计运行后，检查结果会显示在这里。', 'Start a design run to see its check results here.')}
          </NoResults>
        ) : noIssues ? (
          <>
            <div className="eda-empty"><strong>{lz('没有待处理的违例','No open violations')}</strong></div>
            {onAcceptance && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline eda-issue-acceptance-link"
              data-eda-issue-acceptance onClick={onAcceptance}>{tr('mission.action.delivery','View artifacts and acceptance')}<IconArrowRight size={13}/></button>}
          </>
        ) : shown.length === 0 ? (
          <NoResults title={issues.length ? tr('wbpanel.issues.noMatches', 'No matching issues') : tr('wbpanel.issues.noResults', 'No check results yet')}>
            {issues.length ? lz('修改搜索词或切换筛选条件。', 'Change the search term or choose a different filter.') : lz('等相关检查完成后查看结果。', 'Check back when the checks complete.')}
          </NoResults>
        ) : (
          <ul className="eda-issue-list">
            {shown.map(issue => {
              const isTiming = ['setup','hold'].includes(issue.id);
              const timingReport = isTiming ? timingIssueReports(run,issue.id,issue.metric,paths) : null;
              const location = timingReport?.locate ?? markerIssueLocation(run?.engineering?.markers,issue);
              const reportPath = timingReport?.reportPath || issue.reportPath || (isTiming && run?.reportFiles?.find(row=>row.kind==='timing' || /timing|sta|checks/i.test(row.relPath))?.relPath);
              return (
              <li key={issue.id} className={`eda-issue-row is-${issue.severity}`} data-eda-issue={issue.id} data-eda-issue-category={issue.category}>
                <span className="eda-issue-icon" aria-hidden="true">{issue.severity === 'error' ? <IconAlert size={13} /> : <IconWarning size={13} />}</span>
                <div className="eda-issue-body">
                  <div className="eda-issue-title">
                    {issue.title}
                    <span className="eda-pill eda-pill-muted">{issue.category}</span>
                    <span className="eda-pill eda-pill-muted">{issue.severity === 'error' ? tr('wbpanel.filter.error', 'To fix') : tr('wbpanel.filter.pending', 'To verify')}</span>
                  </div>
                  {timingReport ? <dl className="eda-issue-facts" data-eda-issue-timing>
                    <div><dt>WNS</dt><dd>{fmtNs(issue.metric)}</dd></div>
                    <div><dt>TNS</dt><dd>{finite(timingReport.tns) ? fmtNs(timingReport.tns) : '—'}</dd></div>
                    <div><dt>{lz('违例端点','Failing endpoints')}</dt><dd>{finite(timingReport.endpoints) ? fmt(timingReport.endpoints,0) : '—'}</dd></div>
                    <div><dt>{lz('时钟组','Clock group')}</dt><dd>{timingReport.path?.group || '—'}</dd></div>
                    <div className="eda-issue-endpoint"><dt>{lz('最差路径起点','Worst path start')}</dt><dd>{endpointLabel(timingReport.path?.startpoint)}</dd></div>
                    <div className="eda-issue-endpoint"><dt>{lz('最差路径终点','Worst path end')}</dt><dd>{endpointLabel(timingReport.path?.endpoint)}</dd></div>
                  </dl> : <p className="eda-issue-detail">{issue.detail}</p>}
                </div>
                <div className="eda-issue-actions">
                  {onLocate && location && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-issue-locate onClick={()=>onLocate(location.kind,location.value)}>{lz('在版图中定位','Locate in layout')}</button>}
                  {timingReport?.path && <TimingPathDetail row={timingReport.path} id={`issue-path:${issue.id}`} title={lz('显示关键路径','Show critical path')} onOpenReport={onOpenReport}/>}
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
