import React, {useSyncExternalStore} from 'react';
import {IconCopy, IconSettings} from './icons.jsx';
import {lz} from './i18n.js';

export function SettingsLauncher({wide, settingsOpen, openSettings, settingsShortcut}) {
  const label = lz('设置', 'Settings');
  return <button type="button" className="eda-footer-action eda-settings-launcher" data-eda-settings-launcher
    aria-label={label} aria-keyshortcuts={settingsShortcut?.aria} aria-haspopup="dialog" aria-expanded={settingsOpen}
    data-rail={!wide || undefined} title={label} onClick={openSettings}>
    <IconSettings />{wide && <span>{label}</span>}
  </button>;
}

export const FEEDBACK_LIMIT = 4000;

export function createSettingsFeedback() {
  let snapshot = {draft:'', status:''};
  const listeners = new Set();
  const subscribe = listener => {listeners.add(listener); return () => listeners.delete(listener);};
  const read = () => snapshot;
  const update = next => {snapshot = next; listeners.forEach(listener => listener());};
  const setDraft = draft => update({draft:draft.slice(0, FEEDBACK_LIMIT), status:''});
  const copy = async () => {
    const {draft} = snapshot;
    if (!draft.trim()) return false;
    let copied = false;
    try {
      await navigator.clipboard.writeText(draft.trim());
      copied = true;
    } catch { /* The draft stays available for manual copying. */ }
    if (snapshot.draft === draft) update({draft, status:copied ? 'copied' : 'error'});
    return copied;
  };

  function Section() {
    const {draft, status} = useSyncExternalStore(subscribe, read, read);
    return <section className="eda-feedback-settings" data-eda-feedback-settings aria-labelledby="eda-feedback-title">
      <h2 id="eda-feedback-title">{lz('意见反馈', 'Feedback')}</h2>
      <p>{lz('描述问题或改进建议。反馈只会复制到剪贴板，不会自动发送。','Describe a problem or suggest an improvement. Copying saves it to your clipboard without sending it.')}</p>
      <label htmlFor="eda-feedback-draft">{lz('反馈内容', 'Your feedback')}</label>
      <textarea id="eda-feedback-draft" className="eda-textarea" rows={6} maxLength={FEEDBACK_LIMIT}
        value={draft} onChange={event => setDraft(event.target.value)} />
      <div className="eda-feedback-actions">
        <button type="button" className="eda-setting-launch" disabled={!draft.trim()} onClick={() => void copy()}>
          <IconCopy />{lz('复制反馈', 'Copy feedback')}
        </button>
        {status === 'copied' && <span role="status">{lz('已复制', 'Copied')}</span>}
        {status === 'error' && <span role="alert">{lz('复制失败，请选中文字后手动复制。','Could not copy. Select the text to copy it manually.')}</span>}
      </div>
    </section>;
  }

  return {Section, setDraft, copy};
}
