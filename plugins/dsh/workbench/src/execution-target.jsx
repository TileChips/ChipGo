import React, {useEffect, useState} from 'react';
import {desktopBridge, errorMessage, executionTarget} from './bridge.js';
import {lz} from './i18n.js';
import {WorkbenchSelect} from './workbench-select.jsx';

export function ExecutionTarget({active}) {
  const supported = typeof desktopBridge()?.executionTarget === 'function';
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);
  useEffect(() => {
    if (!supported || !active) return;
    let current = true;
    executionTarget('read').then(({target}) => {
      if (current) {
        setSaved(target);
        setDraft(target);
      }
    }).catch(error => {if (current) setNotice({error:true,text:errorMessage(error)});});
    return () => {current = false;};
  }, [active, supported]);
  if (!supported) return null;
  const update = (field,value) => {
    setDraft({...draft,[field]:value});
    setNotice(null);
  };
  const submit = async action => {
    setBusy(action);
    setNotice(null);
    try {
      const result = await executionTarget(action,draft);
      if (action === 'save') {
        setSaved(result.target);
        setDraft(result.target);
        setNotice({text:lz('已保存。下次确认新的后端任务时生效。','Saved for the next newly confirmed backend task.')});
      } else {
        setNotice(result.report.passed
          ? {text:lz('SSH、工艺库和功耗仿真工具已通过检查。','SSH, process libraries and power simulation tools passed the check.')}
          : {error:true,text:result.report.checks[0]?.detail || result.report.summary});
      }
    } catch (error) {
      setNotice({error:true,text:errorMessage(error)});
    } finally {
      setBusy(null);
    }
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const ssh = draft?.mode === 'ssh';
  return <section className="eda-execution-target" aria-label={lz('ORFS 执行位置','ORFS execution location')}
    aria-busy={!!busy} data-eda-execution-target={saved?.mode || 'loading'}>
    {draft && <form className="eda-execution-target-form" onSubmit={event=>{event.preventDefault();void submit('save');}}>
      <div className="eda-field">
        <span>{lz('ORFS 执行位置','ORFS execution location')}</span>
        <WorkbenchSelect id="executionTargetMode" label={lz('ORFS 执行位置','ORFS execution location')}
          value={draft.mode} disabled={!!busy} onChange={mode=>update('mode',mode)}
          options={[
            {id:'local',label:lz('本机','Local')},
            {id:'ssh',label:lz('SSH 服务器','SSH server')},
          ]}/>
      </div>
      {ssh && <div className="eda-execution-target-fields">
        <label className="eda-field">
          <span>{lz('OpenSSH 主机别名','OpenSSH host alias')}</span>
          <input className="eda-input eda-mono" value={draft.host} placeholder="eda-cloud" autoCorrect="off" spellCheck={false}
            maxLength={128} required disabled={!!busy} onChange={event=>update('host',event.target.value)}/>
        </label>
        <label className="eda-field">
          <span>{lz('远端工作目录','Remote workspace')}</span>
          <input className="eda-input eda-mono" value={draft.root} placeholder="/srv/eda/chipgo" autoCorrect="off" spellCheck={false}
            maxLength={1024} required disabled={!!busy} onChange={event=>update('root',event.target.value)}/>
        </label>
      </div>}
      {(ssh || dirty) && <div className="eda-execution-target-footer">
        {ssh && <p className="eda-hint">{lz('使用本机 OpenSSH 配置和已验证的主机密钥。','Uses your local OpenSSH configuration and verified host key.')}</p>}
        <div className="eda-row eda-execution-target-actions">
          {ssh && <button className="eda-btn eda-btn-sm eda-btn-outline" type="button" disabled={!!busy || !draft.host.trim() || !draft.root.trim()}
            onClick={()=>void submit('test')}>{busy === 'test'?lz('正在测试…','Testing…'):lz('测试连接','Test connection')}</button>}
          <button className="eda-btn eda-btn-sm" type="submit" disabled={!!busy || !dirty}>
            {busy === 'save'?lz('正在保存…','Saving…'):lz('保存','Save')}
          </button>
        </div>
      </div>}
    </form>}
    {notice && <p className={notice.error?'eda-alert':'eda-hint'} role={notice.error?'alert':'status'}>{notice.text}</p>}
  </section>;
}
