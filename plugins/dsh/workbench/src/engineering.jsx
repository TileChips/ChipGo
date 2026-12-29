import React, {useState} from 'react';
import {lz} from './i18n.js';
import {useViewOption} from './view-options.js';
import {finite, fmt, fmtDate, fmtMetric, metricUnit, memoryKindLabel, asText, violatesMetric} from './format.mjs';
import {normalizeLayoutName} from './layout-view.mjs';
import {ColumnLabel, NoResults, SectionHeading, ScrollRegion, TableRegion} from './surfaces.jsx';
import {IconWave, IconLayers, IconSettings, IconHistory} from './icons.jsx';
import {endpointLabel, prioritizedTimingPaths, timingPathKind, timingReportLabel} from './physical-locations.mjs';
import {DetailButton, closeWorkbenchDetail} from './details.jsx';
import {WorkbenchSelect} from './workbench-select.jsx';
import {SlackHistogram, TimingPathDetail} from './timing-details.jsx';
import {LayoutViewport} from './layout-surface.jsx';

const value = v => v === null || v === undefined || v === '' ? '—' : typeof v === 'number' ? fmt(v, Number.isInteger(v) ? 0 : 4) : String(v);
const timingMetrics = ['setup','hold','setupTns','holdTns'];
export function EngineeringPanel({run, onOpenReport, mode='flow'}) {
  const facts=run?.engineering || {}, basis=facts.provenance, analysis=run?.attemptRows?.at(-1)?.analysis;
  const timing = (facts.timing || []).filter(row => [...timingMetrics,'setupEndpoints','holdEndpoints','unconstrained'].some(key => finite(row[key])));
  const link=(file,label) => file ? <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>onOpenReport?.(file,label)}>{label || lz('报告','Report')}</button> : '—';
  return <section className="eda-card" data-eda-engineering data-eda-engineering-mode={mode}>
    <SectionHeading title={mode==='flow' ? lz('工具执行','Tool execution') : lz('时序诊断','Timing diagnostics')} icon={mode==='flow' ? IconSettings : IconWave}/>
    {mode==='flow' ? <>
      <div className="eda-row" data-eda-runtime-context>
        {basis && <div className="eda-row eda-runtime-meta">
          <span className="eda-meta-pill">PDK: {value(basis.pdk||analysis?.pdk)}</span>
          <span className="eda-meta-pill">{value(basis.library||analysis?.library)}</span>
          <span className="eda-meta-pill">{value(basis.clock)} ({value(basis.period)} ns)</span>
        </div>}
        <div className="eda-row eda-inline-details">
          {basis?.inputLockPath && link(basis.inputLockPath,lz('输入快照','Input snapshot'))}
          {basis?.configPath && link(basis.configPath,lz('配置','Configuration'))}
          <DetailButton id="runtime-tools" className="eda-btn-sm" title={lz('运行与工具','Runtime and tools')}>
            <dl className="eda-defs">
              <div><dt>{lz('最近响应','Last response')}</dt><dd>{fmtDate(run.heartbeatAt)}</dd></div>
              <div><dt>{lz('阶段时限 (s)','Stage timeout (s)')}</dt><dd>{value(run.provenance?.timeoutSeconds)}</dd></div>
              <div><dt>{lz('内存预算 (MiB)','Memory budget (MiB)')}</dt><dd>{value(run.provenance?.resourceAdmission?.requiredMiB)}</dd></div>
              <div><dt>{lz('执行底座','Harness')}</dt><dd>{value(run.provenance?.harnessVersion)}</dd></div>
              <div><dt>{lz('镜像','Image')}</dt><dd>{value(basis?.image)}</dd></div>
              <div><dt>{lz('任务哈希','Requirement hash')}</dt><dd>{value(basis?.requirementHash)}</dd></div>
              <div><dt>{lz('验收范围','Acceptance scope')}</dt><dd>{value(basis?.acceptanceScope)}</dd></div>
              <div><dt>{lz('插件 SHA256','Plugin SHA256')}</dt><dd>{value(run.provenance?.pluginSha256)}</dd></div>
            </dl><pre className="eda-detail-json">{JSON.stringify(basis?.toolVersions || {},null,2)}</pre>
          </DetailButton>
        </div>
      </div>
      {!!facts.steps?.length && <TableRegion label={lz('工具执行表','Tool execution table')}><table className="eda-table"><thead><tr><th>{lz('工具步骤','Tool step')}</th><th>{lz('状态','Status')}</th><th className="is-num"><ColumnLabel unit="s">{lz('耗时','Duration')}</ColumnLabel></th><th>{lz('报告','Report')}</th></tr></thead><tbody>{facts.steps.map(step=><tr key={step.name}><td>{step.name}</td><td>{step.status==='output-recorded' ? lz('已记录','Recorded') : lz('目录','Directory')}</td><td className="is-num">{fmtMetric(step.seconds,'s',{withUnit:false})}</td><td>{link(step.reportPath)}</td></tr>)}</tbody></table></TableRegion>}
    </> : timing.length > 0 ? <TableRegion data-eda-scroll="timing" label={lz('时序诊断表','Timing diagnostics table')}>
      <table className="eda-table"><thead><tr><th>{lz('分析角','Corner')}</th>
        {['Setup WNS','Hold WNS','Setup TNS','Hold TNS'].map(label=><th className="is-num" key={label}><ColumnLabel unit="ns">{label}</ColumnLabel></th>)}
        <th className="is-num">{lz('违例端点 Setup / Hold','Failing endpoints Setup / Hold')}</th><th className="is-num">{lz('未约束','Unconstrained')}</th>
      </tr></thead><tbody>{timing.map(row=><tr key={row.corner}><td>{row.corner}</td>
        {timingMetrics.map(key=><td className={`is-num${violatesMetric(key,row[key]) ? ' is-bad' : ''}`} key={key}>{fmtMetric(row[key],'ns',{withUnit:false})}</td>)}
        <td className="is-num">{value(row.setupEndpoints)} / {value(row.holdEndpoints)}</td><td className="is-num">{value(row.unconstrained)}</td>
      </tr>)}</tbody></table>
    </TableRegion> : <NoResults title={lz('暂无时序诊断','No timing diagnostics yet')}>
      {lz('当前运行还没有时序指标。时序分析生成报告后可在此查看。','This run has no timing metrics. Check here once timing analysis produces a report.')}
    </NoResults>}
  </section>;
}

export function PhysicalLocations({run,onOpenReport,onLocate,inspection,active}) {
  const facts=run?.engineering || {}, paths=prioritizedTimingPaths(facts.paths), markers=facts.markers || [];
  const selected=inspection.focus;
  const hasHistogram=!!(facts.slackSamples?.length || paths.length);
  const [groupBy,setGroupBy]=useState('path');
  const groups=new Map();
  const matches=(kind,names)=>selected?.kind===kind && typeof selected.label==='string' && names.some(name=>name && normalizeLayoutName(name)===normalizeLayoutName(selected.label));
  paths.forEach((row,index)=>{
    const clock=row.trace?.launchClock?.name, capture=row.trace?.captureClock?.name;
    const group=groupBy==='clock' ? [clock,capture&&capture!==clock?capture:null].filter(Boolean).join(' → ') : row.group;
    const kind=timingPathKind(row);
    const label=`${kind==='setup'?'Setup':kind==='hold'?'Hold':lz('其他路径','Other paths')} (${group || lz('未记录','Unreported')})`;
    if (!groups.has(label)) groups.set(label,[]);
    groups.get(label).push({row,index,kind});
  });
  return <section className="eda-card" data-eda-physical-locations>
    <SectionHeading icon={IconLayers} title={lz('关键路径与物理定位','Critical paths and physical locations')} extra={paths.length + markers.length || undefined}/>
    <div className="eda-location-body">
    {(hasHistogram || inspection.available) && <div className="eda-location-chart">
      {hasHistogram && <SlackHistogram paths={paths} samples={facts.slackSamples}/>}
      {inspection.available && active && <div data-eda-path-layout>
        <div className="eda-location-toolbar"><h3>{lz('版图定位','Layout location')}</h3>
          {selected && <button type="button" className="eda-btn eda-btn-sm eda-btn-text" onClick={inspection.clear}>{lz('清除高亮','Clear highlight')}</button>}
        </div>
        <div className="eda-layout-frame"><LayoutViewport compact viewKey={inspection.key} inspection={inspection}
          onLog={file=>onOpenReport?.(inspection.dir.split('/').at(-1)+'/'+file)}/></div>
        {selected?.partial && <p className="eda-hint">{lz('仅高亮此检查点中可定位的路径对象。','Only path objects found in this checkpoint are highlighted.')}</p>}
      </div>}
    </div>}
    <div className="eda-location-records">
    {!!paths.length && <div className="eda-location-toolbar"><h3>{lz('时序路径','Timing paths')}</h3><WorkbenchSelect id="timingGrouping" label={lz('时序路径分组','Timing path grouping')} className="eda-filter-select" value={groupBy} onChange={setGroupBy} options={[
      {id:'path',label:lz('按路径组','By path group')},{id:'clock',label:lz('按时钟分组','By clock')},
    ]}/></div>}
    {paths.length || markers.length ? <ScrollRegion label={lz('路径与定位记录','Paths and locations')} data-eda-scroll="paths">
      {[...groups].map(([label,rows])=><React.Fragment key={label}>
        <h3 className="eda-path-group">{label}</h3>
        {rows.map(({row,index:i,kind},ordinal)=><article key={i} className="eda-location-row" data-eda-path-kind={kind} data-eda-path-slack={row.slack} data-eda-layout-selected={(selected?.kind==='path' && selected.index===i) || matches('net',row.nets || []) || matches('instance',row.instances || []) || undefined}>
          <div className="eda-location-summary">
            <dl className="eda-location-endpoints">
              <dt>{lz('起点','Startpoint')}</dt><dd title={row.startpoint}>{endpointLabel(row.startpoint)}</dd>
              <dt>{lz('终点','Endpoint')}</dt><dd title={row.endpoint}>{endpointLabel(row.endpoint)}</dd>
            </dl>
            <div className="eda-location-slack">
              <span>{ordinal===0 && Number.isFinite(row.slack) ? lz('最差裕量','Worst slack') : lz('裕量','Slack')}</span>
              <strong className={row.slack < 0 ? 'is-bad' : undefined}>{fmtMetric(row.slack,'ns')}</strong>
            </div>
          </div>
          <dl className="eda-defs eda-location-facts"><div><dt>{lz('分析角','Corner')}</dt><dd>{value(row.corner)}</dd></div><div><dt>{lz('路径类型','Path type')}</dt><dd>{value(row.type)}</dd></div><div><dt>{lz('路径组','Path group')}</dt><dd>{value(row.group)}</dd></div><div><dt>{lz('到达时间','Arrival')}</dt><dd>{fmtMetric(row.arrival,'ns')}</dd></div><div><dt>{lz('要求时间','Required')}</dt><dd>{fmtMetric(row.required,'ns')}</dd></div></dl>
          <div className="eda-row"><TimingPathDetail row={row} id={`timing-path:${i}`}/>{onLocate && (row.nets?.length || row.instances?.length) ? <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>onLocate('path',i)}>{lz('高亮路径','Highlight path')}</button> : null}{row.reportPaths.map(file=><button key={file} title={file} className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>onOpenReport?.(file)}>{timingReportLabel(file)}</button>)}</div>
        </article>)}
      </React.Fragment>)}
      {!!markers.length && <h3 className="eda-path-group">{lz('物理标记','Physical markers')}</h3>}
      {markers.map((row,i)=><article className="eda-location-row" key={`m${i}`} data-eda-layout-selected={matches('net',[row.net]) || matches('instance',[row.instance]) || undefined}>
        {onLocate && ((Number.isFinite(row.x) && Number.isFinite(row.y)) || row.net || row.instance)
          ? <button type="button" className="eda-layout-issue-link" title={lz('在版图中定位','Locate in layout')} onClick={()=>onLocate('marker',i)}><strong>{value(row.rule)}</strong><IconLayers size={14}/></button>
          : <strong>{value(row.rule)}</strong>}
        <dl className="eda-defs eda-location-facts"><div><dt>{lz('层','Layer')}</dt><dd>{value(row.layer)}</dd></div><div><dt>{lz('坐标','Coordinates')} ({metricUnit('um')})</dt><dd>({value(row.x)}, {value(row.y)})</dd></div><div><dt>{lz('网络','Net')}</dt><dd className="is-mono">{value(row.net)}</dd></div><div><dt>{lz('实例','Instance')}</dt><dd className="is-mono">{value(row.instance)}</dd></div></dl>
        {row.reportPath && <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>onOpenReport?.(row.reportPath)}>{lz('报告','Report')}</button>}
      </article>)}
    </ScrollRegion> : <NoResults title={lz('暂无路径或版图标记','No paths or layout markers yet')}>
      {lz('当前运行还没有可定位的记录。可到「产物与报告」查看已生成的文件。','This run has no locations to inspect. Check Artifacts and reports for available files.')}
    </NoResults>}
    </div>
    </div>
  </section>;
}

export function DecisionMemory({memory, run, onOpenReport}) {
  const [query,setQuery]=useViewOption('memoryQuery'), [kind,setKind]=useViewOption('memoryKind');
  const duplicates=new Map();
  const records=(memory?.records||[]).map(row=>{
    let hash=2166136261;
    for(const char of JSON.stringify(row))hash=Math.imul(hash^char.charCodeAt(0),16777619)>>>0;
    const key=hash.toString(36),duplicate=duplicates.get(key)||0;duplicates.set(key,duplicate+1);
    return {row,id:`memory:${key}:${duplicate}`};
  }).reverse();
  const shown=records.filter(({row})=>(kind==='all'||row.kind===kind)&&JSON.stringify(row).toLowerCase().includes(query.toLowerCase()));
  return <section className="eda-card" data-eda-decision-memory data-eda-workbench-memory><SectionHeading title={lz('智能体记忆','Agent memory')} icon={IconHistory}/>
    <div className="eda-row eda-memory-filters"><input className="eda-input" aria-label={lz('搜索工程经验','Search engineering memory')} placeholder={lz('搜索记录','Search records')} value={query} onChange={e=>setQuery(e.target.value)}/><WorkbenchSelect id="memoryKind" label={lz('经验类型','Memory kind')} className="eda-filter-select" value={kind} onChange={setKind} options={[{id:'all',label:lz('全部类型','All types')},...[...new Set(records.map(({row})=>row.kind).filter(Boolean))].map(id=>({id,label:memoryKindLabel(id)}))]}/></div>
    <ScrollRegion label={lz('工程经验记录','Engineering memory records')} data-eda-scroll="memory" className="eda-memory-list">
      {shown.map(({row,id})=><DetailButton key={id} id={id} title={memoryKindLabel(row.kind)} className="eda-memory-entry" trigger={<span className="eda-memory-entry-copy"><strong>{memoryKindLabel(row.kind)}</strong><span className="eda-memory-excerpt">{asText(row.text).slice(0,160)}</span></span>}>
        <dl className="eda-defs"><div><dt>{lz('类型','Type')}</dt><dd>{memoryKindLabel(row.kind)}</dd></div><div><dt>{lz('任务版本','Task version')}</dt><dd>{value(row.taskVersion)}</dd></div><div><dt>{lz('运行 ID','Run ID')}</dt><dd className="is-mono">{value(row.run)}</dd></div><div><dt>{lz('时间','Time')}</dt><dd>{fmtDate(row.at)}</dd></div></dl>
        <p className="eda-memory-fulltext">{asText(row.text)}</p>
        {!!row.evidence?.length&&<h3>{lz('关联文件','Related files')}</h3>}
        <div className="eda-memory-files">{(Array.isArray(row.evidence)?row.evidence:[]).filter(Boolean).map((ref,j)=>{
          const file=typeof ref==='string'?ref:ref.path;
          return <div key={j} className="eda-row"><code>{file||asText(ref)}</code>{file&&(row.run===run?.id||row.run===run?.tag)&&<button className="eda-btn eda-btn-outline" onClick={()=>{closeWorkbenchDetail();onOpenReport?.(file);}}>{lz('查看文件','View file')}</button>}</div>;
        })}</div>
      </DetailButton>)}
      {!shown.length&&<p>{lz('没有匹配的经验记录','No matching memory records')}</p>}
    </ScrollRegion>
  </section>;
}
