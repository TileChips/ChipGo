import React, {useLayoutEffect, useRef, useState} from 'react';
import {IconChevronDownOutlineRegular, Menu} from '@deepseek-ai/dsh-client-ui-primitives';
import {IconFile} from './icons.jsx';
import {promptTemplates} from './prompt-template-catalog.mjs';

import {usePersonalTemplates} from './template-settings.jsx';

let visibleMenu;
export function promptTemplateAction(action, id) {
  if (!visibleMenu?.available()) throw Error('Choose a workspace in a new conversation to use prompt templates');
  return action === 'open-prompt-templates' ? visibleMenu.open() : visibleMenu.choose(id);
}
export function dismissPromptTemplates() {
  return visibleMenu?.dismiss() ?? false;
}

export function PromptTemplates({sessionId, styles, initializeDraft, readDraft, t}) {
  const english = t('__lang') === 'en';
  const {items} = usePersonalTemplates();
  const options = [
    ...promptTemplates.map(row => ({id:row.id, ...row[english ? 'en' : 'zh']})),
    ...items.map(row => ({...row, summary:english ? 'My template' : '我的模板'})),
  ];
  const label = english ? 'Prompt templates' : '提示词模板';
  const hint = english ? 'Choose a workspace to use a template' : '选择工作区后即可使用模板';
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState(null);
  const [error, setError] = useState(false);
  const choose = id => {
    const item = options.find(option => option.id === id);
    if (!item) throw Error('Unknown prompt template');
    const replace = last?.sessionId === sessionId && readDraft() === last.text;
    const applied = initializeDraft(item.prompt, replace ? 'replace' : 'append') === 'applied';
    setError(!applied);
    setOpen(false);
    if (applied) {
      setLast({sessionId, text:item.prompt, id});
      window.dispatchEvent(new CustomEvent('chipgo-prompt-template-applied', {detail:{sessionId, template:id}}));
      const editor = trigger.current?.closest('[data-phase="hero"]')?.querySelector('[contenteditable="true"][role="textbox"]');
      editor?.focus({preventScroll:true});
    }
    return {template:id, applied};
  };
  useLayoutEffect(() => {
    const menu = {
      available:() => sessionId && trigger.current?.getClientRects().length > 0,
      open:() => {
        setOpen(true);
        return {options:options.map(({id, label}) => ({id, label}))};
      },
      choose,
      dismiss:() => { setOpen(false); return open; },
    };
    visibleMenu = menu;
    return () => { if (visibleMenu === menu) visibleMenu = undefined; };
  });
  return <>
    <Menu open={!!sessionId && open} onClose={() => setOpen(false)} onSelect={choose}
      align="start" portal className={styles.menuAnchor} selectedId={last?.sessionId === sessionId ? last?.id : undefined}
      items={options.map(({id,label,summary}) => ({id,label:<span className={styles.item} data-eda-prompt-template={id}>
        <span data-eda-template-name="" className={styles.itemName}>{label}</span><span className={styles.itemDesc}>{summary}</span>
      </span>}))}
      anchor={<button ref={trigger} type="button" className={styles.seat} data-eda-prompt-templates=""
        aria-haspopup="menu" aria-expanded={open} disabled={!sessionId} title={sessionId ? label : hint}
        onClick={() => setOpen(value => !value)}>
        <IconFile size={14} className={styles.seatIcon}/>
        <span className={styles.seatLabel}>{label}</span>
        <IconChevronDownOutlineRegular className={styles.chevron}/>
      </button>}/>
    {error && <span role="alert">{english ? 'The draft is busy. Try again.' : '草稿正忙，请重试。'}</span>}
  </>;
}
