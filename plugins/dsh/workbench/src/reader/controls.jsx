import React, {useLayoutEffect, useRef, useEffect} from 'react';
import {IconChat, IconCopy, IconTag} from '../icons.jsx';
import {lz} from '../i18n.js';

export function FileButton({label, icon: Icon, iconSize = 14, children, ...props}) {
  return (
    <button type="button" className="eda-reader-icon" title={label} aria-label={label} {...props}>
      {Icon ? <Icon size={iconSize} /> : children}
    </button>
  );
}

export function FileMenu({children, onDismiss, point, className = ''}) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (!point) return;
    const node = ref.current,
      bounds = node.offsetParent.getBoundingClientRect();
    const width = node.offsetWidth,
      height = node.offsetHeight;
    node.style.left = Math.max(4, Math.min(point.x - bounds.left, bounds.width - width - 4)) + 'px';
    node.style.top = Math.max(4, Math.min(point.y - bounds.top, bounds.height - height - 4)) + 'px';
  }, [point, children]);
  useEffect(() => {
    ref.current?.querySelector('button')?.focus({preventScroll: true});
    const close = (e) => {
      if (!ref.current?.contains(e.target)) onDismiss();
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, []);
  return (
    <div
      ref={ref}
      className={`eda-reader-menu ${className}`}
      data-positioned={!!point || undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onDismiss();
          return;
        }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const list = [...e.currentTarget.querySelectorAll('button:not(:disabled)')];
        const index = list.indexOf(document.activeElement);
        list[
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? list.length - 1
              : (index + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
        ]?.focus();
      }}
    >
      {children}
    </div>
  );
}

export function SelectionActions({
  menu = false,
  onCite,
  act,
  cite,
  copy,
  meta,
  current,
  range,
  closeMenu,
}) {
  const pathAction = meta?.paths?.some((path) => current >= path.line && current <= path.end);
  const errorAction = meta?.diagnostics?.some(
    (row) =>
      row.severity === 'error' &&
      row.line >= (range?.[0] ?? current) &&
      row.line <= (range?.[1] ?? current),
  );
  if (menu)
    return (
      <>
        {onCite && (
          <button
            type="button"
            onClick={() => {
              closeMenu();
              act(cite);
            }}
          >
            {lz('加入对话', 'Add to chat')}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            closeMenu();
            act(() => copy('lines'));
          }}
        >
          {lz('复制', 'Copy')}
        </button>
        <button
          type="button"
          onClick={() => {
            closeMenu();
            act(() => copy('reference'));
          }}
        >
          {lz('复制为引用', 'Copy as reference')}
        </button>
        {onCite && (pathAction || errorAction) && <hr />}
        {onCite && pathAction && (
          <button
            type="button"
            onClick={() => {
              closeMenu();
              act(() => cite(lz('解释这条时序路径。', 'Explain this timing path.')));
            }}
          >
            {lz('解释路径', 'Explain path')}
          </button>
        )}
        {onCite && errorAction && (
          <button
            type="button"
            onClick={() => {
              closeMenu();
              act(() =>
                cite(
                  lz('定位并修复所引用的违例。', 'Investigate and fix the referenced violation.'),
                ),
              );
            }}
          >
            {lz('修复违例', 'Fix violation')}
          </button>
        )}
      </>
    );
  return (
    <>
      {onCite && (
        <button
          type="button"
          title={lz('加入对话 (Ctrl+L)', 'Add to chat (Ctrl+L)')}
          onClick={() => act(() => cite())}
        >
          <IconChat size={14} />
          {lz('加入对话', 'Add to chat')}
        </button>
      )}
      <FileButton
        label={lz('复制选中行', 'Copy selected lines')}
        icon={IconCopy}
        onClick={() => act(() => copy('lines'))}
      />
      <FileButton
        label={lz('复制为引用', 'Copy as reference')}
        icon={IconTag}
        onClick={() => act(() => copy('reference'))}
      />
      {onCite && pathAction && (
        <button
          type="button"
          onClick={() => act(() => cite(lz('解释这条时序路径。', 'Explain this timing path.')))}
        >
          {lz('解释路径', 'Explain path')}
        </button>
      )}
      {onCite && errorAction && (
        <button
          type="button"
          onClick={() =>
            act(() =>
              cite(lz('定位并修复所引用的违例。', 'Investigate and fix the referenced violation.')),
            )
          }
        >
          {lz('修复违例', 'Fix violation')}
        </button>
      )}
    </>
  );
}
