import React, {useContext, useEffect, useRef, useState} from 'react';
import {Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {lz} from './i18n.js';
import {closeWorkbenchSelect} from './workbench-select.jsx';
import {FileSidebarContext, OpenFileSidebarButton} from './file-sidebar.jsx';

// Named UI actions shared by human controls and the authenticated desktop API.
// Entries are owned by mounted components; callers cannot supply selectors/content.
const entries = new Map();
let active = null;
const visible = entry => entry?.node.current && !entry.node.current.closest('[hidden],details:not([open])') && entry.node.current.getClientRects().length>0;
const visibleEntry = (id, node) => [...(entries.get(id) ?? [])].find(entry => (!node || entry.node.current === node) && visible(entry));
export const detailSnapshot = () => active?.id ?? null;
export const availableWorkbenchDetails = () => [...entries.keys()].flatMap(id => {
  const entry = visibleEntry(id);
  return entry ? [{id, title:entry.title()}] : [];
});
export function closeWorkbenchDetail() {
  active?.close();
  active = null;
}
export function openWorkbenchDetail(id, node) {
  const entry = visibleEntry(id, node);
  if (!entry) throw Error('Detail is not available in the selected page');
  closeWorkbenchSelect();
  closeWorkbenchDetail();
  active = entry;
  entry.open();
  return {detail: id};
}

export function openWorkbenchDetailInSidebar() {
  if (!active) throw Error('Open a file preview first');
  return active.moveToSidebar();
}

export function DetailButton({id, title, children, onOpen, trigger, footerActions, sidebarPreview, className = '', dialogClassName = '', ...props}) {
  const [open, setOpen] = useState(false);
  const node = useRef(null);
  const callbacks = useRef(null);
  const openSidebar = useContext(FileSidebarContext);
  const close = () => { setOpen(false); if (active?.node === node) active = null; };
  const moveToSidebar = () => {
    if (!sidebarPreview || !openSidebar) throw Error('The file preview is not ready');
    const result = openSidebar(sidebarPreview);
    close();
    return result;
  };
  callbacks.current = {close, onOpen, title, moveToSidebar};
  useEffect(() => {
    const entry = {id, node, title: () => callbacks.current.title, close: () => callbacks.current.close(), moveToSidebar: () => callbacks.current.moveToSidebar(), open: () => { setOpen(true); callbacks.current.onOpen?.(); }};
    const group = entries.get(id) ?? new Set();
    group.add(entry);
    entries.set(id, group);
    return () => {
      group.delete(entry);
      if (!group.size) entries.delete(id);
      if (active === entry) active = null;
    };
  }, [id]);
  return <>
    <button ref={node} type="button" className={`eda-btn eda-btn-outline eda-detail-trigger ${className}`} aria-haspopup="dialog" data-eda-detail-open={id} onClick={event => openWorkbenchDetail(id,event.currentTarget)} {...props}>{trigger || title}</button>
    <Modal open={open} onClose={close} title={title} closeLabel={lz('关闭', 'Close')} className={`eda-detail-dialog ${dialogClassName}`} contentClassName="eda-detail-dialog-content" backdropBlur={false}
      footer={<div className="eda-row">
        {footerActions}
        {sidebarPreview && openSidebar && <OpenFileSidebarButton onOpen={moveToSidebar}/>}
        <button type="button" className="eda-btn eda-btn-outline" onClick={close}>{lz('关闭', 'Close')}</button>
      </div>}>
      <div className="eda-detail-body" data-eda-detail={id}>{children}</div>
    </Modal>
  </>;
}
