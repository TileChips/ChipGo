import {dshDom} from './dsh-dom.mjs';
const frameSelector = dshDom.frame;
const panelRoot = '[data-sidebar-right-panel]';
const panelSelector = `${panelRoot}[data-sidebar-right-open]:not([hidden] *)`;

export function rightbarMode() {
  return document.querySelector(frameSelector)?.dataset.edaRightbarMode || 'closed';
}

// Harness owns the session, the dock state and width preferences. Read the
// committed presentation and put both views on the same animated grid track.
export function installRightbarLayout() {
  let frame, column, center, previousInert, frameWidth, motionFrame;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const trackSize = property => frame.style.getPropertyValue(property);
  const clearMotion = () => {
    frame.removeAttribute('data-eda-frame-resizing');
    frame.removeAttribute('data-eda-sidebar-motion');
    frame.style.removeProperty('--cm-motion-center-width');
    frame.style.removeProperty('--cm-motion-right-width');
  };
  const checkMotion = () => {
    cancelAnimationFrame(motionFrame);
    motionFrame = requestAnimationFrame(() => {
      const resizing = frame.getAnimations().some(animation =>
        animation.transitionProperty === 'grid-template-columns' && (animation.pending || animation.playState === 'running'));
      if (!resizing) clearMotion();
    });
  };
  const synchronize = () => {
    const left = frame.style.gridTemplateColumns.match(/^([\d.]+px)\s/)?.[1];
    if (!left) return;
    const panel = column.querySelector(`${panelSelector}:not([data-eda-file-sidebar])`) || column.querySelector(panelSelector);
    const filePreview = panel?.hasAttribute('data-eda-file-sidebar');
    const leftWidth = parseFloat(left);
    const available = frameWidth - leftWidth;
    const narrowPreview = !!filePreview && available < 720;
    const mode = narrowPreview ? 'fullscreen' : panel?.dataset.sidebarRightPanel || 'closed';
    const width = mode === 'fullscreen' ? `${available}px`
      : filePreview ? `${Math.min(Math.max(320, available * .42), 680, available - 400)}px`
        : panel?.style.width || '0px';
    const oldLeft = trackSize('--cm-left-track');
    const oldRight = trackSize('--cm-right-track');
    if (oldLeft !== left || oldRight !== width) {
      const oldRightWidth = parseFloat(oldRight);
      const rightWidth = parseFloat(width);
      if (oldLeft && !reduceMotion.matches && !frame.hasAttribute('data-dragging')) {
        const before = parseFloat(oldLeft) + oldRightWidth;
        const after = leftWidth + rightWidth;
        frame.dataset.edaSidebarMotion = after >= before ? 'opening' : 'closing';
        // Keep the heavy inner viewports at one width while the Island edges
        // follow the grid. Use the larger endpoint so both sides stay filled.
        frame.style.setProperty('--cm-motion-center-width', `${Math.max(0, frameWidth - Math.min(before, after))}px`);
        frame.style.setProperty('--cm-motion-right-width', `${Math.max(oldRightWidth, rightWidth)}px`);
        frame.setAttribute('data-eda-frame-resizing', '');
        checkMotion();
      } else {
        clearMotion();
      }
      if (oldLeft !== left) frame.style.setProperty('--cm-left-track', left);
      if (oldRight !== width) frame.style.setProperty('--cm-right-track', width);
    }
    if (frame.dataset.edaRightbarMode !== mode) frame.dataset.edaRightbarMode = mode;
    frame.toggleAttribute('data-eda-file-sidebar-narrow', narrowPreview);
    const inert = previousInert || mode === 'fullscreen';
    if (center.inert !== inert) center.inert = inert;
  };
  const containsPanel = node => node instanceof Element && (node.matches(panelRoot) || node.querySelector(panelRoot));
  const layout = new MutationObserver(records => {
    if (records.some(({target, attributeName, addedNodes, removedNodes}) => {
      if (target === frame || target === column) return true;
      if (attributeName) return target.matches(panelRoot) || attributeName === 'hidden' && containsPanel(target);
      return [...addedNodes, ...removedNodes].some(containsPanel);
    })) synchronize();
  });
  const trackEvents = ['transitionrun', 'transitionend', 'transitioncancel'];
  const resize = new ResizeObserver(([entry]) => {
    if (entry?.target !== frame) return;
    frameWidth = entry.contentRect.width;
    synchronize();
  });
  const trackMotion = event => {
    if (event.target !== frame || event.propertyName !== 'grid-template-columns') return;
    if (event.type === 'transitionrun') {
      cancelAnimationFrame(motionFrame);
      frame.setAttribute('data-eda-frame-resizing', '');
      return;
    }
    // A reversal can cancel and start a transition in the same frame.
    checkMotion();
  };
  const detach = () => {
    layout.disconnect();
    resize.disconnect();
    cancelAnimationFrame(motionFrame);
    if (!frame) return;
    for (const event of trackEvents) frame.removeEventListener(event, trackMotion);
    clearMotion();
    frame.removeAttribute('data-eda-file-sidebar-narrow');
    delete frame.dataset.edaRightbarMode;
    frame.style.removeProperty('--cm-left-track');
    frame.style.removeProperty('--cm-right-track');
    center.inert = previousInert;
    frame = null;
  };
  const attach = () => {
    if (frame?.isConnected) return;
    detach();
    const candidate = document.querySelector(frameSelector);
    column = candidate?.querySelector(':scope > [data-rightbar-col]');
    center = candidate?.querySelector(`:scope > ${dshDom.centerCol}`);
    if (!column || !center) return;
    frame = candidate;
    frameWidth = frame.clientWidth;
    previousInert = center.inert;
    synchronize();
    resize.observe(frame);
    for (const event of trackEvents) frame.addEventListener(event, trackMotion);
    layout.observe(frame, {attributeFilter: ['style']});
    layout.observe(column, {subtree: true, childList: true, attributeFilter: ['style', 'hidden', 'data-sidebar-right-open', 'data-sidebar-right-panel']});
  };
  const lifecycle = new MutationObserver(attach);
  lifecycle.observe(document.body, {subtree: true, childList: true});
  attach();
  return () => { lifecycle.disconnect(); detach(); };
}
