import React, {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {readWorkbenchSummary} from './bridge.js';
import {sameSessionId} from '../../shared/session-id.cjs';
import {normalizeRunState, overviewProgress, pipelineProgress, stageStates} from './format.mjs';
import {lz} from './i18n.js';
import {IconActivity, IconChevronDown, IconFlow} from './icons.jsx';
import {attemptLabel, clockDuration, decisionLabel, executionBadgeState, executionStatusLabel, phaseLabel, stageBands, toolExecutionModel} from './execution-format.mjs';
import {SurfacePicker} from './surface-picker.jsx';
import {ConversationSidebarToggle} from './surface-header-actions.jsx';
import {ProgressRing, StatusBadge} from './surfaces.jsx';

export function createConversationExecutionFeed(navigation, cwdFor) {
  const listeners = new Set();
  const empty = {sessionId:null, run:null, byCall:new Map()};
  let snapshot = empty;
  let serialized, timer, generation = 0;
  let workbenchSample = null;
  const publish = (sessionId, run) => {
    // sampledAt describes the API response, and should not repaint an unchanged chat.
    const timelines = [run?.executionTimeline, ...(run?.executionHistory ?? [])].filter(Boolean);
    const next = JSON.stringify(run, (key, value) => key === 'sampledAt' ? undefined : value);
    if (snapshot.sessionId === sessionId && next === serialized) return;
    serialized = next;
    const byCall = new Map();
    for (const timeline of [...timelines].reverse()) for (const event of timeline.events || []) if (event.callId) {
        const previous = snapshot.sessionId === sessionId ? snapshot.byCall.get(event.callId) : null;
        const entry={...event, runId:timeline.runId ?? run?.id};
        byCall.set(event.callId, previous && JSON.stringify(previous) === JSON.stringify(entry) ? previous : entry);
      }
    snapshot = {sessionId, run, byCall};
    listeners.forEach(listener => listener());
  };
  function start() {
    let current = null;
    let eligible = false;
    const observe = () => {
      const {sessionId, view} = navigation.getSnapshot();
      const enabled = !!sessionId && ['chat','trajectory'].includes(view);
      if (eligible === enabled && current === sessionId) return;
      eligible = enabled;
      current = sessionId;
      clearTimeout(timer);
      const ticket = ++generation;
      if (snapshot.sessionId !== sessionId) publish(sessionId, null);
      if (workbenchSample && !sameSessionId(workbenchSample.sessionId, sessionId)) workbenchSample = null;
      if (!enabled) return;
      if (workbenchSample) {
        const {run} = workbenchSample;
        const previous = snapshot.run;
        workbenchSample = null;
        // Workbench reads may target a historical run. Keep the current run's
        // existing trajectory when the handoff lacks those details.
        publish(sessionId, run && previous?.id === run.id ? {...run,
          executionTimeline: run.executionTimeline ?? previous.executionTimeline,
          executionHistory: run.executionHistory ?? previous.executionHistory,
        } : run);
      }
      const refresh = async () => {
        if (ticket !== generation) return;
        if (!document.hidden) {
          const result = await readWorkbenchSummary(sessionId, cwdFor(sessionId), null, true);
          if (ticket !== generation) return;
          if (result.ok) publish(sessionId, result.summary?.rows?.find(row => sameSessionId(row.sessionId, sessionId)) ?? null);
        }
        timer = setTimeout(refresh, snapshot.run?.live ? 2000 : 6000);
      };
      void refresh();
    };
    const off = navigation.subscribe(observe);
    observe();
    return () => { ++generation; clearTimeout(timer); workbenchSample = null; off(); };
  }
  function syncWorkbench(sessionId, run, cached) {
    const active = navigation.getSnapshot();
    if (active.view !== 'workbench' || !sameSessionId(active.sessionId, sessionId)) return;
    if (cached && (workbenchSample || (sameSessionId(snapshot.sessionId, sessionId) && snapshot.run))) return;
    workbenchSample = {sessionId, run};
  }
  return {start, syncWorkbench, getSnapshot:() => snapshot, subscribe(listener) {
    listeners.add(listener); return () => listeners.delete(listener);
  }};
}

// The wall clock is shared by progress surfaces. Settled receipts stay frozen.
export function useExecutionClock(startedAt, elapsed, ticking, endedAt = null) {
  const [sampleStart, setSampleStart] = useState(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt != null || !Number.isFinite(elapsed) || elapsed < 0) return;
    const observedStart = Date.now() - elapsed * 1000;
    setSampleStart(previous => Math.min(previous ?? observedStart, observedStart));
  }, [startedAt, elapsed]);
  const anchor = startedAt ?? sampleStart;
  useEffect(() => {
    if (!ticking || anchor == null) return;
    const tick = () => { if (!document.hidden) setNow(Date.now()); };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [anchor, ticking]);
  if (anchor != null && (ticking || endedAt != null)) {
    return clockDuration(Math.max(0, ((endedAt ?? now) - anchor) / 1000, Number.isFinite(elapsed) ? elapsed : 0));
  }
  return clockDuration(elapsed);
}

function ServerUsage({run, terminal}) {
  const usage = run.sshHostUsage;
  if (!usage || (terminal && !usage.sample)) return null;
  const {host,sample} = usage;
  const last = sample && (terminal || Date.now()-sample.observedAt>45000 ||
    ['disconnected','reconnecting','unknown','cancel_pending'].includes(run.remoteExecution?.state));
  const time = sample?.observedAt ? new Date(sample.observedAt).toLocaleTimeString(lz('zh-CN','en-US')) : '';
  return <span className="eda-host-usage" data-eda-host-usage={last?'last':sample?'live':'waiting'}>
    {[['CPU',lz('服务器 CPU 占用率','Server CPU usage'),sample?.cpuPercent],
      [lz('内存','RAM'),lz('服务器内存占用率','Server memory usage'),sample?.memoryPercent]].map(([short,label,value])=>{
      const percent = Number.isFinite(value) && value>=0 && value<=100 ? Math.round(value) : undefined;
      const display = percent===undefined ? '—' : percent+'%';
      const hint = [host,label,percent===undefined ? lz('等待采样','Awaiting sample') : display,time].filter(Boolean).join(' · ');
      return <span key={short} className="eda-host-meter" title={hint}>
        <ProgressRing label={label} percent={percent} caption={hint} size={15}/>
        <span aria-hidden="true">{short} <b>{display}</b></span>
      </span>;
    })}
  </span>;
}

export function CurrentProgress({run}) {
  const [expanded, setExpanded] = useState(false);
  const time = typeof run.startedAt === 'string' ? Date.parse(run.startedAt) : run.startedAt;
  const terminal = !['running','starting','idle','waiting','cancelling','ready','paused','blocked'].includes(run.state);
  const ticking = !terminal && run.live === true;
  const end = ticking ? null : Date.parse(run.completedAt || (!terminal && run.heartbeatAt) || run.updatedAt || '');
  const elapsed = useExecutionClock(Number.isFinite(time) ? time : null, null, ticking, Number.isFinite(end) ? end : null);
  const stages = stageStates(run);
  const activeStageIndex = ticking ? stages.findIndex(item => item.state === 'active') : -1;
  const stage = stages.find(item => ['active','failed','blocked'].includes(item.state)) ??
    stages.find(item => item.key === run.currentStage);
  const progress = pipelineProgress(run);
  const substeps = run.stageProgress?.[stage?.key];
  const counted = Number.isInteger(substeps?.completed) && Number.isInteger(substeps?.total) && substeps.total > 0;
  const label = decisionLabel(run.executionTimeline?.latestDecision);
  const percentage = overviewProgress(run).pipeline.percent;
  const name = lz('当前进度','Current progress');
  const count = counted ? `${substeps.completed}/${substeps.total}` : null;
  const runId = run.id;
  const status = terminal ? run.verdictPassed ? 'succeeded' : normalizeRunState(run) === 'failed' ? 'failed' : 'stopped' : 'running';
  const fill = counted ? Math.min(1, substeps.completed / substeps.total) : 0.4;
  const where = progress?.label ?? stage?.label;
  return <section className="eda-current-progress" data-eda-current-progress={runId} data-execution-status={status}
    data-progress-breathing={activeStageIndex >= 0 ? '' : undefined} aria-label={name}>
    <div className={expanded ? "eda-current-progress-main is-expanded" : "eda-current-progress-main"}>
      <span className="eda-execution-sr">{name}</span>
      <ServerUsage run={run} terminal={terminal}/>
      <span className="eda-current-clock">
        <span className="eda-current-pulse" aria-hidden="true" />
        {elapsed && <span className="eda-execution-time" title={lz('运行已用时','Run elapsed time')}>{elapsed}</span>}
      </span>
      {where && <span className="eda-current-substep">
        <span className="eda-current-step-name" title={where}>{where}</span>
        {count && <small>{count}</small>}
      </span>}
      {terminal && <span className="eda-current-state">{run.verdictPassed ? lz('已完成','Complete') : executionStatusLabel(status)}</span>}
      {label && <span className="eda-current-decision" title={label}>
        <span className="eda-execution-sr">{lz('最近决策','Latest decision')}</span>
        <strong>{label}</strong>
      </span>}
      <button type="button" className="eda-progress-toggle" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>
        {expanded ? lz('收起','Less') : lz('详情','Details')}
      </button>
    </div>
    <div className="eda-current-track" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={Math.round(percentage)} aria-valuetext={[where, count].filter(Boolean).join(', ') || undefined}
      style={activeStageIndex >= 0 ? {'--eda-stage-count': stages.length, '--eda-active-stage-index': activeStageIndex} : undefined}>
      {stages.map(item => <span key={item.key} data-stage-state={item.state} title={item.label}
        style={item.key === stage?.key ? {'--segment-fill':`${Math.round(fill * 100)}%`} : undefined} />)}
    </div>
  </section>;
}

export function ConversationLeading({navigation, executionFeed, sidebar}) {
  const {sessionId, view} = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot);
  const state = useSyncExternalStore(executionFeed.subscribe, executionFeed.getSnapshot);
  return <>
    <SurfacePicker navigation={navigation} />
    <ConversationSidebarToggle sidebar={sidebar} className="eda-hero-sidebar-toggle"/>
    {['chat', 'trajectory'].includes(view) && state.run && sameSessionId(state.sessionId, sessionId) &&
      <CurrentProgress key={state.run.id} run={state.run} />}
  </>;
}

export function EdaToolCallCard({toolName, phase, block, useDisclosure, inspect, executionFeed, sessionId}) {
  const event = useSyncExternalStore(executionFeed.subscribe, () => {
    const state = executionFeed.getSnapshot();
    return sameSessionId(state.sessionId, sessionId) ? state.byCall.get(block.callId) : undefined;
  });
  const model = useMemo(() => toolExecutionModel(toolName, phase, block, event), [toolName, phase, block, event, lz('zh','en')]);
  const clock = useExecutionClock(model.start, null, model.status === 'running', model.end);
  const measured = Number.isFinite(model.start) && Number.isFinite(model.end) ? model.end - model.start : null;
  const duration = measured > 0 && measured < 1000 ? `${Math.round(measured)} ms` : clock;
  const {expanded, toggle} = useDisclosure();
  const raw = model.argsRaw || model.output;
  const decision = decisionLabel(model.decision);
  return <div className="eda-card eda-execution-call" data-eda-execution-call={toolName} data-execution-status={model.status}
    data-execution-phase={model.stage || undefined}>
    <header className="eda-execution-call-main">
      <span className="eda-card-head-icon" aria-hidden="true"><IconFlow size={15}/></span>
      <div className="eda-execution-call-labels">
        <strong>{model.action}</strong>
        {model.stage && <span className="eda-execution-stage-tag" data-execution-phase={model.stage}>{phaseLabel(model.stage)}</span>}
        {model.attempt && <span className="eda-meta-pill">{attemptLabel(model.attempt)}</span>}
      </div>
      <span className="eda-execution-call-end">
        <StatusBadge state={executionBadgeState(model.status)} detail={executionStatusLabel(model.status)} pill/>
        {duration && <span className="eda-execution-time">{duration}</span>}
      </span>
    </header>
    {(decision || model.verdict || model.metrics.length > 0) && <div className="eda-execution-call-detail">
      {decision && <strong>{decision}</strong>}{model.verdict && <span>{model.verdict}</span>}
      {model.metrics.map(metric => <span className="eda-execution-value" key={metric}>{metric}</span>)}
    </div>}
    {(raw || model.reason || inspect) && <div className="eda-execution-call-actions">
      {(raw || model.reason) && <button type="button" aria-expanded={expanded} className="eda-execution-text-button" onClick={toggle}>
        <IconChevronDown size={12} /> {lz('原始输出','Raw output')}
      </button>}
      {inspect && <button type="button" className="eda-execution-text-button" onClick={inspect}>
        <IconActivity size={12} /> {lz('在轨迹中查看','View in trajectory')}
      </button>}
    </div>}
    {(raw || model.reason) && expanded && <div className="eda-execution-raw">
      {model.reason && <p>{model.reason}</p>}
      {model.argsRaw && <div><strong>{lz('请求','Request')}</strong><pre tabIndex={0}>{model.argsRaw}</pre></div>}
      {model.output && <div><strong>{lz('结果','Result')}</strong><pre tabIndex={0}>{model.output}</pre></div>}
    </div>}
  </div>;
}

export function TrajectoryPhaseBands({executionFeed, sessionId, model, mode, domainStyle, animate}) {
  const state = useSyncExternalStore(executionFeed.subscribe, executionFeed.getSnapshot);
  const run = sameSessionId(state.sessionId, sessionId) ? state.run : null;
  const events = useMemo(() => [run?.executionTimeline, ...(run?.executionHistory || [])].filter(Boolean)
    .flatMap(timeline => timeline.events.map(event => ({...event, id:timeline.runId + '/' + event.id}))), [run]);
  const bands = useMemo(() => stageBands(events, model?.spans || [], model, mode, Date.now()), [events, model, mode]);
  if (!bands.length || !model) return null;
  const width = Math.max(1, model.end - model.start);
  return <div className="eda-trajectory-stage-bands" data-eda-trajectory-stage-bands={run.id} style={domainStyle}
    data-animate-viewport={animate || undefined} role="img"
    aria-label={lz('EDA 阶段','EDA stages') + ': ' + [...new Set(bands.map(item => phaseLabel(item.stage)))].join(lz('、', ', '))}>
    {bands.map(band => <span key={band.id} data-execution-phase={band.stage} data-execution-status={band.status}
      style={{left:`${100 * (band.from - model.start) / width}%`, width:`${100 * (band.to - band.from) / width}%`}}>
      <span>{phaseLabel(band.stage)}</span>
    </span>)}
  </div>;
}
