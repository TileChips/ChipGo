// "Export trajectory" surfaces for the EDA shell.
//
// The button appears in the official Session header (and on the EDA workbench page).
// It opens a small modal that exports the current conversation's DSH Session
// trajectory through the native bridge:
//   - Markdown: readable, bounded conversation/reasoning/tool-call summary.
//   - JSONL: redacted by default, optional raw session events for programmatic use.
// The native save dialog owns the destination path.
import {useState} from 'react';
import {Button, IconDownloadOutlineRegular, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {errorMessage, exportTrajectory, revealPath} from './bridge.js';

/**
 * Render one trajectory-export button plus its modal.
 * @param {{sessionId?: string, t: Function, variant?: 'header'|'button'}} props
 *   Session to export, locale translator and visual variant.
 * @returns {import('react').ReactNode} the button and its dialog.
 */
export function TrajectoryExportButton({sessionId, t, variant = 'header'}) {
  const [raw,setRaw] = useState(false);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState('choose');
  const [result, setResult] = useState(null);

  const close = () => {
    if (phase === 'busy') return;
    setOpen(false);
    setRaw(false);
    setPhase('choose');
    setResult(null);
  };

  const start = async format => {
    if (typeof sessionId !== 'string' || sessionId === '') {
      setResult({message: t('trajectory.noSession')});
      setPhase('error');
      return;
    }
    setPhase('busy');
    setResult(null);
    try {
      const outcome = await exportTrajectory(sessionId, format, raw);
      if (outcome && outcome.cancelled === true) {
        setPhase('choose');
        return;
      }
      if (!outcome || outcome.ok !== true) throw Error(outcome?.message || t('trajectory.failed'));
      setResult(outcome);
      setPhase('done');
    } catch (error) {
      setResult({message: errorMessage(error)});
      setPhase('error');
    }
  };

  const title = phase === 'done' ? t('trajectory.done') : t('trajectory.title');
  return (
    <>
      <button type="button" className="eda-surface-control" data-eda-export-trajectory={variant}
        aria-label={t('trajectory.export')} title={sessionId ? t('trajectory.export') : t('trajectory.noSession')}
        disabled={!sessionId} onClick={() => setOpen(true)}>
        <IconDownloadOutlineRegular size={15}/><span className="eda-surface-action-label">{t('trajectory.export')}</span>
      </button>
      <Modal
        open={open}
        onClose={close}
        title={<span className="eda-heading-label"><IconDownloadOutlineRegular size={16}/>{title}</span>}
        closeLabel={t('trajectory.close')}
        footer={(
          <Button variant="outline" onClick={close} disabled={phase === 'busy'}>{t('trajectory.close')}</Button>
        )}
      >
        <div className="eda-trajectory-export" data-eda-export-dialog data-eda-export-phase={phase}>
          {phase === 'choose' && (
            <>
              <label><input type="checkbox" checked={raw} onChange={event => setRaw(event.target.checked)}/> {t('trajectory.raw')}</label>
              <p className="eda-trajectory-hint">{t(raw ? 'trajectory.warning' : 'trajectory.share')}</p>
              <button type="button" className="eda-trajectory-option" data-eda-export-format="markdown" onClick={() => start('markdown')}>
                <strong>{t('trajectory.markdown')}</strong>
                <span>{t('trajectory.markdownHint')}</span>
              </button>
              <button type="button" className="eda-trajectory-option" data-eda-export-format="jsonl" onClick={() => start('jsonl')}>
                <strong>{t('trajectory.jsonl')}</strong>
                <span>{t('trajectory.jsonlHint')}</span>
              </button>
            </>
          )}
          {phase === 'busy' && <p className="eda-trajectory-hint" role="status">{t('trajectory.busy')}</p>}
          {phase === 'done' && result && (
            <>
              <code className="eda-trajectory-path">{result.path}</code>
              <p className="eda-trajectory-meta">{result.bytes} bytes ({result.format})</p>
              <Button variant="outline" onClick={() => revealPath(result.path)}>{t('trajectory.openFolder')}</Button>
            </>
          )}
          {phase === 'error' && (
            <>
              <p className="eda-session-delete-error" role="alert">{result?.message || t('trajectory.failed')}</p>
              <Button variant="outline" onClick={() => setPhase('choose')}>{t('trajectory.retry')}</Button>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
