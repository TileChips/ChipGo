// Workbench mission surfaces: status banner, KPI ribbon, task-mode cards,
// result copy and the task launcher dialog.
//
// These components only present evidence-derived state; task execution and
// acceptance stay in the official DSH conversation and the independent verifier.
import React, {useEffect, useRef, useState} from 'react';
import {taskModes} from './design-model.mjs';
import {missionPayload} from './mission-request.mjs';
import {
  finite,
  fmtMetric,
  metricUnit,
  physicalViolationCount,
  requirementSummary,
  statusBanner,
} from './format.mjs';
import {baseName, desktopBridge, errorMessage, loadSettings, pickDirectory, pickFiles, readSpec} from './bridge.js';
import {DEFAULT_PDK, PDK_PLATFORMS, platformId} from '../../../../engine/runner/platforms.mjs';
import {tr,lz} from './i18n.js';
import {MetricTile, RunStatusSurface} from './surfaces.jsx';
import {IconAlert, IconArrowRight, IconClose, IconFlow, IconFolder, IconLayers, IconPlus, IconSpark, IconSpec, IconTrend} from './icons.jsx';

const TONE_ACTION = {
  confirm: {labelKey: 'mission.action.confirm', label: 'Review and confirm task', icon: IconSpec},
  start: {labelKey: 'mission.action.start', label: 'Start design task', icon: IconPlus},
  issues: {labelKey: 'mission.action.issues', label: 'View issue details', icon: IconAlert},
  delivery: {labelKey: 'mission.action.delivery', label: 'View artifacts and acceptance', icon: IconLayers},
  flow: {labelKey: 'mission.action.flow', label: 'Open flow console', icon: IconFlow},
};

/** Fill `{name}` placeholders in one translated template. */
function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in values ? String(values[name]) : match));
}

/** Big status banner: what the design is, what blocks it, the next useful action. */
export function StatusBanner({run, task, issues, onAction}) {
  const banner = statusBanner(run, task, issues);
  const action = TONE_ACTION[banner.action];
  return (
    <RunStatusSurface tone={banner.tone} title={banner.title} data-eda-decision data-eda-tone={banner.tone}>
      {action && onAction && (
        <button type="button" className={`eda-btn eda-btn-sm eda-status-action ${['confirm','start'].includes(banner.action) ? 'eda-btn-primary' : 'eda-btn-outline'}`} data-eda-status-action={banner.action} onClick={() => onAction(banner.action)}>
          {tr(action.labelKey, action.label)}
          {['issues','flow'].includes(banner.action) && <IconArrowRight size={13} />}
        </button>
      )}
    </RunStatusSurface>
  );
}

/**
 * KPI ribbon over the selected run.
 */
export function KpiGrid({run, task, onMetric, marker = false}) {
  const metrics = run?.metrics || {};
  const requirement = requirementSummary(task);
  const external = run?.source === 'external-project' ? run.externalVerdict : null;
  const period = requirement?.period ?? external?.clockNs ?? metrics.clockPeriod;
  const setupGood = finite(metrics.setup) && metrics.setup >= 0;
  const holdGood = finite(metrics.hold) && metrics.hold >= 0;
  const violations = physicalViolationCount(run);
  const physicalRows = external?.criteria?.filter(x => /^(drc|lvs|routing)/.test(x.criterion)) || [];
  const physicalReport = physicalRows.length ? physicalRows.some(x => ['fail','failed'].includes(x.status)) ? tr('mission.physical.failed', 'Failed') : physicalRows.some(x => x.missingEvidence?.length || !['pass','waived'].includes(x.status)) ? tr('mission.physical.unverified', 'Unverified') : physicalRows.some(x => x.status === 'waived') ? tr('mission.physical.waived', 'With waivers') : tr('mission.physical.reportPassed', 'Report passed') : null;
  const power = run?.power?.totalW;
  const tiles = [
    {
      id: 'area', label: tr('mission.kpi.areaLabel', 'Instance area'), value: metrics.area, unit: 'um2',
      tone: 'idle', target: 'ppa',
    },
    {
      id: 'setup', label: tr('mission.kpi.setupLabel', 'Setup slack'), value: metrics.setup, unit: 'ns',
      tone: run?.metricsProvisional ? 'idle' : finite(metrics.setup) ? (setupGood ? 'ok' : 'bad') : 'idle', target: 'issues',
    },
    {
      id: 'hold', label: tr('mission.kpi.holdLabel', 'Hold slack'), value: metrics.hold, unit: 'ns',
      tone: run?.metricsProvisional ? 'idle' : finite(metrics.hold) ? (holdGood ? 'ok' : 'bad') : 'idle', target: 'issues',
    },
    {
      id: 'violations', label: violations === null && physicalReport ? tr('mission.kpi.externalPhysicalLabel', 'External physical checks') : tr('mission.kpi.physicalLabel', 'Physical violations'), value: violations ?? physicalReport, unit: 'count',
      tone: violations === null ? 'idle' : violations === 0 ? 'ok' : 'bad', target: 'issues',
    },
    {
      id: 'power', label: tr('mission.kpi.powerLabel', 'Power'), value: power, unit: 'W',
      tone: 'idle', target: 'ppa',
    },
    {
      id: 'period', label: requirement ? tr('mission.kpi.periodLabel', 'Target period') : external ? tr('mission.kpi.externalPeriodLabel', 'External report period') : tr('mission.kpi.periodLabel', 'Target period'), value: period, unit: 'ns',
      tone: 'idle', target: 'spec', static: true,
    },
  ];
  return (
    <div className="eda-kpi-grid" data-eda-metrics={marker ? '' : undefined}>
      {tiles.map(tile => <MetricTile key={tile.id} label={tile.label} tone={tile.tone}
        value={typeof tile.value === 'string' ? tile.value : fmtMetric(tile.value,tile.unit,{withUnit:false})}
        unit={finite(tile.value) ? metricUnit(tile.unit) : undefined} data-eda-kpi={marker ? tile.id : undefined}
        onClick={tile.static || !onMetric ? undefined : () => onMetric(tile.target,tile.id)}/>)}
    </div>
  );
}

/** Four mission cards: Spec→GDSII, RTL→GDSII, violation closure, PPA tuning. */
export function ModeCards({onLaunch, hasBaseline = false}) {
  const icons = [IconSpec, IconFlow, IconAlert, IconTrend];
  return (
    <div className="eda-mode-grid" data-eda-task-modes>
      {taskModes().map((mode, index) => {
        const Icon = icons[index] || IconSpark;
        return (
          <button type="button" key={mode.id} className="eda-mode-card" data-eda-mode-card={mode.id} disabled={!hasBaseline && ['repair','ppa'].includes(mode.id)} title={!hasBaseline && ['repair','ppa'].includes(mode.id) ? tr('mission.launch.baselineRequired','Create a baseline run before repair or optimization.') : undefined} onClick={() => onLaunch(mode.id)}>
            <span className="eda-mode-top">
              <span className="eda-mode-icon"><Icon size={15} /></span>
              <span>{mode.tag}</span>
            </span>
            <strong>{mode.label}</strong>
            {!hasBaseline && ['repair','ppa'].includes(mode.id) && (
              <span className="eda-mode-requirement">{lz('完成首次运行后可用','Requires a baseline run')}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Structured quick fields for the Spec→GDSII launcher (kept as one textarea total). */
function launcherFields(saved = {}, definition = {}) {
  const execution = saved.execution ?? definition.execution ?? {};
  const toText = value => value == null ? '' : String(value);
  let pdk;
  try { pdk=platformId(saved.pdk ?? definition.pdk); } catch { pdk=DEFAULT_PDK; }
  const budget=execution.cost_budget?.limits?.wallSeconds;
  return {top:saved.top || definition.top || '',clock:saved.clock || definition.clock || '',
    periodNs:toText(saved.periodNs ?? definition.period),maxArea:toText(saved.targets?.maxAreaUm2 ?? definition.limits?.max_area),
    maxPower:toText(saved.targets?.maxPowerMw ?? definition.limits?.max_power),pdk,
    utilization:toText(saved.targets?.coreUtilization ?? execution.physical_locks?.CORE_UTILIZATION),
    maxAttempts:toText(execution.max_attempts),maxMinutes:toText(Number.isFinite(budget)?budget/60:null),
    acceptance:saved.acceptance ?? definition.acceptance ?? 'physical-signoff',
    confirmRerun:execution.confirm_physical_reruns===true};
}

function SpecQuickFields({value, onChange, sections}) {
  const targets = useRef(null);
  const budget = useRef(null);
  useEffect(() => {
    if (!sections) return;
    sections.current = (group, expanded) => {
      const panel = group === 'targets' ? targets.current : budget.current;
      panel.open = expanded;
      if (expanded) panel.scrollIntoView({block:'nearest'});
      return {group, expanded:panel.open};
    };
    return () => { sections.current = null; };
  }, [sections]);
  const field = (key, label, placeholder, type = 'text') => (
    <label className="eda-field">
      <span>{label}</span>
      <input
        className={`eda-input${['top','clock','reset','testbench'].includes(key) ? ' eda-mono' : ''}`}
        type={type}
        step={type==='number'?'any':undefined}
        data-eda-launch-field={key}
        value={value[key] ?? ''}
        placeholder={placeholder}
        onChange={event => onChange({...value, [key]: event.target.value})}
        spellCheck={false}
      />
    </label>
  );
  return (
    <>
    <div className="eda-launch-specgrid">
      {field('top', tr('mission.spec.top', 'Top module'), tr('mission.spec.topPlaceholder', 'e.g. dut'))}
      {field('clock', tr('mission.spec.clock', 'Clock name'), tr('mission.spec.clockPlaceholder', 'e.g. clk'))}
      {field('periodNs', tr('mission.spec.period', 'Target period (ns)'), tr('mission.spec.periodPlaceholder', 'e.g. 5'), 'number')}
      <label className="eda-field"><span>{lz('工艺库','PDK')}</span><select className="eda-input" data-eda-launch-field="pdk" value={value.pdk}
        onChange={event=>onChange({...value,pdk:event.target.value})}>{Object.entries(PDK_PLATFORMS).map(([id,item])=><option value={id} key={id}>{item.label}</option>)}</select></label>
    </div>
    <details ref={targets} className="eda-launch-advanced">
      <summary>{lz('设计目标','Design targets')}<small>{[
        value.maxArea && value.maxArea+' '+metricUnit('um2'),
        value.maxPower && value.maxPower+' mW',
        value.utilization && value.utilization+'%',
      ].filter(Boolean).join(' · ') || tr('mission.common.optional','Optional')}</small></summary>
      <div className="eda-launch-specgrid">
        {field('maxArea', `${tr('mission.spec.maxArea', 'Max area')} (${metricUnit('um2')})`, tr('mission.common.optional', 'Optional'), 'number')}
        {field('maxPower', lz('功耗上限 (mW)','Power limit (mW)'), '', 'number')}
        {field('utilization', lz('核心利用率 (%)','Core utilization (%)'), '', 'number')}
      </div>
    </details>
    <details ref={budget} className="eda-launch-advanced">
      <summary>{lz('预算与验收','Budget and acceptance')}<small>{[
        value.maxAttempts && lz(value.maxAttempts+' 次',value.maxAttempts+' attempts'),
        value.maxMinutes && lz(value.maxMinutes+' 分钟',value.maxMinutes+' min'),
        value.acceptance==='functional-and-physical' ? lz('功能与物理','Functional + physical') : lz('物理验收','Physical acceptance'),
        value.confirmRerun && lz('重跑前确认','Confirm reruns'),
      ].filter(Boolean).join(' · ')}</small></summary>
      <div className="eda-launch-specgrid">
        {field('maxAttempts', lz('最大尝试次数','Maximum attempts'), '', 'number')}
        {field('maxMinutes', lz('总时长预算（分钟）','Total time budget (minutes)'), '', 'number')}
        <label className="eda-field"><span>{lz('验收策略','Acceptance policy')}</span><select className="eda-input" data-eda-launch-field="acceptance" value={value.acceptance}
          onChange={event=>onChange({...value,acceptance:event.target.value})}>
          <option value="physical-signoff">{lz('物理验收','Physical acceptance')}</option>
          <option value="functional-and-physical">{lz('功能回归与物理验收','Functional and physical acceptance')}</option>
        </select></label>
        <label className="eda-row eda-launch-rerun"><input type="checkbox" data-eda-launch-field="confirmRerun" checked={value.confirmRerun}
          onChange={event=>onChange({...value,confirmRerun:event.target.checked})}/>{lz('每次物理重跑前由我确认','Ask me before each physical rerun')}</label>
      </div>
    </details>
    </>
  );
}

/**
 * Task launcher: native project/file pickers, mode selection, quick spec fields for
 * Spec→GDSII, and a draft handed to the official conversation input (never auto-sent).
 */
export function TaskLauncher({sections, initialMode, cwd, sessionId, task, spec, run, onClose, onPrepare}) {
  const bridge = desktopBridge();
  const ref = useRef(null);
  const [mode, setMode] = useState(initialMode || 'spec');
  const [directory, setDirectory] = useState(cwd || '');
  useEffect(() => {
    if (cwd) return;
    let alive = true;
    void loadSettings().then(result => {
      if (alive && result?.ok) setDirectory(current => current || result.settings.defaultWorkspace || result.settings.defaultConversationDirectory || '');
    }).catch(() => {});
    return () => { alive = false; };
  }, [cwd]);
  const [files, setFiles] = useState([]);
  const definition = task?.task?.requirements?.definition ?? task?.task?.definition;
  const [quick, setQuick] = useState(()=>launcherFields(spec,definition));
  const lastPrefill = useRef('');
  const edited = useRef(false);
  const draftKey = `eda-mission-draft-0.13:${sessionId || 'new'}:${initialMode}`;
  const [details, setDetails] = useState(() => {
    try { return sessionStorage.getItem(draftKey) || ''; } catch { return ''; }
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!directory) return;
    let active = true;
    const useSaved = value => {
      if (!active) return;
      if (!edited.current) setQuick(launcherFields(value,directory===cwd?definition:undefined));
      const description = [value?.functionalSpec, value?.interfaceSpec].filter(Boolean).join('\n\n');
      const previous=lastPrefill.current;
      setDetails(current=>!current || current===previous ? description : current);
      lastPrefill.current = description;
    };
    if (directory===cwd && spec) useSaved(spec);
    else void readSpec(directory).then(result=>useSaved(result.ok?result.spec:undefined));
    return ()=>{active=false;};
  },[directory,cwd,spec,definition]);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(draftKey, details); } catch {}
  }, [draftKey, details]);
  const continuing = ['repair', 'ppa'].includes(mode) && !!sessionId;
  const requirement = requirementSummary(task);

  async function chooseDirectory() {
    try {
      const picked = await pickDirectory(tr('mission.launch.pickProject', 'Choose a chip design project'));
      if (!picked.cancelled) {
        edited.current=false;
        setQuick(launcherFields());
        setDirectory(picked.paths[0]);
        setFiles([]);
        setError('');
      }
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  async function chooseFiles() {
    try {
      const picked = await pickFiles(tr('mission.launch.pickFiles', 'Choose spec, RTL, constraints, or test files from the project'));
      if (picked.cancelled) return;
      const root = directory.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() + '/';
      if (!directory || picked.paths.some(path => !path.replaceAll('\\', '/').toLowerCase().startsWith(root))) {
        throw Error(tr('mission.launch.errorFilesOutside', 'Choose files inside the design directory; switch the directory for files from another project.'));
      }
      setFiles(current => [...new Set([...current, ...picked.paths])]);
      setError('');
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  async function prepare(event) {
    event.preventDefault();
    setError('');
    if (!directory) {
      setError(tr('mission.launch.errorNoDirectory', 'Choose a design directory first.'));
      return;
    }
    if (['repair', 'ppa'].includes(mode) && !run) {
      setError(tr('mission.launch.baselineRequired', 'Create a baseline run before repair or optimization.'));
      return;
    }
    setBusy(true);
    try {
      const payload = missionPayload(mode, {
        cwd: directory,
        files,
        details,
        spec: continuing ? null : quick,
        run,
        task: continuing ? task : null,
        sessionId,
      });
      await onPrepare(payload);
      sessionStorage.removeItem(draftKey);
      onClose();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="eda-task-dialog" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }} aria-labelledby="eda-launch-title">
      <form onSubmit={prepare} onInvalidCapture={event => {
        const section = event.target.closest('details');
        if (section) section.open = true;
      }}>
        <header className="eda-dialog-head">
          <div>
            <h2 id="eda-launch-title"><IconSpec size={18}/>{tr('mission.launch.title', 'Create a verifiable design task')}</h2>
          </div>
          <button type="button" className="eda-icon-button" aria-label={tr('mission.launch.close', 'Close task dialog')} disabled={busy} onClick={onClose}><IconClose size={16} /></button>
        </header>
        <div className="eda-launch-body"><div className="eda-launch-modes" role="group" aria-label={tr('mission.launch.taskType', 'Task type')}>
          {taskModes().map(item => (
            <button type="button" key={item.id} aria-pressed={mode === item.id} disabled={busy || (!run && ['repair', 'ppa'].includes(item.id))} onClick={() => setMode(item.id)}>{item.label}</button>
          ))}
        </div>
        <label className="eda-launch-label">{tr('mission.launch.designDir', 'Design directory')}</label>
        <div className="eda-directory-choice">
          <code title={directory}><bdi>{directory || tr('mission.launch.designDirPlaceholder', 'Choose a project folder with spec or RTL')}</bdi></code>
          {bridge?.pickDirectory && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" disabled={busy || continuing} onClick={() => void chooseDirectory()}>
            <IconFolder size={14} />{tr('mission.launch.browse', 'Browse')}
          </button>}
        </div>
        {continuing && (
          <details className="eda-evidence-details">
            <summary>{lz('继续当前会话','Continue this conversation')}</summary>
            <dl className="eda-defs">
              <div><dt>{lz('运行 ID','Run ID')}</dt><dd className="is-mono">{run?.id || '—'}</dd></div>
              <div><dt>{lz('任务版本','Task version')}</dt><dd>{requirement?.version ?? '—'}</dd></div>
            </dl>
          </details>
        )}
        {bridge?.pickFiles && <div className="eda-launch-files">
          <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" disabled={!directory || busy} onClick={() => void chooseFiles()}>{tr('mission.launch.addFiles', '+ Add input files')}</button>
        </div>}
        {files.length > 0 && (
          <ul className="eda-input-files">
            {files.map(file => (
              <li key={file}>
                <span title={file}>{baseName(file)}</span>
                <button type="button" aria-label={fill(tr('mission.launch.removeFile', 'Remove {name}'), {name: baseName(file)})} disabled={busy} onClick={() => setFiles(files.filter(item => item !== file))}><IconClose size={12} /></button>
              </li>
            ))}
          </ul>
        )}
        {!continuing && (
          <>
            <label className="eda-launch-label">{tr('mission.launch.structuredSpec', 'Structured spec')}<span>{tr('mission.common.optional', 'Optional')}</span></label>
            <SpecQuickFields sections={sections} value={quick} onChange={value=>{edited.current=true;setQuick(value);}} />
          </>
        )}
        <label className="eda-launch-label" htmlFor="eda-mission-details">{tr('mission.launch.requirements', 'Design requirements and constraints')}</label>
        <textarea
          id="eda-mission-details"
          className="eda-textarea"
          value={details}
          onChange={event => setDetails(event.target.value)}
          placeholder={tr('mission.launch.requirementsPlaceholder', 'Describe function, interfaces, target frequency, area / power limits, and the improvement to complete this round.')}
          rows={4}
        />
        {error && <p role="alert" className="eda-alert" style={{marginTop: 10}}>{error}</p>}
        </div>
        <footer className="eda-dialog-foot">
          <button type="button" className="eda-btn eda-btn-outline" disabled={busy} onClick={onClose}>{lz('取消','Cancel')}</button>
          <button type="submit" className="eda-btn eda-btn-primary" disabled={busy || (!run && ['repair', 'ppa'].includes(mode))}>
            {busy ? tr('mission.launch.preparing', 'Preparing…') : tr('mission.launch.submit', 'Prepare task and open chat')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
