import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {AnalysisResultsPanel} from './panels/flow.jsx';
import {Card} from './panels/card.jsx';
import {IconChevronDown, IconClose, IconFile, IconFlow, IconOverview, IconSpec, IconStar} from './icons.jsx';
import {ColumnLabel, NoResults, MetricTile, ScrollRegion, StatusBadge, TableRegion} from './surfaces.jsx';
import {DetailButton, closeWorkbenchDetail} from './details.jsx';
import {lz} from './i18n.js';
import {finite, fmtByUnit, lvsModeLabel, lvsSkipLabel, metricUnit, runBadgeState, statusBadgeLabel, violatesMetric} from './format.mjs';
import {analysisKeyLabel} from './analysis-conditions.jsx';
import {baseName, errorMessage, optimizationStage} from './bridge.js';
import {OptimizationParameters} from './optimization-parameters.jsx';
import {compareStageMetric, latestMetric, optimizationConditions, optimizationRows, optimizationStageLabel, optimizationTargets, quoteRecordedArgv, regressionDirection, stages} from './optimization-model.mjs';
import {Pareto} from './optimization-pareto.jsx';
import {QorTrends, QorTrendLegend} from './qor-trend.jsx';
import {ChartHint} from './chart.jsx';
import {flowStage} from './flow-stages.mjs';
import {useViewOption} from './view-options.js';

const none = '—';
const metricLabels = () => ({
  setup_wns:'Setup WNS', setup_tns:'Setup TNS', hold_wns:'Hold WNS', hold_tns:'Hold TNS',
  setup_endpoints:lz('Setup 违例端点','Setup violating endpoints'), hold_endpoints:lz('Hold 违例端点','Hold violating endpoints'),
  fmax:'Fmax', area:lz('实例面积','Instance area'), cells:lz('标准单元数','Standard cells'),
  clock_skew_setup:lz('Setup 时钟偏差','Setup clock skew'), clock_skew_hold:lz('Hold 时钟偏差','Hold clock skew'),
  wirelength:lz('布线线长','Routed wirelength'), routing_drc_errors:lz('布线 DRC','Routing DRC'),
  antenna_violating_nets:lz('天线违例网络','Antenna violating nets'), antenna_violating_pins:lz('天线违例引脚','Antenna violating pins'),
  total_power:lz('功耗','Power'), klayout_drc_violations:lz('版图 DRC','Layout DRC'), klayout_lvs_match:lz('版图 LVS','Layout LVS'),
});

function valueText(value, unit, signed = false, withUnit = true) {
  if (typeof value === 'boolean') return value ? lz('匹配','Match') : lz('不匹配','Mismatch');
  return fmtByUnit(value,unit,{signed,withUnit});
}
const attemptLabel = row => row.n === null ? lz('运行','Run') : lz(`尝试 #${row.n}`, `Attempt #${row.n}`);
const attemptIdentity = row => attemptLabel(row) + (row.ordinal ? lz(`，运行 ${row.ordinal}`, `, Run ${row.ordinal}`) : '');
const rowLabel = row => `${row.title} (${attemptIdentity(row)})`;
const conditionValue = value => Array.isArray(value) ? value.join(', ') : String(value);
const rawParam = value => typeof value === 'string' ? value : JSON.stringify(value);

function Targets({row, run, targets}) {
  const sameAttempt = row?.runId === run?.id && row?.n === run?.attempts;
  const fmax = latestMetric(row, 'fmax')?.value ?? (sameAttempt ? run?.overviewMetrics?.fmaxHz : null);
  const drc = latestMetric(row, 'klayout_drc_violations')?.value ?? row?.details?.klayoutDrc;
  const lvs = latestMetric(row, 'klayout_lvs_match')?.value ?? (sameAttempt ? run?.lvsPass : null);
  const skipped = lvsSkipLabel(row?.lvsMode);
  const tiles = [
    ['period',lz('目标周期','Target period'),targets.periodNs,'ns'], ['fmax','Fmax',fmax,'Hz'],
    ['area',lz('实例面积','Instance area'),row?.area,'um2',targets.area],
    ['power',lz('功耗','Power'),row?.powerW,'W',targets.powerW],
    ['drc',lz('版图 DRC','Layout DRC'),drc,'count',undefined,violatesMetric('routingDrc',drc) ? 'bad' : undefined],
    ['lvs',lvsModeLabel(row?.lvsMode) ?? lz('版图 LVS','Layout LVS'),lvs,'boolean',undefined,lvs === false ? 'bad' : undefined],
  ];
  return <Card className="eda-opt-section" title={lz('目标与余量','Targets and margins')} icon={IconOverview} data-eda-opt-targets>
    <div className="eda-kpi-grid">
      {tiles.map(([id,label,actual,unit,limit,tone]) => <MetricTile key={id} label={label}
        title={id==='lvs' && skipped ? skipped : undefined}
        value={id==='lvs' && skipped ? <StatusBadge state="skipped" detail={row.lvsMode==='skipped_non_native' ? undefined : skipped}/> : valueText(actual,unit,false,false)}
        unit={finite(actual) ? metricUnit(unit) : undefined}
        tone={finite(limit) && finite(actual) && actual > limit ? 'bad' : tone}>
        {finite(limit) && <>
          <span>{lz('目标','Target')} ≤ {valueText(limit,unit)}</span>
          {finite(actual) && <span className={actual > limit ? 'is-bad' : undefined}>{lz('余量','Margin')} {valueText(limit-actual,unit,true)}</span>}
        </>}
      </MetricTile>)}
    </div>
  </Card>;
}

function Conditions({baseline, candidate}) {
  const {differences,missing} = optimizationConditions(baseline,candidate);
  if (!differences.length && !missing.length) return null;
  return <details className="eda-opt-conditions" data-eda-opt-basis={differences.length ? 'different' : 'unknown'}>
    <summary className="eda-opt-disclosure"><IconChevronDown size={14}/>{differences.length ? lz('条件不同','Different conditions') : lz('条件记录不完整','Incomplete conditions')} <span className="eda-meta-pill">{lz('算术差','Arithmetic differences')}</span></summary>
    {differences.length > 0 && <ul>{differences.map(({key,baseline:before,candidate:after}) => <li key={key}><strong>{analysisKeyLabel(key)}</strong> {conditionValue(before)} → {conditionValue(after)}</li>)}</ul>}
    {missing.length > 0 && <p>{lz('缺少记录：','Missing records: ')}{missing.map(analysisKeyLabel).join(lz('、', ', '))}</p>}
  </details>;
}

function ChangeReason({row, change, onOpen}) {
  if (!change?.reason && !change?.source && !change?.evidence?.length) return none;
  const open = path => {
    closeWorkbenchDetail();
    onOpen(row, {path});
  };
  return <DetailButton id={`optimization-reason:${row.id}`} className="eda-btn-sm eda-opt-reason-button"
    title={`${change.reason ? lz('修改原因','Change reason') : lz('改动记录','Change record')} (${attemptLabel(row)})`}
    trigger={<><IconFile size={14}/>{change.reason ? lz('查看原因','View reason') : lz('查看记录','View record')}</>}>
    {change.reason && <p className="eda-opt-reason-text" data-eda-opt-reason>{change.reason}</p>}
    <div className="eda-row">
      {change.source && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>open(change.source)}>{lz('改动记录','Change record')}</button>}
      {change.evidence?.map((path,index) => <button key={path} type="button" className="eda-btn eda-btn-sm eda-btn-outline"
        title={path} onClick={()=>open(path)}>{lz('关联文件','Related files')} {index+1}</button>)}
    </div>
  </DetailButton>;
}

function Ledger({rows, selected, pinned, toggle, pin, baseline, candidate, onOpen, expanded, expand, compareFailure}) {
  const labels = metricLabels();
  const columns = [['setup','setup_wns','ns','WNS'], ['setupTns','setup_tns','ns','TNS'],
    ['area','area','um2',lz('面积','Area')], ['powerW','total_power','W',lz('功耗','Power')], ['routingDrc','routing_drc_errors','count','DRC']];
  const value = (row, key, metric) => row?.[key] ?? latestMetric(row, metric)?.value ?? (key === 'routingDrc' ? row?.details?.routeDrc : null);
  const multipleRuns = new Set(rows.map(row=>row.runId)).size > 1;
  return <Card className="eda-opt-section" icon={IconSpec} title={lz('实验台账','Experiment ledger')} data-eda-run-comparison
    extra={compareFailure && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" onClick={compareFailure}>
      {lz('与最近的失败尝试比较','Compare with latest failure')}
    </button>}>
    {baseline && candidate && <div className="eda-opt-comparison">
      <div className="eda-opt-pair">
        {[[baseline,lz('基线','Baseline')],[candidate,lz('候选','Candidate')]].map(([row,label])=>
          <span key={row.id} title={rowLabel(row)}><b>{label}</b><span>{row.title}</span><small>{attemptIdentity(row)}</small></span>)}
      </div>
      <Conditions baseline={baseline} candidate={candidate}/>
    </div>}
    <TableRegion className="eda-history-table" label={lz('实验台账表格','Experiment ledger table')}>
      <table className="eda-table eda-opt-ledger"><thead><tr>
        <th scope="col" className="eda-table-selection">{lz('对比','Compare')}</th><th scope="col">{lz('尝试','Attempt')}</th>
        <th scope="col" className="eda-opt-result-cell">{lz('验收','Result')}</th>
        {columns.map(([,key,unit,name]) => <th scope="col" className="is-num" key={key} title={labels[key]}><ColumnLabel unit={unit}>{name}</ColumnLabel></th>)}
        <th scope="col" className="eda-opt-ledger-actions" aria-label={lz('行操作','Row actions')}/>
      </tr></thead><tbody>{rows.map(row => {
        const change = row.optimization?.change, reuse = row.optimization?.reuse;
        const rowName = rowLabel(row);
        const stars = pinned === row.id ? lz('取消固定基线','Unpin baseline') : lz('固定为基线','Pin as baseline');
        const disclosure = expanded.has(row.id) ? lz('收起尝试详情','Collapse attempt details') : lz('展开尝试详情','Expand attempt details');
        const runName = multipleRuns ? `${lz('运行','Run')} ${row.ordinal}: ${row.title}` : row.title;
        return <React.Fragment key={row.id}><tr data-eda-opt-attempt={row.n ?? ''} data-eda-opt-run={row.runId} aria-selected={selected.includes(row.id)}>
          <td className="eda-table-selection"><input className="eda-table-check" type="checkbox" aria-label={`${lz('对比','Compare')} ${rowName}`} checked={selected.includes(row.id)} onChange={() => toggle(row.id)}/></td>
          <th scope="row"><strong>{row.n === null ? attemptLabel(row) : `#${row.n}`}</strong><span className="eda-opt-run-tag" title={runName}>{runName}</span></th>
          <td className="eda-opt-result-cell"><StatusBadge state={runBadgeState(row)} pill detail={row.resultStatus==='PASS_WITH_LIMITATIONS' ? lz('有限制','With limitations') : undefined}/></td>
          {columns.map(([key, metric, unit]) => {
            const actual=value(row,key,metric);
            return <td className={`is-num${violatesMetric(metric,actual) ? ' is-bad' : ''}`} key={key}>{valueText(actual,unit,false,false)}</td>;
          })}
          <td className="eda-opt-ledger-actions"><button className="eda-opt-link eda-opt-pin" type="button" title={stars} aria-label={`${stars}: ${rowName}`} aria-pressed={pinned===row.id} onClick={()=>pin(row.id)}><IconStar size={16}/></button>
            <button className="eda-opt-link eda-opt-expand" type="button" title={disclosure} aria-label={`${disclosure}: ${rowName}`} aria-expanded={expanded.has(row.id)} onClick={()=>expand(row.id)}><IconChevronDown size={15}/></button></td>
        </tr>{expanded.has(row.id) && <tr className="eda-opt-detail-row"><td colSpan={9}>
          <div className="eda-opt-attempt-details" data-eda-opt-attempt-details>
            <div><strong>{lz('参数改动','Parameter changes')}</strong>{Object.keys(change?.params ?? {}).length ? <div className="eda-opt-chips">{Object.entries(change.params).map(([key,val])=><code key={key} title={`${key} = ${rawParam(val)}`}>{key} = {rawParam(val)}</code>)}</div> : <span>{none}</span>}</div>
            <div><strong>{lz('重跑起点','Restart point')}</strong>{reuse?.stage ? <button type="button" className="eda-opt-link" disabled={!reuse.source} onClick={()=>onOpen(row,{path:reuse.source})}>{optimizationStageLabel(reuse.stage)} {lz('检查点','checkpoint')}</button> : <span>{row.optimization?.stages?.synthesis?.status ? lz('从综合开始','From synthesis') : none}</span>}</div>
            <div><strong>{lz('修改原因','Reason')}</strong><ChangeReason row={row} change={change} onOpen={onOpen}/></div>
            <div><strong><ColumnLabel unit="ns">Hold WNS</ColumnLabel></strong><span className={violatesMetric('hold',row.hold) ? 'is-bad' : undefined}>{valueText(row.hold,'ns',false,false)}</span></div>
          </div>
        </td></tr>}</React.Fragment>;
      })}</tbody></table>
    </TableRegion>
  </Card>;
}

function StageDrawer({scope, row, stage, onOpen, onOpenDirectory, onClose}) {
  const [state, setState] = useState({loading:true});
  const root = useRef(null);
  const closeButton = useRef(null);
  useEffect(() => {
    let disposed = false;
    setState({loading:true});
    optimizationStage({...scope,runId:row.runId,attempt:row.n,stage}).then(result => {
      if (!disposed) setState(result.ok ? {files:result.files,directories:result.directories,commands:result.commands} : {error:result.message});
    }, error => { if (!disposed) setState({error:errorMessage(error)}); });
    closeButton.current?.focus({preventScroll:true});
    root.current?.scrollIntoView({block:'nearest',inline:'nearest'});
    return () => {disposed = true;};
  }, [scope.sessionId,scope.cwd,row.runId,row.n,stage]);
  const kinds = {summary:lz('指标','Metrics'),execution:lz('执行记录','Execution'),log:lz('日志','Log'),command:lz('命令记录','Command log'),review:lz('审阅与验收','Review and acceptance'),script:lz('脚本','Script'),report:lz('报告','Report')};
  const [copy, setCopy] = useState('');
  return <section className="eda-opt-drawer" ref={root} aria-label={lz('阶段调试','Stage debugging')} data-eda-opt-drawer={stage} onKeyDown={event => {if (event.key === 'Escape') onClose();}}>
    <header><h3>{optimizationStageLabel(stage)} <span className="eda-meta-pill">{attemptLabel(row)}</span></h3><button ref={closeButton} type="button" className="eda-icon-button" aria-label={lz('关闭阶段报告','Close stage reports')} onClick={onClose}><IconClose size={16}/></button></header>
    {state.loading && <p role="status">{lz('读取阶段报告…','Loading stage reports…')}</p>}
    {state.error && <p role="alert">{state.error}</p>}
    {state.files?.length === 0 && <p>{lz('这个阶段还没有调试文件。','No debug files recorded for this stage.')}</p>}
    {state.files?.length > 0 && <ScrollRegion label={lz('阶段文件','Stage files')} className="eda-opt-files"><ul className="eda-file-list">{state.files.map(entry => <li key={entry.path} className="eda-opt-file-row"><button title={entry.path} type="button" className="eda-opt-link" onClick={() => onOpen(row,entry)}><IconFile size={14}/><span>{baseName(entry.path)}</span></button><small>{kinds[entry.kind]}</small></li>)}</ul></ScrollRegion>}
    {state.directories?.length > 0 && <div className="eda-opt-param-actions">{state.directories.map(entry => <button key={entry.path} type="button" className="eda-btn eda-btn-sm eda-btn-outline" onClick={async()=>{
      try {await onOpenDirectory(row,entry.path);} catch(error){setCopy(errorMessage(error));}
    }}>{entry.kind === 'scripts' ? lz('打开脚本目录','Open scripts folder') : lz('打开报告目录','Open reports folder')}</button>)}</div>}
    {state.commands?.length > 0 && <details><summary className="eda-opt-disclosure"><IconChevronDown size={14}/>{lz('复现命令','Reproduction commands')}</summary><ol className="eda-opt-commands">{state.commands.map((command,index) => {
      const argv = quoteRecordedArgv(command.argv,command.cwd);
      return argv && <li key={index}><code title={argv}>{argv}</code><button type="button" className="eda-btn eda-btn-sm" onClick={async () => {
        try {await navigator.clipboard.writeText(argv);setCopy(lz('已复制','Copied'));} catch(error){setCopy(errorMessage(error));}
      }}>{lz('复制复现命令','Copy command')}</button></li>;
    })}</ol></details>}
    {copy && <p role="status">{copy}</p>}
  </section>;
}

function Matrix({baseline,candidate,activeStage,onOpen,onStage,areaLimit,children}) {
  const labels = metricLabels();
  const [showEmpty,setShowEmpty]=useViewOption('showEmptyQorMetrics');
  const conditions = baseline && optimizationConditions(baseline,candidate);
  const get = (row,stage,metric) => row?.optimization?.stages?.[stage]?.metrics?.[metric];
  function cell(source,row,label,metric) {
    const tone = violatesMetric(metric,source?.value) ? 'is-bad' : undefined;
    return source?.source?.path
      ? <button type="button" className={`eda-opt-link eda-opt-data ${tone ?? ''}`} title={source.source.field ? `${label} (${source.source.field})` : label} onClick={() => onOpen(row,source.source)}>{valueText(source.value,source.unit,false,false)}</button>
      : <span className={tone}>{source ? valueText(source.value,source.unit,false,false) : none}</span>;
  }
  const metricRows=Object.entries(labels).filter(([metric])=>[baseline,candidate].some(row=>stages.some(stage=>{
    const value=get(row,stage,metric)?.value;
    return finite(value) || typeof value==='boolean';
  })));
  const hasData=metricRows.length>0;
  const toggleEmpty=metricRows.length<Object.keys(labels).length && <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet"
    aria-pressed={showEmpty} onClick={()=>setShowEmpty(!showEmpty)}>{lz('显示空指标','Show empty metrics')}</button>;
  if (!hasData && !showEmpty) return <Card className="eda-opt-section" title={lz('各阶段 QoR','QoR by stage')} icon={IconFlow}
    extra={toggleEmpty} data-eda-opt-matrix="empty">
    <NoResults title={lz('暂无阶段指标','No stage metrics yet')}>
      {lz('所选尝试没有记录阶段指标。可切换到已有报告的尝试，或等待当前阶段完成。','The selected attempts have no stage metrics. Select an attempt with reports or wait for the current stage to finish.')}
    </NoResults>
    {candidate?.n && <div className="eda-row">
      {stages.filter(stage=>Object.hasOwn(candidate.optimization?.stages ?? {},stage)).map(stage=>
        <button key={stage} type="button" className="eda-btn eda-btn-sm eda-btn-outline" aria-expanded={activeStage===stage}
          onClick={event=>onStage(candidate,stage,event.currentTarget)}>{optimizationStageLabel(stage)}</button>)}
    </div>}
    {children}
  </Card>;
  return <Card className="eda-opt-section" title={lz('各阶段 QoR','QoR by stage')} icon={IconFlow}
    legend={hasData?<QorTrendLegend baseline={baseline} candidate={candidate}/>:null}
    extra={toggleEmpty} data-eda-opt-matrix={baseline ? 'comparison' : 'single'}>
    {hasData && <QorTrends baseline={baseline} candidate={candidate} areaLimit={areaLimit}/>}
    <TableRegion className="eda-opt-matrix-scroll" label={lz('阶段指标表格','Stage metrics table')}><table className="eda-table eda-opt-matrix"><thead><tr><th scope="col">{lz('指标','Metric')}</th>{stages.map(stage => <th scope="col" className="is-num" key={stage}>
      <button type="button" className="eda-opt-link eda-opt-stage-action" disabled={!candidate?.n} title={optimizationStageLabel(stage)} aria-label={optimizationStageLabel(stage)} aria-expanded={activeStage === stage} onClick={event => onStage(candidate,stage,event.currentTarget)}>{flowStage(stage).short}{candidate?.n && <IconChevronDown size={12}/>}</button>
      {(candidate?.optimization?.stages?.[stage]?.status === 'reused' || baseline?.optimization?.stages?.[stage]?.status === 'reused') && <small>{lz('复用','Reused')}</small>}
    </th>)}</tr></thead><tbody>{(showEmpty?Object.entries(labels):metricRows).map(([metric,label]) => {
      const beforeLabel = metric==='klayout_lvs_match' ? lvsModeLabel(baseline?.lvsMode) ?? label : label;
      const afterLabel = metric==='klayout_lvs_match' ? lvsModeLabel(candidate?.lvsMode) ?? label : label;
      const matched = conditions?.matched && (metric !== 'total_power' || conditions.matchedPower);
      const data = stages.map(stage => {
        const before=get(baseline,stage,metric), after=get(candidate,stage,metric);
        return {stage,before,after,...compareStageMetric(before,after,matched,metric)};
      });
      const first = data.find(item => item.regressed)?.stage;
      const unit = data.find(item=>item.after || item.before);
      const metricLabel = !baseline || beforeLabel===afterLabel ? afterLabel : label;
      return <tr key={metric} data-eda-opt-metric={metric}><th scope="row"><ColumnLabel unit={(unit?.after ?? unit?.before)?.unit}>{metricLabel}</ColumnLabel></th>{data.map(({stage,before,after,delta,comparable,regressed}) => {
        const tip={title:attemptLabel(candidate)+' · '+optimizationStageLabel(stage),lines:[
          lz('基线','Baseline')+' '+beforeLabel+' '+valueText(before?.value,before?.unit),
          lz('候选','Candidate')+' '+afterLabel+' '+valueText(after?.value,after?.unit),
          ...(!comparable && finite(delta)?[lz('条件不同或数据不完整，显示算术差','Arithmetic difference with different or incomplete conditions')]:[]),
        ]};
        const improved=comparable && regressionDirection[metric] && finite(delta) && Math.abs(delta)>1e-9 && !regressed;
        const difference=finite(delta)?`Δ ${valueText(delta,after.unit,true,false)}`:`Δ ${none}`;
        return <td key={stage} className="is-num" data-eda-opt-stage={stage} data-eda-opt-regression={first === stage ? '' : undefined}>
          {baseline && (before || after) ? <ChartHint tip={tip}>
            <div className="eda-opt-cell">
              {cell(after,candidate,lz('候选','Candidate'),metric)}
              <small className={regressed?'is-bad':improved?'is-good':undefined}>
                {(regressed || improved) && <span>{regressed?lz('退化','Worse'):lz('改善','Better')}</span>}
                {difference}
                {before?.source?.path && <button type="button" className="eda-opt-link eda-opt-baseline-source"
                  aria-label={lz('查看基线报告','Open baseline report')} onClick={()=>onOpen(baseline,before.source)}><IconFile size={11}/></button>}
              </small>
            </div>
          </ChartHint> : cell(after,candidate,afterLabel,metric)}
        </td>;
      })}</tr>;
    })}</tbody></table></TableRegion>
    {children}
  </Card>;
}


export function Optimization({run,runs,task,spec,scope,baselineRunId,actions,onOpen,onOpenDirectory,active}) {
  const rows = useMemo(() => optimizationRows(runs,run.id),[runs,run.id]);
  const initial = rows.find(row => row.runId === run.id) ?? rows[0];
  const failed = row => row?.verdictPassed===false || row?.state==='failed';
  const suggested = baselineRunId ? rows.find(row => row.runId === baselineRunId)
    : failed(initial) ? rows.find(row=>row.id!==initial.id && row.verdictPassed===true) : null;
  const [pinId, setPin] = useState(null);
  const [chosen, setChosen] = useState(null);
  const [expanded,setExpanded] = useState(new Set());
  const [drawer, setDrawer] = useState(null);
  const sourceButton = useRef(null);
  const parameterActions = useRef(null);
  const byId = id => rows.find(row => row.id === id);
  const pinned = pinId === null ? suggested : byId(pinId);
  const selected = (chosen ?? [pinned?.id,initial?.id]).filter((id,index,array) => id && byId(id) && array.indexOf(id) === index);
  const baseline = selected.length === 2 ? byId(selected.includes(pinned?.id) ? pinned.id : selected[0]) : null;
  const candidate = byId(selected.find(id => id !== baseline?.id)) ?? initial;
  const lastFailure = rows.filter(row=>row.id!==candidate?.id && failed(row)).sort((a,b)=>String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
  const compareFailure = lastFailure && baseline?.id!==lastFailure.id ? ()=>{setPin(lastFailure.id);setChosen([lastFailure.id,candidate.id]);} : null;
  function expand(id,value) {
    setExpanded(previous=>{
      const next = new Set(previous);
      if (value ?? !previous.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  function toggle(id) {
    if (selected.includes(id)) setChosen(selected.filter(key => key !== id));
    else if (selected.length < 2) setChosen([...selected,id]);
    else setChosen([selected.includes(pinned?.id) ? pinned.id : selected[1], id]);
  }
  function pin(id) {
    const next = pinned?.id === id ? '' : id;
    setPin(next);
    setChosen(next ? [...new Set([id,candidate?.id].filter(Boolean))] : selected);
  }
  function openStage(row,stage,button = null) {
    sourceButton.current = button;
    setDrawer(previous => button && previous?.id === row.id && previous.stage === stage ? null : {id:row.id,stage});
  }
  useLayoutEffect(() => {
    actions.current = args => {
      if (['optimization-parameters-open','optimization-parameter-edit','optimization-parameters-reset'].includes(args.action)) return parameterActions.current?.(args);
      if (args.action === 'optimization-compare-failure') {
        if (!compareFailure) throw Error(lz('没有其他失败尝试可对比','No other failed attempt to compare'));
        compareFailure();
        return {runId:lastFailure.runId,attempt:lastFailure.n};
      }
      const row = rows.find(item=>item.runId === args.runId && item.n === args.attempt);
      if (!row) throw Error(lz('未找到当前会话的尝试','Attempt was not found in this conversation'));
      if (args.action === 'optimization-select') toggle(row.id);
      if (args.action === 'optimization-pin') pin(row.id);
      if (args.action === 'optimization-expand') expand(row.id,args.expanded);
      if (args.action === 'optimization-stage') openStage(row,args.qorStage);
      if (args.action === 'optimization-source') {
        const source = row.optimization?.stages?.[args.qorStage]?.metrics?.[args.qorMetric]?.source;
        if (!source?.path) throw Error(lz('该指标没有可打开的来源文件','This metric has no source to open'));
        return Promise.resolve(onOpen(row,source)).then(result=>{
          if (result?.error) throw Error(result.error);
          return result;
        });
      }
      return {runId:row.runId,attempt:row.n};
    };
    return () => {actions.current = null;};
  });
  if (!candidate) return null;
  const drawerRow = drawer && byId(drawer.id);
  const candidateRun = runs.find(item=>item.id === candidate.runId && item.attempts === candidate.n);
  const targets=optimizationTargets(candidate,run,task,spec);
  return <div className="eda-opt" data-eda-opt-candidate={candidate.n ?? ''} data-eda-opt-baseline={baseline?.n ?? ''}>
    <Targets row={candidate} run={run} targets={targets}/>
    <Ledger rows={rows} pinned={pinned?.id} selected={selected} baseline={baseline} candidate={candidate} toggle={toggle} pin={pin} onOpen={onOpen}
      expanded={expanded} expand={expand} compareFailure={compareFailure}/>
    <Matrix baseline={baseline} candidate={candidate} activeStage={drawerRow?.id === candidate.id ? drawer.stage : null}
      onStage={openStage} onOpen={onOpen} areaLimit={targets.area}>
      {drawerRow && <StageDrawer key={`${drawerRow.id}/${drawer.stage}`} scope={scope} row={drawerRow} stage={drawer.stage} onOpen={onOpen} onOpenDirectory={onOpenDirectory} onClose={() => {setDrawer(null);sourceButton.current?.focus();}}/>}
    </Matrix>
    <Pareto rows={rows} selected={selected} toggle={toggle} rowLabel={rowLabel} targets={targets}
      stateText={row=>statusBadgeLabel(runBadgeState(row))}/>
    {candidateRun?.power?.corners?.length > 0 && <AnalysisResultsPanel run={candidateRun}/>}
    <OptimizationParameters key={candidate.id} scope={scope} candidate={candidate} runState={candidateRun?.state}
      parameterActions={parameterActions} active={active}/>
  </div>;
}
