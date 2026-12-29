import React, {useLayoutEffect, useRef} from 'react';
import {IconFile, IconWarning, IconCheck, IconCheckCircle, IconClose, IconAlert, IconRefresh, IconSpark, IconChevronDown} from './icons.jsx';
import {lz} from './i18n.js';
import {metricUnit, statusBadgeLabel} from './format.mjs';

export function HeadingLabel({icon: Icon = IconFile, children}) {
  return <span className="eda-heading-label"><Icon size={16}/><span>{children}</span></span>;
}

export function SectionHeading({title, icon: Icon = IconFile, extra, legend, level = 'h2'}) {
  const Title = level;
  return <header className="eda-card-head">
    {level === 'h2' && <span className="eda-card-head-icon"><Icon size={16}/></span>}
    <Title>{title}</Title>
    {legend}
    {extra && <span className="eda-card-extra">{extra}</span>}
  </header>;
}

export function ScrollRegion({label, className = '', children, ...props}) {
  return <div className={`eda-scroll-region ${className}`} role="region" aria-label={label} tabIndex={0} {...props}>{children}</div>;
}

export function TableRegion({className = '', ...props}) {
  return <ScrollRegion className={`eda-data-surface eda-table-region ${className}`} {...props}/>;
}

export function NoResults({title, children}) {
  return <div className="eda-empty eda-evidence-empty" data-eda-evidence-empty>
    <strong>{title}</strong>
    <p>{children}</p>
  </div>;
}

export function StatusBadge({state, pill = false, detail, indicator}) {
  const label = state === 'skipped' && detail ? detail : statusBadgeLabel(state);
  const Icon = {pass: IconCheck, fail: IconClose}[state];
  return <span className={`eda-status-badge${pill ? ' is-pill' : ''}`} data-eda-badge-state={state}
    title={detail && detail !== label ? detail : undefined}>
    {indicator ?? <span className="eda-status-mark" aria-hidden="true">
      {Icon ? <Icon size={12} strokeWidth={2.5}/> : <span className="eda-status-dot"/>}
    </span>}
    {label}
  </span>;
}

export function MetricTile({label, value, unit, tone, onClick, children, ...props}) {
  const Tile = onClick ? 'button' : 'div';
  return <Tile {...props} className={`eda-kpi${tone ? ` is-${tone}` : ''}${onClick ? '' : ' is-static'}`}
    onClick={onClick} type={onClick ? 'button' : undefined}>
    <span className="eda-kpi-label">{label}</span>
    <span className="eda-kpi-value">{value}{unit && <small>{unit}</small>}</span>
    {children && <span className="eda-kpi-secondary">{children}</span>}
  </Tile>;
}

export function ColumnLabel({children, unit}) {
  const label = metricUnit(unit);
  return <span className="eda-column-label">{children}{label && ` (${label})`}</span>;
}

export function RunStatusSurface({tone, title, detail, children, className='', ...props}) {
  const Icon = {ok:IconCheckCircle,bad:IconAlert,warn:IconWarning,busy:IconRefresh,idle:IconSpark}[tone] || IconSpark;
  return <div className={`eda-status-banner is-${tone} ${className}`} {...props}>
    <span className="eda-status-icon"><Icon size={22}/></span>
    <div className="eda-status-body"><h3>{title}</h3>{detail&&<p>{detail}</p>}</div>
    {children}
  </div>;
}

// Mount a page on its first visit, then retain form state and scroll position.
// A hidden page takes the latest props when reopened rather than reconciling
// charts, file rows and dialogs after every unrelated toolbar action.
export const WorkbenchTabPanel = React.memo(function WorkbenchTabPanel({id, active, children}) {
  const visited = React.useRef(active);
  if (active) visited.current = true;
  return <section role="tabpanel" id={`eda-page-${id}`} aria-labelledby={`eda-tab-${id}`} hidden={!active} className="eda-page">{visited.current ? children : null}</section>;
}, (previous, next) => !previous.active && !next.active);

export function ProgressRing({label, percent, caption, className='', size=18, breathing=false}) {
  return <span className={`eda-progress-ring ${className}`} role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuetext={caption} title={caption}>
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <circle className="eda-stage-progress-track" cx="9" cy="9" r="7" strokeWidth="2" />
      {breathing && percent < 100 && <circle className="eda-stage-progress-breath" cx="9" cy="9" r="7" pathLength="100"
        strokeWidth="2" strokeDasharray={`${100 - percent} 100`} strokeDashoffset={-percent} transform="rotate(-90 9 9)" />}
      {percent > 0 && <circle className="eda-stage-progress-fill" cx="9" cy="9" r="7" pathLength="100" strokeWidth="2" strokeLinecap="round" strokeDasharray={`${percent} 100`} transform="rotate(-90 9 9)" />}
    </svg>
  </span>;
}

function StageProgress({row, breathing}) {
  const {completed, total} = row.progress || {};
  const known = ['active', 'blocked'].includes(row.state) && Number.isInteger(completed) && Number.isInteger(total) && total > 0 && completed >= 0 && completed < total;
  const percent = known ? Math.floor(100 * completed / total) : row.state === 'active' ? 0 : undefined;
  const caption = known ? lz(`已完成 ${completed}/${total} 个检查点`, `${completed}/${total} checkpoints complete`)
    : row.state === 'active' ? lz('等待首个完成回执', 'Awaiting the first completion receipt') : row.status;
  return <>
    <StatusBadge state={row.state === 'active' ? 'active' : 'todo'} detail={row.status} pill
      indicator={percent === undefined ? undefined : <ProgressRing label={row.label} percent={percent} caption={caption}
        breathing={breathing && row.state === 'active'} className="eda-stage-record-mark eda-stage-progress"/>}/>
    {percent !== undefined && <span className="eda-stage-progress-value">{percent}%</span>}
  </>;
}

function CheckResults({row}) {
  const id = React.useId();
  const label = lz(`${row.label}检查明细`,`${row.label} details`);
  return <>
    <button type="button" className="eda-check-toggle" popovertarget={id}
      aria-label={`${label} · ${row.status}`} title={label}>
      <StatusBadge state={row.state} detail={row.status} pill/>
      <IconChevronDown size={14} aria-hidden="true"/>
    </button>
    <span popover="auto" id={id} className="eda-check-results" role="group" aria-label={label}>
      {row.results.map(({label,value,result})=><span key={label}>
        <span>{label}</span><strong className={result===false?'is-fail':undefined}>{value}</strong>
      </span>)}
    </span>
  </>;
}

/** Both the execution stages and the ordered acceptance checks use this layout. */
export function StageLedger({rows, acceptance=false, breathing=false, ...props}) {
  const List=acceptance?'ul':'ol';
  const recordRef = useRef(null);
  const content = JSON.stringify(rows.map(({label,status,detail,progress}) => [label,status,detail,progress?.completed,progress?.total]));
  useLayoutEffect(() => {
    const record = recordRef.current;
    let lastWidth;
    const checkFit = () => {
      const width = record.clientWidth;
      if (!width || width === lastWidth) return;
      lastWidth = width;
      // Measure the one-line layout even when the paired card has collapsed.
      record.dataset.edaMeasureColumns = '';
      const text = document.createRange();
      const cramped = [...record.querySelectorAll('.eda-stage-columns > *, .eda-stage-record-row > *')].some(cell => {
        text.selectNodeContents(cell);
        return text.getBoundingClientRect().width > cell.getBoundingClientRect().width + 0.5;
      });
      record.toggleAttribute('data-eda-compact-ledger', cramped);
      delete record.dataset.edaMeasureColumns;
    };
    // The compact layout changes the observed card's height. Defer the
    // write until the next frame so it cannot re-enter the resize delivery.
    let frame;
    const observer = new ResizeObserver(() => {
      if (frame !== undefined || record.clientWidth === lastWidth) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        checkFit();
      });
    });
    observer.observe(record);
    const onFontsLoaded = () => {
      lastWidth = undefined;
      checkFit();
    };
    document.fonts.addEventListener('loadingdone', onFontsLoaded);
    checkFit();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      document.fonts.removeEventListener('loadingdone', onFontsLoaded);
    };
  }, [content]);
  return <div ref={recordRef} className={`eda-data-surface eda-stage-record${acceptance?'':' eda-pipeline-record'}`}
    role={acceptance?undefined:'region'} aria-label={acceptance?undefined:lz('设计流水线阶段','Design pipeline stages')}
    tabIndex={acceptance?undefined:0}>
    <div className="eda-stage-columns" aria-hidden="true"><span>{acceptance?lz('检查项','Check'):lz('阶段','Phase')}</span><span>{acceptance?lz('结论','Result'):lz('状态','State')}</span><span>{acceptance?lz('检查依据','Check basis'):lz('工作内容','Scope')}</span></div>
    <List className="eda-stage-ledger" {...props}>
      {rows.map(row=><li key={row.id} className={`eda-stage-record-row is-${row.state}${row.open?' is-stage-openable':''}`} aria-current={['active','blocked'].includes(row.state)?'step':undefined} {...row.attributes}>
        <span className="eda-stage-record-name">{row.open ? (
          <button type="button" className="eda-stage-directory" onClick={row.open}
            aria-label={lz(`打开${row.label}目录`,`Open folder for ${row.label}`)}
            title={lz('打开阶段目录','Open stage folder')}>
            {row.label}
          </button>
        ) : row.label}</span>
        <span className="eda-stage-record-state">
          {acceptance && row.results ? <CheckResults row={row}/> :
            !acceptance && ['active','blocked'].includes(row.state) ? <StageProgress row={row} breathing={breathing} /> :
            <StatusBadge state={({done:'pass',failed:'fail',waived:'unknown'})[row.state] ?? row.state} detail={row.status} pill/>}
        </span>
        <span className="eda-stage-record-detail">{row.detail}</span>
      </li>)}
    </List>
  </div>;
}
