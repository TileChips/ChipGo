import React, {useEffect, useState, useSyncExternalStore} from 'react';
import {desktopBridge} from './bridge.js';
import {lz} from './i18n.js';
import {IconFile, IconPlus} from './icons.jsx';

const listeners = new Set();
let state = {items:[]};
let loading;

function subscribe(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

async function request(change) {
  let next;
  try { next = await desktopBridge()?.promptTemplates?.(change); } catch {}
  if (!next?.ok && change) return next?.error || 'write';
  state = next?.ok ? next : {items:[], error:'read'};
  for (const notify of listeners) notify();
}

export function usePersonalTemplates() {
  const snapshot = useSyncExternalStore(subscribe, () => state);
  useEffect(() => { loading ??= request(); }, []);
  return snapshot;
}

function message(code) {
  switch (code) {
    case 'read': return lz('无法读取本机模板。请检查数据目录。', 'Could not read templates. Check the data directory.');
    case 'write': return lz('保存失败，请检查磁盘空间和写入权限。', 'Could not save. Check disk space and write access.');
    case 'duplicate': return lz('已有同名模板，请换个名称。', 'A template already uses this name.');
    case 'missing': return lz('此模板已被删除。', 'This template has been deleted.');
    case 'limit': return lz('模板数量已达上限。', 'Template limit reached.');
    default: return lz('请填写有效的名称和提示词。', 'Enter a valid name and prompt.');
  }
}

export function TemplateSettings() {
  const {items, limits, error} = usePersonalTemplates();
  const [draft,setDraft] = useState(null);
  const [busy,setBusy] = useState(false);
  const [confirm,setConfirm] = useState(false);
  const [problem,setProblem] = useState(null);
  const [notice,setNotice] = useState('');
  const edit = row => {
    setDraft(row);
    setNotice('');
    setProblem(null);
    setConfirm(false);
  };
  const change = async action => {
    if (busy) return;
    setBusy(true);
    const failure = await request(action === 'delete' ? {action,id:draft.id} : {action,...draft});
    setBusy(false);
    if (failure) return setProblem(failure);
    edit(null);
    setNotice(action === 'delete' ? lz('模板已删除', 'Template deleted') : lz('模板已保存', 'Template saved'));
  };
  const full = items.length >= limits?.count;
  return <section className="eda-templates" data-eda-template-settings="">
    <header>
      <h2>{lz('我的模板','My templates')}</h2>
      {!draft && limits && <button type="button" className="eda-btn eda-btn-outline" disabled={full}
        data-eda-template-new="" onClick={() => edit({label:'',prompt:''})}>
        <IconPlus size={14}/>{lz('新建模板','New template')}
      </button>}
    </header>
    <p>{lz('模板只保存在本机。在新对话中选择工作区后，从「提示词模板」插入草稿，编辑后再发送。',
      'Saved on this device. In a new conversation, choose a workspace and select a prompt template to edit before sending.')}</p>
    {error && <div role="alert">{message(error)} <button className="eda-btn eda-btn-outline" type="button"
      onClick={() => request()}>{lz('重试','Retry')}</button></div>}
    {draft && <form onSubmit={event => {event.preventDefault(); if (!confirm) void change('save');}}>
      <label>{lz('模板名称','Template name')}
        <input autoFocus className="eda-input" data-eda-template-label="" value={draft.label} required
          maxLength={limits.label} disabled={busy || confirm} onChange={e => {setDraft({...draft,label:e.target.value});setProblem(null);}}/>
      </label>
      <label>{lz('提示词','Prompt')}
        <textarea className="eda-textarea" data-eda-template-text="" rows={8} value={draft.prompt} required
          maxLength={limits.prompt} disabled={busy || confirm} onChange={e => setDraft({...draft,prompt:e.target.value})}/>
      </label>
      {problem && <p role="alert">{message(problem)}</p>}
      <footer>
        {confirm ? <>
          <span>{lz('删除这个模板？','Delete this template?')}</span>
          <button type="button" disabled={busy} className="eda-btn eda-btn-outline"
            onClick={() => setConfirm(false)}>{lz('取消','Cancel')}</button>
          <button type="button" disabled={busy} className="eda-btn eda-btn-outline" data-eda-template-delete-confirm=""
            onClick={() => change('delete')}>{lz('确认删除','Confirm deletion')}</button>
        </> : <>
          {draft.id && <button type="button" disabled={busy} data-eda-template-delete=""
            className="eda-btn eda-btn-quiet" onClick={() => setConfirm(true)}>{lz('删除','Delete')}</button>}
          <button type="button" disabled={busy} className="eda-btn eda-btn-outline" onClick={() => edit(null)}>{lz('取消','Cancel')}</button>
          <button type="submit" data-eda-template-save="" className="eda-btn eda-btn-primary"
            disabled={busy || !draft.label.trim() || !draft.prompt.trim()}>{lz('保存','Save')}</button>
        </>}
      </footer>
    </form>}
    {!draft && limits && <>
      {full && <p>{message('limit')}</p>}
      {items.length ? <ul>{items.map(row => <li key={row.id}>
        <button type="button" data-eda-template-edit={row.id} onClick={() => edit(row)}>
          <IconFile size={16}/><strong>{row.label}</strong><span>{lz('编辑','Edit')}</span>
        </button>
      </li>)}</ul> : <div className="eda-template-empty">
        <IconFile size={20}/>{lz('还没有自定义模板','No custom templates yet')}
      </div>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
