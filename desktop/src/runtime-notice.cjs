'use strict';

const {stages} = require('../../plugins/dsh/shared/startup-stages.cjs');

// Owned by the isolated preload. Docker's progress survives the handoff from
// the startup document, but never overlays the composer or captures focus.
function runtimeNotice(ipc) {
  let panel;
  let timer;
  let dismissed = false;
  const remove = () => {
    clearTimeout(timer);
    panel?.remove();
    panel = undefined;
  };
  ipc.on('chipgo:runtime-state', (_event, state) => {
    if (state.status === 'ready') return remove();
    const failed = state.status === 'failed';
    if (!failed && (dismissed || !stages[state.stage])) return;
    const en = document.documentElement.lang.startsWith('en');
    const text = en ? 'text' : 'zh';
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'chipgo-runtime-notice';
      panel.style.cssText = 'position:fixed;top:52px;right:16px;max-width:min(400px,55vw);z-index:1000;padding:10px 14px;border-radius:16px;background:Canvas;color:CanvasText;font:13px/1.5 system-ui;box-shadow:0 3px 18px #20375624;display:flex;align-items:center;gap:8px;-webkit-app-region:no-drag';
      const show = () => { if (panel && document.body) document.body.appendChild(panel); };
      if (failed || state.stage === 'image-pull') show();
      else timer = setTimeout(show,1800);
    }
    if (failed && !panel.isConnected) document.body?.appendChild(panel);
    const label = document.createElement('span');
    label.setAttribute('role','status');
    label.textContent = failed ? (en ? 'EDA tools unavailable. Chat is ready.' : 'EDA 工具暂不可用，对话不受影响。')
      : stages[state.stage][text];
    const detail = state.detail;
    if (detail) {
      if (Number.isFinite(detail.percent)) label.textContent += ' · ' + detail.percent + '%';
      if (detail[en ? 'en' : 'zh']) label.textContent += ' · ' + detail[en ? 'en' : 'zh'];
    }
    panel.replaceChildren(label);
    function button(name, action) {
      const el = document.createElement('button');
      el.type = 'button';
      el.style.cssText = 'font:inherit;white-space:nowrap;color:inherit;background:transparent;border:0;cursor:pointer;padding:4px';
      el.textContent = name;
      el.onclick = action;
      panel.appendChild(el);
      return el;
    }
    if (failed) button(en ? 'Retry' : '重试', () => {
      dismissed = false;
      remove();
      ipc.send('chipgo:retry-runtime');
    });
    button('×', () => {dismissed = true;remove();}).setAttribute('aria-label',en ? 'Dismiss' : '关闭');
  });
}

module.exports = {runtimeNotice};
