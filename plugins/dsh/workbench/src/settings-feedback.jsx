import repositories from '../../../../desktop/harness/repositories.json' with {type:'json'};
import React from 'react';
import {IconSettings} from './icons.jsx';
import {lz} from './i18n.js';

export function SettingsLauncher({wide, settingsOpen, openSettings, settingsShortcut}) {
  const label = lz('设置', 'Settings');
  return <button type="button" className="eda-footer-action eda-settings-launcher" data-eda-settings-launcher
    aria-label={label} aria-keyshortcuts={settingsShortcut?.aria} aria-haspopup="dialog" aria-expanded={settingsOpen}
    data-rail={!wide || undefined} title={label} onClick={openSettings}>
    <IconSettings />{wide && <span>{label}</span>}
  </button>;
}

const issues = `https://github.com/${repositories.publicRelease}/issues`;

export function openFeedback() {
  window.open(issues, '_blank', 'noopener,noreferrer');
}

// Fallback for a restored settings route opened by an older client.
export function FeedbackLink() {
  return <a href={issues} target="_blank" rel="noopener noreferrer">{lz('意见反馈', 'Feedback')}</a>;
}
