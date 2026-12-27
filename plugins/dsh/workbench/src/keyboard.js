import {dshDom} from './dsh-dom.mjs';
import {lz} from './i18n.js';

const treeRow = '[role="treeitem"][data-row-key]';
const groupSection = dshDom.groupSection;
const flatList = dshDom.flatList;
const sessionRow = '[data-row-key^="session:"][draggable="true"]';
const resizeHandle = `${dshDom.frame} > ${dshDom.handle}[data-side]`;
const scrollRegions = `[data-conversation-scroll], ${dshDom.tablePane}`;
const observedControls = `${treeRow}, ${resizeHandle}, ${scrollRegions}, [data-eda-file-sidebar]`;
const modal = 'dialog[open], [aria-modal="true"], [data-shortcut-modal], [role="menu"], [role="listbox"]';
const visible = element => element?.getClientRects().length && !element.closest('[inert], [hidden], [aria-hidden="true"]') && getComputedStyle(element).visibility === 'visible';
const firstVisible = (root, selector) => [...root.querySelectorAll(selector)].find(visible);
export const hasOpenOverlay = () => !!firstVisible(document, modal);
const selectedSurfaceTab = '[data-eda-surface-tab][aria-selected="true"]';

function focus(element) {
  if (!visible(element)) return false;
  if (!element.matches('button, input, textarea, select, a[href], [tabindex], [contenteditable]')) element.tabIndex = -1;
  element.focus({preventScroll: true});
  return document.activeElement === element;
}

function focusNextRegion(backwards) {
  const sidebar = firstVisible(document, dshDom.sidebarCol);
  const content = firstVisible(document, dshDom.centerCol);
  const right = firstVisible(document, '[data-sidebar-right-open]');
  const header = content && firstVisible(content, `.eda-wb-header, ${dshDom.conversationHeader}`);
  const regions = [
    [sidebar, '[role="treeitem"][tabindex="0"], button:not(:disabled)'],
    [header, selectedSurfaceTab],
    [content, '[data-eda-workbench-scroll], [data-conversation-scroll], [contenteditable="true"]'],
    [right, '[role="tab"][aria-selected="true"], [data-eda-file-sidebar] button, button:not(:disabled)'],
  ].filter(([region]) => !!region);
  if (!regions.length) return;
  const current = regions.findIndex(([region]) => region.contains(document.activeElement));
  const index = current < 0 ? (backwards ? regions.length - 1 : 0) : (current + (backwards ? -1 : 1) + regions.length) % regions.length;
  const [region, selector] = regions[index];
  focus(firstVisible(region, selector) || (region === header && firstVisible(region, 'button:not(:disabled)')) || region);
}

function treeKeys(event, row) {
  const tree = row.closest('[role="tree"]');
  if (!tree) return false;
  const rows = [...tree.querySelectorAll(treeRow)].filter(visible);
  const index = rows.indexOf(row);
  if (event.key === 'Enter' || event.key === ' ') {
    if (!event.repeat) row.click();
  } else if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
    const menu = firstVisible(row, 'button[aria-haspopup="menu"]');
    if (!menu) return false;
    menu.focus();
    if (!event.repeat) menu.click();
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    const expanded = row.getAttribute('aria-expanded');
    if (expanded === (event.key === 'ArrowLeft' ? 'true' : 'false')) row.click();
    else if (event.key === 'ArrowRight' && expanded === 'true') {
      const child = row.closest(groupSection)?.querySelectorAll(treeRow)[1];
      if (child) moveTreeFocus(rows, child);
    } else if (event.key === 'ArrowLeft') {
      const group = row.closest(groupSection);
      const parent = expanded === null ? group : group?.parentElement?.closest(groupSection);
      const owner = parent?.querySelector(treeRow);
      if (owner && rows.includes(owner)) moveTreeFocus(rows, owner);
    }
  } else {
    const next = {ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1}[event.key];
    if (next === undefined) return false;
    if (rows[next]) moveTreeFocus(rows, rows[next]);
  }
  return true;
}

function moveTreeFocus(rows, row) {
  if (!rows.includes(row)) return;
  rows.forEach(item => { item.tabIndex = item === row ? 0 : -1; });
  row.focus();
}

function moveTreeRow(ctx, row, direction) {
  if (!row.draggable) return null;
  const key = row.dataset.rowKey;
  const group = row.closest(groupSection);
  if (key.startsWith('workspace:')) {
    if (!group) return null;
    const rows = [...group.parentElement.children].filter(child => child.matches(groupSection))
      .map(sibling => sibling.querySelector('[data-row-key^="workspace:"]')).filter(item => item?.draggable);
    const index = rows.indexOf(row);
    if (!rows[index + direction]) return null;
    const anchor = rows[index + (direction < 0 ? -1 : 2)]?.dataset.rowKey.slice('workspace:'.length);
    return ctx.workspaces.insertBefore(key.slice('workspace:'.length), anchor);
  }
  if (!key.startsWith('session:')) return null;
  const host = ctx.slots.hostFace();
  const entry = ctx.slots.entriesOfSlot('sidebar.workspaces')[0];
  const store = entry && host.storeOf(entry);
  if (!store?.actions?.setSessionOrder) return null;
  const flat = row.closest(flatList);
  const list = flat || group;
  const groupKey = flat ? '__flat_session_order__' : group?.querySelector('[data-row-key^="workspace:"]')?.dataset.rowKey.slice('workspace:'.length);
  if (groupKey === undefined) return null;
  const {items, pinnedSessionIds} = ctx.workspaces.list.getSnapshot();
  const id = key.slice('session:'.length);
  const pinned = new Set(pinnedSessionIds);
  const renderedIds = (container, itemSelector) => [...container.querySelectorAll(sessionRow)]
    .filter(item => item.closest(itemSelector) === container)
    .map(item => item.dataset.rowKey.slice('session:'.length));
  const rows = renderedIds(list, flat ? flatList : groupSection);
  const peers = rows.filter(peer => pinned.has(peer) === pinned.has(id));
  const neighbor = peers[peers.indexOf(id) + direction];
  if (!neighbor) return null;
  const {sessionOrderByAccount, orderBy} = store.getSnapshot();
  const {ids, byId} = ctx.sessions.list.getSnapshot();
  const byRecency = [...ids].sort((a, b) => (byId[b]?.updatedAt ?? 0) - (byId[a]?.updatedAt ?? 0));
  const grouped = new Set(items.flatMap(item => item.sessionIds));
  const orders = Object.fromEntries(items.map(item => [item.workspaceId, item.sessionIds]));
  orders[''] = byRecency.filter(item => !grouped.has(item));
  orders.__flat_session_order__ = byRecency;
  const saved = orderBy === 'manual' ? sessionOrderByAccount[groupKey] ?? [] : [];
  const existing = [...new Set([...saved, ...rows, ...(orders[groupKey] ?? [])])];
  const next = existing.filter(item => item !== id);
  next.splice(next.indexOf(neighbor) + (direction > 0 ? 1 : 0), 0, id);
  store.actions.setSessionOrder(groupKey, next, orderBy === 'manual' ? sessionOrderByAccount : orders);
  return Promise.resolve();
}

function handleResize(event, handle, layout) {
  const left = handle.dataset.side === 'sidebar';
  const setter = left ? layout.panels?.setSidebar : layout.panels?.setRightbar;
  if (!setter || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return false;
  const frameWidth = handle.parentElement.clientWidth;
  const width = resizeWidth(handle);
  const step = (event.shiftKey ? 40 : 16) * (left === (event.key === 'ArrowRight') ? 1 : -1);
  const minimum = left ? 264 : 300;
  const maximum = left ? 420 : Math.max(300, Math.round(frameWidth * .7));
  const next = event.key === 'Home' ? minimum : event.key === 'End' ? maximum : width + step;
  setter(next);
  return true;
}

function resizeWidth(handle) {
  const edge = parseFloat(handle.style.left);
  return handle.dataset.side === 'sidebar' ? edge : handle.parentElement.clientWidth - edge;
}

function prepareControls(layout) {
  for (const tree of document.querySelectorAll('[role="tree"]:has([data-row-key])')) {
    const rows = [...tree.querySelectorAll(treeRow)].filter(visible);
    const selected = rows.find(row => row.contains(document.activeElement)) ||
      rows.find(row => row.getAttribute('tabindex') === '0') || rows.find(row => row.getAttribute('aria-selected') === 'true') || rows[0];
    for (const row of rows) if (row.tabIndex !== (row === selected ? 0 : -1) || !row.hasAttribute('tabindex')) row.tabIndex = row === selected ? 0 : -1;
  }
  for (const pane of document.querySelectorAll(scrollRegions)) {
    if (!pane.hasAttribute('tabindex')) pane.tabIndex = 0;
    pane.setAttribute('role', 'region');
    pane.setAttribute('aria-label', pane.matches('[data-conversation-scroll]') ? lz('对话记录', 'Conversation history') : lz('轨迹记录', 'Trajectory records'));
  }
  for (const handle of document.querySelectorAll(resizeHandle)) {
    const left = handle.dataset.side === 'sidebar';
    if (!(left ? layout.panels?.setSidebar : layout.panels?.setRightbar)) continue;
    const pane = handle.parentElement.querySelector(left ? dshDom.sidebarCol : '[data-rightbar-col]');
    if (!pane) continue;
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', left ? lz('调整左侧栏宽度', 'Resize left sidebar') : lz('调整右侧栏宽度', 'Resize right sidebar'));
    handle.setAttribute('aria-valuenow', String(Math.round(resizeWidth(handle))));
    handle.setAttribute('aria-valuemin', left ? '264' : '300');
    handle.setAttribute('aria-valuemax', String(left ? 420 : Math.max(300, Math.round(handle.parentElement.clientWidth * .7))));
  }
}

export function focusSurface() {
  const tab = firstVisible(document, selectedSurfaceTab);
  const composer = firstVisible(document, `${dshDom.centerCol} [contenteditable="true"]`);
  focus(tab || composer || firstVisible(document, '[data-eda-workbench-scroll]'));
}

export function installKeyboard(ctx, navigation) {
  const disposers = [];
  let frame;
  const prepare = () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      prepareControls(ctx.layout);
    });
  };
  const observer = new MutationObserver(records => {
    const changed = records.some(({target, attributeName, addedNodes, removedNodes}) => {
      if (attributeName === 'style') return target.matches(`${dshDom.frame}, ${dshDom.handle}`);
      if (attributeName) return target.matches(`${treeRow}, [data-sidebar-right-open]`);
      return target.parentElement?.closest('[role="tree"]') ||
        [...addedNodes, ...removedNodes].some(node => node instanceof Element && (node.matches(observedControls) || node.querySelector(observedControls)));
    });
    if (changed) prepare();
  });
  observer.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'style', 'aria-expanded', 'data-sidebar-right-open']});
  const stopLocale = ctx.locale.subscribe?.(prepare);
  prepare();
  const status = document.createElement('span');
  status.className = 'eda-keyboard-status';
  status.setAttribute('role', 'status');
  document.body.append(status);
  const keydown = event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (event.altKey) {
      if (!event.shiftKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || !target.matches(treeRow)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const direction = event.key === 'ArrowUp' ? -1 : 1;
      void Promise.resolve().then(async () => {
        const moved = moveTreeRow(ctx, target, direction);
        if (!moved) return;
        await moved;
        if (document.activeElement === document.body) {
          focus(firstVisible(document, `[data-row-key="${CSS.escape(target.dataset.rowKey)}"]`));
        }
      }).catch(error => {
        console.warn('Workspace order update failed:', error);
        status.textContent = lz('无法调整顺序。', 'Could not reorder this item.');
      });
      return;
    }
    let handled = false;
    if (event.key === 'F6' && !event.repeat && !target.closest(modal) && !firstVisible(document, 'dialog[open], [aria-modal="true"]')) {
      focusNextRegion(event.shiftKey);
      handled = true;
    } else if (target.matches(treeRow)) handled = treeKeys(event, target);
    else if (target.matches(resizeHandle)) handled = handleResize(event, target, ctx.layout);
    if (handled) { event.preventDefault(); event.stopPropagation(); }
  };
  // Region and reorder keys belong to the shell even when a foreground
  // widget (for example xterm) also listens for keyboard input.
  window.addEventListener('keydown', keydown, true);
  const definitions = [
    ['chat', 1, '打开对话视图', 'Open Chat view'],
    ['trajectory', 2, '打开轨迹视图', 'Open Trajectory view'],
    ['workbench', 3, '打开设计工作台', 'Open Design workbench'],
  ];
  // Our Electron shell uses the web shortcut provider. On Linux it only
  // allows punctuation for editable defaults, so contribute fixed actions.
  const fixedViews = ctx.shortcuts.runtime === 'web' && ctx.shortcuts.platform === 'linux';
  for (const [view, digit, zh, en] of definitions) {
    const binding = {code: `Digit${digit}`, modifiers: ['primary', 'shift']};
    const id = `chipgo.view.${view}`;
    const label = () => lz(zh, en);
    const available = () => !hasOpenOverlay() && (view !== 'trajectory' || !!navigation.getSnapshot().sessionId);
    const run = () => { void navigation.select(view).then(() => requestAnimationFrame(focusSurface), () => {}); };
    if (fixedViews) {
      disposers.push(ctx.shortcuts.registerFixed({id, label, group: 'application', keys: [`Ctrl+Shift+${digit}`], bindings: [binding]}));
      disposers.push(ctx.shortcuts.observeFixedInput(input => {
        if (input.type !== 'keydown') return;
        const {gesture, context} = input;
        if (gesture.code !== binding.code || !gesture.control || !gesture.shift || gesture.alt || gesture.meta ||
            gesture.composing || gesture.defaultPrevented || context.modal !== null ||
            !['page', 'editable'].includes(context.region) || !available()) return;
        input.consume();
        if (!gesture.repeat) run();
      }));
      continue;
    }
    const profiles = ['desktop:windows', 'desktop:macos', 'desktop:linux', 'web:windows', 'web:macos'];
    disposers.push(ctx.shortcuts.register({id, label, aliases: [en],
      defaults: Object.fromEntries(profiles.map(profile => [profile, binding])),
      regions: ['page', 'editable'], modals: [],
      resolve: () => available() ? {status: 'handled', run} : {status: 'pass'},
    }));
  }
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.focus.regions', label: () => lz('切换焦点区域（Shift 反向）', 'Cycle focus regions (Shift reverses)'),
    keys: ['F6', 'Shift+F6'], bindings: [{code: 'F6', modifiers: []}, {code: 'F6', modifiers: ['shift']}], group: 'application'}));
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.workspace.reorder', label: () => lz('上移或下移工作区或对话', 'Move a workspace or conversation up or down'),
    keys: ['Alt+Shift+↑', 'Alt+Shift+↓'], bindings: [{code: 'ArrowUp', modifiers: ['alt', 'shift']}, {code: 'ArrowDown', modifiers: ['alt', 'shift']}], group: 'application'}));
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.sidebar.tab.move', label: () => lz('移动右侧栏标签页','Move the focused right sidebar tab'),
    keys: ['Alt+Shift+←', 'Alt+Shift+→'], bindings: [{code: 'ArrowLeft', modifiers: ['alt', 'shift']}, {code: 'ArrowRight', modifiers: ['alt', 'shift']}], group: 'application'}));
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.sidebar.tab.float', label: () => lz('浮动或停靠右侧栏标签页','Float or dock the focused right sidebar tab'),
    keys: ['Alt+Shift+F'], bindings: [{code: 'KeyF', modifiers: ['alt', 'shift']}], group: 'application'}));
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.terminal.rename', label: () => lz('重命名选中的终端标签页','Rename the focused terminal tab'),
    keys: ['F2'], bindings: [{code: 'F2', modifiers: []}], group: 'application'}));
  disposers.push(ctx.shortcuts.registerFixed({id: 'chipgo.trajectory.range', label: () => lz('在轨迹时间线上选择范围','Select a range on the focused trajectory timeline'),
    keys: ['Shift+←', 'Shift+→'], bindings: [{code: 'ArrowLeft', modifiers: ['shift']}, {code: 'ArrowRight', modifiers: ['shift']}], group: 'application'}));
  return () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    observer.disconnect();
    stopLocale?.();
    status.remove();
    window.removeEventListener('keydown', keydown, true);
    disposers.reverse().forEach(dispose => dispose());
  };
}
