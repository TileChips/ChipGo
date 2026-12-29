import React, {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {IconArrowRight, IconFile, IconFlow, IconTag} from './icons.jsx';
import {lz} from './i18n.js';
import {attemptList, fmtByUnit, fmtDate, stageStates} from './format.mjs';
import {attemptLabel, clockDuration, executionBadgeState, executionEventTitle, executionMetrics, executionStatusLabel, phaseLabel, verifierVerdictLabel} from './execution-format.mjs';
import {StatusBadge} from './surfaces.jsx';
import {executionWidths, inspectExecution, organizeExecution} from './execution-swimlane-model.mjs';
import {ChartHint, ChartMark, useChartWidth} from './chart.jsx';
import {chartScale, chartStatus} from './chart-spec.mjs';

const labels = {
  stage:['执行阶段','Stage'], operation:['运行操作','Operation'], decision:['审阅决策','Review decision'],
  probe:['探针','Probe'], repair:['修复与重启','Repair and restart'], reuse:['检查点复用','Checkpoint reuse'],
  failure:['失败','Failure'], gap:['无记录','Unrecorded'],
};
const markOf = event => event.status === 'failed' ? 'failure' : event.kind;
const durationLabel = ms => ms > 0 && ms < 1000 ? `${Math.round(ms)} ms` : clockDuration(ms / 1000);
const elapsed = (column, at) => durationLabel(Math.max(0, at - column.start));
const unknownTime = () => lz('时间未知','Time unknown');
const rangeLabel = (column, start, end) => {
  const from = elapsed(column, start);
  const to = elapsed(column, end);
  if (end <= start) return from;
  return from === to ? `${from} (${durationLabel(end - start)})` : `${from} – ${to}`;
};
const eventTime = (column, entry) => entry.event.timingSource === 'attempt-start'
  ? unknownTime() : rangeLabel(column, entry.start, entry.end);
const fraction = (column, at) => column.duration ? (at - column.start) / column.duration * 100 : 0;
const rangeStyle = (column, start, end) => ({
  '--event-start':`${fraction(column, start)}%`,
  '--event-length':`${fraction(column, end) - fraction(column, start)}%`,
});
const ticksFor = (duration,step,width) => {
  if(duration<=0)return [0];
  const ticks=[0];
  for(let tick=step;tick<duration;tick+=step){
    // The final label is right-aligned. Leave room for its full width.
    const endLabelSpace=Math.max(64,(durationLabel(duration).length+durationLabel(tick).length/2)*7+6);
    const room=width*(tick-ticks.at(-1))/duration>=42 && width*(duration-tick)/duration>=endLabelSpace;
    if(room && durationLabel(tick)!==durationLabel(duration))ticks.push(tick);
  }
  // Short attempts share the same scale. The heading already gives the full
  // duration when the axis cannot fit both edge labels without overlap.
  if(width>=(durationLabel(0).length+durationLabel(duration).length)*7+8)ticks.push(duration);
  return ticks;
};

const labelWidth = 176;
const zoomSteps = [50, 75, 100, 125, 150, 200, 300, 400, 600, 800];

function TimelineZoom({scrollRef, zoom, setZoom}) {
  const anchor = useRef(null);
  const index = zoomSteps.indexOf(zoom);
  const change = (next, pointerX) => {
    const view = scrollRef.current;
    if (!view || !next || next === zoom) return;
    // Pin the same elapsed time, even when a short attempt hits its minimum column width.
    const bounds = view.getBoundingClientRect();
    const x = Math.max(bounds.left + labelWidth, pointerX ?? (bounds.left + labelWidth + bounds.right) / 2);
    const axes = [...view.querySelectorAll('.eda-execution-axis')];
    const axis = axes.find(node => node.getBoundingClientRect().right >= x) ?? axes.at(-1);
    if (axis) {
      const {left, width} = axis.getBoundingClientRect();
      anchor.current = {axis, x, fraction: Math.max(0, Math.min(1, (x - left) / width))};
    }
    setZoom(next);
  };
  useLayoutEffect(() => {
    if (!anchor.current) return;
    const {axis, x, fraction} = anchor.current;
    const {left, width} = axis.getBoundingClientRect();
    scrollRef.current.scrollLeft += left + width * fraction - x;
    anchor.current = null;
  }, [zoom, scrollRef]);
  useEffect(() => {
    const view = scrollRef.current;
    let delta = 0;
    const wheel = event => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      delta += event.deltaY;
      if (Math.abs(delta) >= 12) {
        change(zoomSteps[index - Math.sign(delta)], event.clientX);
        delta = 0;
      }
    };
    view.addEventListener('wheel', wheel, {passive:false});
    return () => view.removeEventListener('wheel', wheel);
  }, [scrollRef, index]);
  const out = lz('缩小时间轴','Zoom out');
  const reset = lz('重置时间轴缩放','Reset timeline zoom');
  const expand = lz('放大时间轴','Zoom in');
  return <div className="eda-execution-zoom" role="group" aria-label={lz('时间轴缩放','Timeline zoom')}>
    <button type="button" aria-label={out} title={out} disabled={!index} onClick={() => change(zoomSteps[index-1])}>−</button>
    <button type="button" aria-label={reset + ', ' + zoom + '%'} title={reset}
      onClick={() => { setZoom(100); scrollRef.current.scrollLeft = 0; }}>{zoom}%</button>
    <button type="button" aria-label={expand} title={expand} disabled={index === zoomSteps.length-1}
      onClick={() => change(zoomSteps[index+1])}>+</button>
  </div>;
}

function Gridlines({column}) {
  return column.ticks.map(tick=><span className="eda-execution-gridline" aria-hidden="true" key={tick}
    style={{left:`${fraction(column,column.start+tick)}%`}}/>);
}

function ExecutionMark({mark, inTrack = false}) {
  if (mark === 'reuse') return <IconTag className="eda-execution-tag-icon" data-mark={mark} size={12} strokeWidth="2.2"/>;
  return <i aria-hidden="true" data-mark={inTrack ? undefined : mark}/>;
}

function AttemptHeading({column,row}) {
  if(column.attempt==null)return <span className="eda-execution-attempt-title">{lz('运行','Run')}</span>;
  const status=chartStatus(row?.verdictPassed,row?.state);
  const verdict=status==='pass'?lz('通过','Pass'):status==='fail'?lz('未通过','Fail'):lz('待验收','Pending acceptance');
  const duration=column.duration>0?column.duration:Number.isFinite(row?.seconds)?row.seconds*1000:null;
  const title=attemptLabel(column.attempt);
  const details=[verdict];
  if(duration!=null)details.push(durationLabel(duration));
  for(const [key,label,unit] of [['setup','Setup WNS','ns'],['hold','Hold WNS','ns'],['area',lz('实例面积','Instance area'),'um2'],
    ['powerW',lz('功耗','Power'),'W'],['violations',lz('违例','Violations'),'count']]){
    if(Number.isFinite(row?.[key]))details.push(label+' '+fmtByUnit(row[key],unit));
  }
  return <ChartHint tip={{title,lines:details}}>
    <span className="eda-execution-attempt-title">
      {title}<svg width="13" height="12" className="eda-execution-result-mark" role="img" aria-label={verdict}><ChartMark shape={status} x={6.5} y={6} r={3.5}/></svg>
      {duration!=null && <span>{durationLabel(duration)}</span>}
      {Number.isFinite(row?.setup) && <span className={row.setup<0?'is-bad':undefined}>WNS {fmtByUnit(row.setup,'ns')}</span>}
    </span>
  </ChartHint>;
}

function Inspection({column, entry, gap, before, after, onOpenReport, onCall}) {
  const item = entry?.event;
  const heading = item ? executionEventTitle(item) : lz(...labels.gap);
  const context = attemptLabel(column.attempt);
  const {start, end} = entry ?? gap;
  const gapStage = gap && before?.stage === after?.stage ? before?.stage : null;
  const mark = item ? markOf(item) : 'gap';
  return <div className="eda-execution-inspection" data-eda-execution-inspection={item?.id || 'gap'}
    data-execution-phase={item?.stage || undefined}>
    <div className="eda-execution-inspection-head">
      <span className="eda-execution-inspection-glyph" data-mark={mark} aria-hidden="true"><ExecutionMark mark={mark}/></span>
      <strong>{heading}</strong>
      <span>{context}</span>
      {item?.stage && item.kind !== 'stage' && <span className="eda-execution-stage-tag"
        data-execution-phase={item.stage}>{phaseLabel(item.stage)}</span>}
      {gapStage && <span title={lz('前后两条记录的阶段','Stage of the surrounding records')}>{phaseLabel(gapStage)}</span>}
      {item && <StatusBadge state={executionBadgeState(item.status)} detail={executionStatusLabel(item.status)} pill/>}
      <span className="eda-execution-time">{entry ? eventTime(column, entry) : rangeLabel(column, start, end)}</span>
      {item && executionMetrics(item.metrics).map(metric => <span className="eda-execution-value" key={metric}>{metric}</span>)}
    </div>
    {gap && (before || after) && <p className="eda-execution-neighbors">
      {before && <span><small>{lz('上条记录','Previous record')}</small>{executionEventTitle(before)}</span>}
      {after && <span><small>{lz('下条记录','Next record')}</small>{executionEventTitle(after)}</span>}
    </p>}
    {item?.sourceAttempt && <p>{lz('检查点来源：', 'Checkpoint from: ')}{attemptLabel(item.sourceAttempt)}</p>}
    {item?.timingSource === 'attempt-start' && <p>{lz('未记录复用时刻，标记放在本次尝试的首条记录处，不增加耗时。','Reuse time was not recorded. This marker is placed at the first event and adds no time.')}</p>}
    {item?.timingSource === 'tool-artifact' && <p>{lz('用时来自工具记录，结束时间来自产物。','Timing from the tool record and output timestamp.')}</p>}
    {item?.verdict && <p>{verifierVerdictLabel(item.verdict)}</p>}
    {item?.reason && <details className="eda-record-details"><summary>{lz('原始输出','Raw output')}</summary><p>{item.reason}</p></details>}
    {item?.operationId && <details className="eda-record-details"><summary>{lz('详细信息','Details')}</summary>
      <p>{lz('操作 ID','Operation ID')} <code className="eda-execution-operation-id">{item.operationId}</code></p>
    </details>}
    {(item?.evidencePath || item?.callId) && <div className="eda-execution-call-actions">
      {item.evidencePath && <button type="button" className="eda-execution-text-button" onClick={() => void onOpenReport(item)}>
        <IconFile size={14} /> {lz('打开报告','Open report')}
      </button>}
      {item.callId && <button type="button" className="eda-execution-text-button" onClick={() => void onCall(item)}>
        <IconArrowRight size={14} /> {lz('定位工具调用','Locate tool call')}
      </button>}
    </div>}
  </div>;
}

export function ExecutionSwimlane({run, onEvent, onOpenReport, onCall}) {
  const [cursor, setCursor] = useState(null);
  const [selected, setSelected] = useState(null);
  const timeline = run?.executionTimeline;
  const events = timeline?.events;
  const started = typeof run?.startedAt === 'string' ? Date.parse(run.startedAt) : run?.startedAt;
  const completed = typeof run?.completedAt === 'string' ? Date.parse(run.completedAt) : run?.completedAt;
  const origin = Number.isFinite(started) ? started : events?.[0]?.startedAt ?? 0;
  const sampledAt = timeline?.sampledAt ?? origin;
  const [scrollRef,width]=useChartWidth(!!events?.length);
  const [zoom,setZoom]=useState(100);
  const attemptMetrics=useMemo(()=>attemptList(run),[run]);
  const {attempts:observed, rows} = useMemo(() => organizeExecution(events || [], stageStates(run).map(stage => stage.key), sampledAt),
    [events, run, sampledAt]);
  const raw=[...observed,...attemptMetrics.filter(row=>!observed.some(column=>column.attempt===row.n)).map(row=>({
    attempt:row.n,start:0,end:0,duration:0,coverage:[],entries:[],lanes:new Map(),
  }))].sort((a,b)=>(a.attempt??0)-(b.attempt??0));
  const widths=executionWidths(raw.map(column=>column.duration),width-labelWidth,zoom/100);
  const longestSeconds=Math.max(1,...raw.map(column=>column.duration/1000));
  const sharedStep=chartScale([0,longestSeconds*100/zoom],{integer:true}).step*1000;
  const attempts=raw.map((column,index)=>{
    const {track}=widths[index];
    return {...column,track,ticks:ticksFor(column.duration,sharedStep,track)};
  });
  const columns = new Map(attempts.map(column => [column.attempt, column]));
  const entries = new Map(attempts.flatMap(column => column.entries.map(entry => [entry.event.id, {column,entry}])));
  const currentColumn = cursor && columns.get(cursor.attempt);
  const active = (cursor?.id ? entries.get(cursor.id) :
    currentColumn && {column:currentColumn, ...inspectExecution(currentColumn, cursor.time, cursor.stage)}) ??
    entries.get(events?.findLast(event => event.kind === 'decision' && event.decision)?.id ?? events?.at(-1)?.id);
  const inspectEntry = id => setCursor(current => current?.id === id ? current : {id});
  const inspectTime = (column, time, stage) => {
    const match = inspectExecution(column, time, stage);
    if (match.entry) return inspectEntry(match.entry.event.id);
    if (match.gap) setCursor(current => current?.attempt === column.attempt && current.gapStart === match.gap.start
      ? current : {attempt:column.attempt,time,stage,gapStart:match.gap.start});
  };
  const hover = (mouse, column, stage) => {
    if (mouse.pointerType === 'touch') return;
    const eventId = mouse.target.closest('[data-eda-execution-event]')?.dataset.edaExecutionEvent;
    if (eventId) return inspectEntry(eventId);
    const bounds = mouse.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (mouse.clientX - bounds.left) / Math.max(1, bounds.width)));
    inspectTime(column, column.start + ratio * column.duration, stage);
  };
  const open = event => {
    setSelected(event.id);
    inspectEntry(event.id);
    return onEvent(event);
  };
  return <section className="eda-card eda-execution-timeline" data-eda-execution-timeline={timeline?.runId ?? ''}>
    <header className="eda-card-head eda-execution-timeline-heading">
      <span className="eda-card-head-icon"><IconFlow size={16} /></span>
      <h2>{lz('执行轨迹','Execution timeline')}</h2>
      {origin > 0 && <span className="eda-card-extra">
        <time className="eda-meta-pill" dateTime={new Date(origin).toISOString()}>
          {lz('开始于 ','Started ')}{fmtDate(origin)}
          {Number.isFinite(started) && Number.isFinite(completed) && completed >= started &&
            lz(' · 总用时 ',' · Total ')+durationLabel(completed - started)}
        </time>
      </span>}
    </header>
    {!events?.length ? <>
      <div className="eda-empty"><strong>{lz('此运行尚无带时间戳的执行记录。','This run has no timestamped execution records yet.')}</strong></div>
      {!!attempts.length && <div className="eda-execution-legend">{attempts.map(column=><AttemptHeading key={column.attempt}
        column={column} row={attemptMetrics.find(row=>row.n===column.attempt)}/>)}</div>}
    </> : <>
      <div className="eda-execution-legend">
        {Object.entries(labels).map(([mark,label]) => <span key={mark}><ExecutionMark mark={mark}/>{lz(...label)}</span>)}
        <TimelineZoom scrollRef={scrollRef} zoom={zoom} setZoom={setZoom}/>
      </div>
      <div className="eda-data-surface eda-execution-chart-scroll" tabIndex={0} role="region" ref={scrollRef} data-execution-scale="shared"
        style={{'--execution-label-width':labelWidth+'px'}}
        aria-label={lz('按阶段对照各次尝试','Compare attempts by stage')}>
        <table className="eda-execution-chart" style={{inlineSize:Math.max(width,labelWidth+widths.reduce((sum,item)=>sum+item.column,0))}}>
          <colgroup><col style={{width:labelWidth}}/>{widths.map((item,index)=>
            <col key={index} style={{width:index===widths.length-1?'auto':item.column}}/>)}</colgroup>
          <thead><tr>
            <th scope="col" className="eda-execution-stage-column">{lz('阶段','Stage')}</th>
            {attempts.map(column => <th scope="col" key={column.attempt} data-eda-execution-attempt={column.attempt ?? 'run'}>
              <AttemptHeading column={column} row={attemptMetrics.find(row=>row.n===column.attempt)}/>
              <div className="eda-execution-axis" aria-label={lz('本次尝试的用时','Elapsed time for this attempt')}
                style={{inlineSize:column.track}} onPointerMove={event => hover(event, column)}>
                {column.ticks.map(tick=><span key={tick} style={{left:`${fraction(column,column.start+tick)}%`}}>
                  {durationLabel(tick)}</span>)}
              </div>
            </th>)}
          </tr></thead>
          <tbody>
            <tr className="eda-execution-overview">
              <th scope="row" className="eda-execution-stage-column"><span className="eda-execution-lane-label">
                {lz('时段总览','Time coverage')}
              </span></th>
              {attempts.map(column => <td key={column.attempt}>
                <div className="eda-execution-tracks eda-execution-track" style={{inlineSize:column.track}} onPointerMove={event => hover(event,column)}>
                  <Gridlines column={column}/>
                  {column.coverage.map(({start,end,entry}) => {
                    const style = rangeStyle(column,start,end);
                    if (entry) return <span className="eda-execution-coverage" key={start} style={style}
                      data-mark={markOf(entry.event)} aria-hidden="true" />;
                    const title = lz(...labels.gap) + ': ' + rangeLabel(column,start,end);
                    const preview = () => inspectTime(column,(start+end)/2);
                    return <button type="button" className="eda-execution-coverage" key={start} data-mark="gap"
                      style={style} aria-label={title} onFocus={preview} onClick={preview} />;
                  })}
                </div>
              </td>)}
            </tr>
            {rows.map(stage => <tr key={stage} className="eda-execution-lane" data-eda-execution-lane={stage ?? 'run'}>
              <th scope="row" className="eda-execution-stage-column">
                <span className="eda-execution-lane-label">{phaseLabel(stage)}</span>
              </th>
              {attempts.map(column => <td key={column.attempt}>
                <div className="eda-execution-tracks" style={{inlineSize:column.track}} onPointerMove={event => hover(event,column,stage)}>
                  {(column.lanes.get(stage) ?? [{entries:[]}]).map(({entries:items}, index) => <div className="eda-execution-track" key={index}>
                    <Gridlines column={column}/>
                    {items.map(entry => {
                      const {event,start,end} = entry;
                      const title = [executionEventTitle(event), executionStatusLabel(event.status), attemptLabel(column.attempt),
                        eventTime(column,entry)].join(lz('，', ', '));
                      return <button type="button" className="eda-execution-event" data-eda-execution-event={event.id} key={event.id}
                        data-execution-phase={event.stage} data-execution-status={event.status} data-mark={markOf(event)}
                        data-interval={event.kind === 'stage' || undefined}
                        data-timed-operation={event.kind !== 'stage' && end > start || undefined}
                        data-inspected={active?.entry?.event.id === event.id || undefined}
                        aria-label={title} aria-pressed={selected === event.id} style={rangeStyle(column,start,end)}
                        onFocus={() => inspectEntry(event.id)} onPointerEnter={mouse => {
                          if (mouse.pointerType !== 'touch') inspectEntry(event.id);
                        }} onClick={() => void open(event)}>
                        <ExecutionMark mark={markOf(event)} inTrack/>
                      </button>;
                    })}
                  </div>)}
                </div>
              </td>)}
            </tr>)}
          </tbody>
        </table>
      </div>
      {active && (active.entry || active.gap) && <Inspection {...active} onOpenReport={onOpenReport} onCall={onCall} />}
      {timeline.truncated && <p className="eda-execution-note">{lz('显示最近的执行记录。','Showing the most recent execution records.')}</p>}
    </>}
    {timeline?.untimedEvents?.length > 0 && <details className="eda-record-details">
      <summary>{unknownTime()} ({timeline.untimedEvents.length})</summary>
      <p>{lz('记录缺少时间或超出运行范围，未计入时间轴。','Missing or out-of-range timestamps are excluded from the timeline.')}</p>
      {timeline.untimedEvents.map(item => <div key={item.id} className="eda-execution-call-actions">
        <span>{attemptLabel(item.attempt)} · {executionEventTitle(item)}{item.kind === 'reuse' && ' · '+phaseLabel(item.stage)}</span>
        {item.evidencePath && <button type="button" className="eda-execution-text-button" onClick={() => void onOpenReport(item)}>
          <IconFile size={14}/> {lz('打开报告','Open report')}
        </button>}
      </div>)}
    </details>}
  </section>;
}
