import React from 'react';
import {useEffect, useRef, useState} from 'react';
import {tr} from '../i18n.js';
import {ReportReader} from '../reader/report-reader.jsx';
import {IconClose, IconFile} from '../icons.jsx';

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
