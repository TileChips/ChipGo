import React from 'react';
import {useEffect, useState} from 'react';
import {Button, Input, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {RuntimeSettings} from './RuntimeSettings.jsx';
import {panelCatalog} from '../module-choice.mjs';
import {tr, lz} from '../i18n.js';
import {chooseStorageDir, detectEdaWorkspace, errorMessage, getStorageInfo, loadSettings, pickDirectory, relaunchApp, restartHost, saveSettings, setStorageDir, uninstallApp} from '../bridge.js';

/** Additional file and runtime preferences in the native General settings. */
function SettingsRow({label, inputId, hint, stacked = false, children, ...props}) {
  return (
    <div className={`eda-setting-row${stacked ? ' is-stacked' : ''}`} {...props}>
      <div className="eda-setting-copy">
        {inputId ? <label htmlFor={inputId}>{label}</label> : <div>{label}</div>}
        {hint && <p id={inputId ? `${inputId}-hint` : undefined}>{hint}</p>}
      </div>
      <div className="eda-setting-control">{children}</div>
    </div>
  );
}

function DirectorySettingField({id, label, hint, value, onChange, onChoose, disabled}) {
  return <SettingsRow stacked label={label} inputId={`eda-setting-${id}`} hint={hint}>
    <Input data-modal-autofocus id={`eda-setting-${id}`} aria-describedby={`eda-setting-${id}-hint`} className="eda-setting-input" type="text" data-eda-setting={id} value={value} onChange={onChange} disabled={disabled} spellCheck={false} />
    <div className="eda-setting-actions">
      <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="choose-directory" disabled={disabled} onClick={onChoose}>{tr('wbpanel.action.chooseDir', 'Choose directory')}</Button>
    </div>
  </SettingsRow>;
}

function PanelChoices({disabledPanels, busy, onChange}) {
  return <>
    {panelCatalog.filter(panel => !panel.required).map(({id, zh, en}) => (
      <SettingsRow key={id} label={lz(zh, en)} inputId={`eda-panel-${id}`}>
        <input id={`eda-panel-${id}`} type="checkbox" disabled={busy}
          checked={!disabledPanels.includes(id)}
          onChange={event => onChange(event.target.checked
            ? disabledPanels.filter(item => item !== id)
            : [...disabledPanels, id])} />
      </SettingsRow>
    ))}
    <div className="eda-setting-actions">
      <Button variant="toolbar" className="eda-setting-launch" disabled={busy || !disabledPanels.length}
        onClick={() => onChange([])}>{lz('恢复默认', 'Restore defaults')}</Button>
    </div>
  </>;
}

function UninstallDialog({info, onClose}) {
  const [trashData, setTrashData] = useState(false);
  const [cleanupImage, setCleanupImage] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const {platform, canTrashData, canRemoveImage} = info.uninstall;
  const windows = platform === 'win32';
  const submit = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    const result = await uninstallApp({
      trashData: !windows && canTrashData && trashData,
      cleanupImage: canRemoveImage && cleanupImage,
    });
    if (result.ok) return onClose();
    setPending(false);
    if (!result.cancelled) setError(result.message || lz('无法启动卸载程序，请稍后重试。', 'Could not start the uninstaller. Try again.'));
  };
  return (
    <Modal open title={lz('卸载 ChipGO', 'Uninstall ChipGO')}
      className="eda-setting-dialog eda-uninstall-dialog" contentClassName="eda-setting-dialog-content"
      backdropBlur={false} closeLabel={lz('关闭', 'Close')} onClose={() => { if (!pending) onClose(); }}
      footer={<div className="eda-setting-actions">
        <Button data-modal-autofocus variant="outline" disabled={pending} onClick={onClose}>{lz('取消', 'Cancel')}</Button>
        <Button variant="primary" className="eda-setting-button" data-eda-uninstall-confirm disabled={pending} onClick={submit}>
          {pending ? lz('正在准备…', 'Preparing…') : lz('继续卸载', 'Continue uninstall')}
        </Button>
      </div>}>
      <div className="eda-settings-form" data-eda-settings-editor="uninstall">
        <p className="eda-uninstall-description">
          {lz('默认只移除 ChipGO 应用，保留项目、对话、设置和 Docker。', 'By default, only the ChipGO app is removed. Projects, conversations, settings and Docker are kept.')}
          {windows && lz('你可以在 Windows 卸载向导中选择是否清理数据。', ' Choose whether to remove app data in the Windows uninstaller.')}
        </p>
        {canRemoveImage && <SettingsRow inputId="eda-uninstall-image"
          label={lz('移除 ChipGO 工具镜像', 'Remove the ChipGO tool image')}
          hint={lz('仅移除没有容器使用的专用镜像。再次运行本地工具时需要重新下载。', 'Only an unused ChipGO image is removed. Local tools will need to download it again.')}>
          <input id="eda-uninstall-image" type="checkbox" checked={cleanupImage} disabled={pending}
            onChange={event => setCleanupImage(event.target.checked)} />
        </SettingsRow>}
        {!windows && canTrashData && <SettingsRow inputId="eda-uninstall-data"
          label={lz('将应用数据移至废纸篓', 'Move app data to the Trash')}
          hint={lz('包括下方目录内的项目、对话和设置。其他目录中的文件不受影响。', 'Includes projects, conversations and settings in this folder. Files elsewhere are untouched.')}>
          <input id="eda-uninstall-data" type="checkbox" checked={trashData} disabled={pending}
            onChange={event => setTrashData(event.target.checked)} />
        </SettingsRow>}
        {!windows && canTrashData && <p className="eda-setting-feedback eda-uninstall-path">{info.dataDir}</p>}
        {error && <p role="alert" className="eda-setting-feedback">{error}</p>}
      </div>
    </Modal>
  );
}

function InstalledComponents({info}) {
  if (!info?.versions) return null;
  const names = {
    shell: lz('桌面端', 'Desktop'), runtime: 'DSH', host: 'Host',
    client: lz('工作台', 'Workbench'), core: 'ChipGO Core', engine: 'EDA Engine',
  };
  const updates = info.changed.map(id => names[id]).join(lz('、', ', '));
  const status = info.rolledBack ? lz('已恢复上次可用的组合', 'Restored the last healthy set')
    : info.restart ? lz('需要重启', 'Restart required')
    : updates ? lz('本次已更新 ', 'Updated on this launch · ') + updates
    : lz('随安装包更新', 'Updated with the installer');
  return <SettingsRow label={lz('组件版本', 'Component versions')} hint={status} data-eda-components>
    <details>
      <summary style={{cursor:'pointer'}}>DSH {info.versions.runtime}</summary>
      <dl style={{display:'grid',gridTemplateColumns:'auto auto',gap:'6px 16px',fontSize:'12px'}}>
        {Object.entries(names).map(([id,label])=><React.Fragment key={id}>
          <dt>{label}</dt><dd style={{margin:0,textAlign:'right'}}>{info.versions[id]}</dd>
        </React.Fragment>)}
      </dl>
    </details>
  </SettingsRow>;
}

export function SettingsPanel() {
  const [state, setState] = useState({status: 'loading', settings: null});
  const [form, setForm] = useState({workspace: '', defaultWorkspace: ''});
  const [errors, setErrors] = useState({});
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [restartPending, setRestartPending] = useState(false);
  const runtimeUnchanged = (form.workspace || '').trim() === (state.settings?.workspace || '');
  const language = tr('__lang', 'en');
  // Transient messages can include host-localized validation text. Drop stale
  // messages on a language switch while retaining the user's unsaved fields.
  useEffect(() => {
    setNote(null);
    setErrors({});
  }, [language]);
  const apply = settings => {
    if (!settings) return;
    setForm({
      runtimeOptions: settings.runtimeOptions || {jobs:0,reserve:0,next:null},
      workspace: settings.workspace || '', defaultWorkspace: settings.defaultWorkspace || '',
      externalEditor: settings.externalEditor ?? 'VS Code',
      disabledPanels: settings['chipgo.ui']?.disabledPanels ?? [],
    });
  };
  useEffect(() => {
    let alive = true;
    loadSettings()
      .then(result => {
        if (!alive) return;
        if (!result || result.ok !== true) throw new Error(tr('wbpanel.settings.loadFailed', 'Cannot read settings'));
        apply(result.settings);
        setState({status: 'ready', settings: result.settings});
      })
      .catch(error => { if (alive) setState({status: 'error', settings: null, error: errorMessage(error)}); });
    return () => { alive = false; };
  }, []);
  const update = key => event => setForm(current => ({...current, [key]: event.target.value}));
  const persist = async () => {
    setBusy(true);
    setErrors({});
    setNote(null);
    try {
      const patch = {
        directory: {defaultWorkspace: form.defaultWorkspace.trim()},
        external: {externalEditor: form.externalEditor},
        panels: {'chipgo.ui': {disabledPanels: form.disabledPanels}},
        runtime: {runtimeOptions:form.runtimeOptions, ...(!runtimeUnchanged && {workspace:form.workspace.trim()})},
      }[editor];
      const result = await saveSettings(patch);
      if (!result || result.ok !== true) {
        setErrors((result && result.errors) || {form: tr('wbpanel.settings.saveFailed', 'Save failed')});
        return;
      }
      apply(result.settings);
      setState({status: 'ready', settings: result.settings});
      if (editor === 'runtime') setRestartPending(!form.runtimeOptions.next);
      setNote({kind: 'done', text: editor==='external' || editor==='panels' ? lz('已保存','Saved') : editor === 'directory'
          ? tr('wbpanel.settings.directorySaved', 'Saved. New conversations will use this directory.')
          : form.runtimeOptions.next ? lz('已保存。请在任务结束后重启应用。','Saved. Restart the app after active jobs finish.')
          : tr('wbpanel.settings.runtimeSaved', 'Saved. Restart the service to apply environment changes.')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setBusy(false);
    }
  };
  const restartSavedRuntime = async () => {
    setBusy(true);
    setNote({kind:'done', text:tr('wbpanel.settings.savedRestarting', 'Saved. Restarting the service…')});
    try {
      await restartHost();
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setBusy(false);
    }
  };
  const chooseWorkspace = async (key = 'workspace') => {
    try {
      const result = await pickDirectory(key === 'defaultWorkspace' ? tr('wbpanel.settings.defaultWorkspace', 'Default conversation directory') : tr('wbpanel.settings.pickWorkspace', 'Choose tool directory'));
      if (result && !result.cancelled && Array.isArray(result.paths) && result.paths[0]) {
        setForm(current => ({...current, [key]: result.paths[0]}));
      }
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const [storageInfo, setStorageInfo] = useState(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageDraft, setStorageDraft] = useState('');
  const [storageRestartRequired, setStorageRestartRequired] = useState(false);
  const openEditor = name => {
    apply(state.settings);
    setStorageDraft(storageInfo?.dataDir || '');
    setErrors({});
    setNote(null);
    setEditor(name);
  };
  useEffect(() => {
    const show = event => {
      if (!['directory','storage','runtime','external','panels'].includes(event.detail) || busy || storageBusy || editor) return;
      openEditor(event.detail);
      event.preventDefault();
    };
    window.addEventListener('chipgo-settings-editor', show);
    return () => window.removeEventListener('chipgo-settings-editor', show);
  });
  const closeEditor = () => {
    if (busy || storageBusy) return;
    setEditor(null);
    setErrors({});
    setNote(null);
    apply(state.settings);
  };
  useEffect(() => {
    let alive = true;
    getStorageInfo()
      .then(result => { if (alive && result && result.ok === true) setStorageInfo(result); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const changeStorageDir = async () => {
    try {
      const picked = await chooseStorageDir();
      if (!picked || picked.cancelled || !Array.isArray(picked.paths) || !picked.paths[0]) return;
      setStorageDraft(picked.paths[0]);
      setNote(null);
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const saveStorageDir = async () => {
    setStorageBusy(true);
    setNote(null);
    try {
      const target = storageDraft.trim();
      if (!target || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(target)) {
        setNote({kind: 'error', text: tr('wbpanel.settings.absoluteDirectory', 'Enter an absolute directory path.')});
        return;
      }
      const result = await setStorageDir(target);
      if (!result || result.ok !== true) {
        setNote({kind: 'error', text: (result && result.message) || tr('wbpanel.settings.storageFailed', 'Could not change the data directory')});
        return;
      }
      setStorageInfo(current => current ? {...current, dataDir: result.dir, relocated: true} : current);
      setStorageDraft(result.dir);
      const needsRestart = storageRestartRequired || result.restartRequired === true;
      setStorageRestartRequired(needsRestart);
      setNote({kind: 'done', text: needsRestart
        ? tr('wbpanel.settings.storageChanged', 'Data directory updated. Restart the application to finish the switch.')
        : tr('wbpanel.settings.saved', 'Saved.')});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setStorageBusy(false);
    }
  };
  const [detecting, setDetecting] = useState(false);
  const detectWorkspace = async () => {
    setDetecting(true);
    setNote(null);
    try {
      const result = await detectEdaWorkspace();
      const candidates = result && result.ok === true && Array.isArray(result.candidates) ? result.candidates : [];
      if (candidates.length === 0) {
        setNote({kind: 'error', text: tr('wbpanel.settings.detectEmpty', 'No tool directory found. Choose it manually.')});
        return;
      }
      if (candidates.length > 1) {
        setNote({kind: 'error', text: tr('wbpanel.settings.binding.ambiguous-detected')});
        return;
      }
      const [best] = candidates;
      setForm(current => ({...current, workspace: best.workspace}));
      setNote({kind: 'done', text: tr('wbpanel.settings.detectFound', 'Found a tool directory in {project}. Save and restart the service to apply.').replace('{project}', best.project)});
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    } finally {
      setDetecting(false);
    }
  };
  if (state.status === 'loading') return <div className="eda-general-settings"><p role="status">{tr('wbpanel.settings.loading', 'Reading settings…')}</p></div>;
  if (state.status === 'error') {
    return <div className="eda-general-settings"><p role="alert">{tr('wbpanel.settings.unavailable', 'Settings unavailable: ')}{state.error}</p></div>;
  }
  const bindingReason = state.settings?.workspaceBinding?.reason;
  const bindingIssue = ['invalid-explicit', 'ambiguous-detected'].includes(bindingReason)
    ? tr('wbpanel.settings.binding.' + bindingReason)
    : null;
  const directoryTitle = tr('wbpanel.settings.defaultWorkspace', 'Default conversation directory');
  const storageTitle = tr('wbpanel.settings.storageDir', 'Conversation data directory');
  const runtimeTitle = tr('wbpanel.settings.env', 'Execution environment');
  const externalTitle=lz('外部编辑器','External editor');
  const panelsTitle = lz('工作台面板', 'Workbench panels');
  const editorTitle = {directory:directoryTitle, storage:storageTitle, runtime:runtimeTitle, external:externalTitle, panels:panelsTitle}[editor];
  return (
    <>
      <div className="eda-general-settings" data-eda-settings>
        <SettingsRow label={directoryTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="directory" aria-haspopup="dialog" onClick={() => openEditor('directory')}>{tr('wbpanel.settings.editDirectory', 'Set directory')}</Button>
        </SettingsRow>
        <SettingsRow label={storageTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="storage" aria-haspopup="dialog" onClick={() => openEditor('storage')}>{tr('wbpanel.settings.editDirectory', 'Set directory')}</Button>
        </SettingsRow>
        {bindingIssue && <p role="status" className="eda-hint" data-eda-settings-binding>{bindingIssue}</p>}
        <InstalledComponents info={state.settings?.componentSet} />
        <SettingsRow label={runtimeTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="runtime" aria-haspopup="dialog" onClick={() => openEditor('runtime')}>{tr('wbpanel.settings.configure', 'Configure')}</Button>
        </SettingsRow>
        <SettingsRow label={externalTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="external" aria-haspopup="dialog" onClick={()=>openEditor('external')}>
            {state.settings?.externalEditor==='system'?lz('关联应用','Associated app'):state.settings?.externalEditor??'VS Code'}
          </Button>
        </SettingsRow>
        {Array.isArray(state.settings?.['chipgo.ui']?.disabledPanels) && <SettingsRow label={panelsTitle}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="panels" aria-haspopup="dialog"
            onClick={() => openEditor('panels')}>{tr('wbpanel.settings.configure', 'Configure')}</Button>
        </SettingsRow>}
        {storageInfo?.uninstall && <SettingsRow label={lz('卸载 ChipGO', 'Uninstall ChipGO')}>
          <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-open="uninstall"
            aria-haspopup="dialog" disabled={storageRestartRequired || busy || storageBusy}
            onClick={() => openEditor('uninstall')}>{lz('卸载…', 'Uninstall…')}</Button>
        </SettingsRow>}
      </div>
      {editor === 'uninstall' && storageInfo?.uninstall && <UninstallDialog info={storageInfo} onClose={closeEditor} />}
      <Modal open={editor !== null && editor !== 'uninstall'} onClose={closeEditor} title={editorTitle}
        closeLabel={tr('wbpanel.settings.close', 'Close')} className="eda-setting-dialog" contentClassName="eda-setting-dialog-content" backdropBlur={false}
        footer={<div className="eda-setting-actions">
          <Button variant="toolbar" className="eda-setting-launch" disabled={busy || storageBusy} onClick={closeEditor}>{tr('wbpanel.settings.close', 'Close')}</Button>
          {editor === 'storage' && storageRestartRequired && <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="storage-relaunch" disabled={storageBusy} onClick={() => void relaunchApp()}>{tr('wbpanel.settings.storageRestart', 'Restart app')}</Button>}
          {editor === 'runtime' && restartPending && runtimeUnchanged ?
            <Button variant="primary" className="eda-setting-button" data-eda-settings-action="restart" disabled={busy} onClick={() => void restartSavedRuntime()}>{lz('重启服务','Restart service')}</Button> :
          <Button variant="primary" className="eda-setting-button" data-eda-settings-action="save" disabled={busy || storageBusy || (editor === 'storage' && storageInfo?.canRelocate !== true)} onClick={() => void (editor === 'storage' ? saveStorageDir() : persist())}>{tr('wbpanel.settings.save', 'Save')}</Button>}
        </div>}>
        <div className="eda-settings-form" data-eda-settings-editor={editor}>
          {editor === 'panels' && <PanelChoices busy={busy} disabledPanels={form.disabledPanels} onChange={disabledPanels => {
            setForm(current => ({...current, disabledPanels}));
            setNote(null);
            setErrors({});
          }}/>}
          {editor==='external'&&<SettingsRow label={externalTitle} inputId="eda-setting-external">
            <select id="eda-setting-external" className="eda-input" value={form.externalEditor} onChange={update('externalEditor')}>
              {['VS Code','GVim','Emacs','system'].map(name=><option key={name} value={name}>{name==='system'?lz('关联应用','Associated app'):name}</option>)}
            </select>
          </SettingsRow>}
          {editor === 'directory' && <DirectorySettingField id="defaultWorkspace" label={directoryTitle} hint={tr('wbpanel.settings.defaultWorkspaceHint', 'Leave empty to use workspaces/default-workspace in your user data directory for new conversations.')} value={form.defaultWorkspace} onChange={update('defaultWorkspace')} onChoose={() => void chooseWorkspace('defaultWorkspace')} disabled={busy} />}
          {editor === 'storage' && <DirectorySettingField id="storageDirectory" label={storageTitle} hint={tr('wbpanel.settings.storageDefault', 'Stores conversations, attachments and preferences. Restart the app after changing this directory.')} value={storageDraft} onChange={event => setStorageDraft(event.target.value)} onChoose={() => void changeStorageDir()} disabled={storageBusy || storageInfo?.canRelocate !== true} />}
          {editor === 'runtime' && <>
            <RuntimeSettings value={form.runtimeOptions} disabled={busy} onChange={patch=>{
              setForm(current=>({...current,runtimeOptions:{...current.runtimeOptions,...patch}}));
              setRestartPending(false);
              setNote(null);
            }}/>
            <SettingsRow stacked label={tr('wbpanel.settings.workspace', 'Tool directory')} inputId="eda-setting-workspace" hint={tr('wbpanel.settings.workspaceHint', 'Directory containing the design tools and scripts. Separate from conversation files.')}>
              <Input id="eda-setting-workspace" aria-describedby="eda-setting-workspace-hint" className="eda-setting-input" type="text" data-eda-setting="workspace" value={form.workspace} onChange={update('workspace')} spellCheck={false} />
              <div className="eda-setting-actions">
                <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="detect-workspace" disabled={busy || detecting} onClick={() => void detectWorkspace()}>{tr('wbpanel.settings.detectWorkspace', 'Auto-detect')}</Button>
                <Button variant="toolbar" className="eda-setting-launch" data-eda-settings-action="pick-workspace" onClick={() => void chooseWorkspace()}>{tr('wbpanel.action.chooseDir', 'Choose directory')}</Button>
              </div>
            </SettingsRow>
          </>}
          {Object.keys(errors).length > 0 && <ul className="eda-setting-errors" role="alert" data-eda-settings-errors>{Object.entries(errors).map(([field, message]) => <li key={field}>{message}</li>)}</ul>}
          {note && <p className="eda-setting-feedback" role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>}
        </div>
      </Modal>
    </>
  );
}
