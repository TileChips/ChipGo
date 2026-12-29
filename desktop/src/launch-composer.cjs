'use strict';
// Sandboxed local view. Text lives here through Host navigation and component
// trials. No account, network, filesystem or Host bridge in this renderer.
const {ipcRenderer} = require('electron');
window.addEventListener('DOMContentLoaded', () => {
  const appearance = ipcRenderer.sendSync('chipgo:launch-appearance');
  const root = document.documentElement;
  root.lang = appearance.locale;
  const en = root.lang === 'en';
  root.classList.toggle('dark', appearance.dark);
  root.style.setProperty('--accent',String(({jade:165,amber:36,iris:265})[appearance.appearanceTheme] || 209));
  if (appearance.reduceTransparency) root.style.setProperty('--opacity','1');
  const input = document.querySelector('textarea');
  const button = document.querySelector('#send');
  const status = document.querySelector('span');
  const dismiss = document.querySelector('#dismiss');
  const arrow = button.firstElementChild;
  const send = en ? 'Send when connected' : '连接后发送';
  input.placeholder = en ? 'Message ChipGO' : '给 ChipGO 发送消息';
  input.setAttribute('aria-label',input.placeholder);
  let queued = false, ready = false, composing = false, transferring = false, timer;
  function render() {
    status.textContent = queued ? (en ? 'Queued for a new chat' : '已排队，连接后发送到新对话') :
      (en ? 'New chat · Default workspace' : '新对话 · 默认工作区');
    if (transferring) status.textContent = en ? 'Opening chat…' : '正在打开对话…';
    input.readOnly = queued || transferring;
    button.disabled = transferring || !input.value.trim();
    button.title = queued ? (en ? 'Cancel' : '取消发送') : send;
    button.setAttribute('aria-label',button.title);
    button.replaceChildren(queued ? button.title : arrow);
  }
  async function transfer() {
    if (transferring || !ready || composing) return;
    transferring = true;
    render();
    try {
      await ipcRenderer.invoke('chipgo:launch-transfer',{text:input.value,submit:queued});
    } catch {
      transferring = queued = ready = false;
      render();
      status.textContent = en ? 'Check the chat before resending. Copy your draft first.' : '请先复制草稿，进入对话核对发送状态。';
      button.disabled = true;
      dismiss.hidden = false;
      dismiss.textContent = en ? 'Open chat' : '进入对话';
      input.select();
    }
  }
  function settle() {
    clearTimeout(timer);
    if (ready && !composing) timer = setTimeout(transfer, queued || !input.value ? 0 : 450);
  }
  function toggle() {
    if (transferring || composing || !input.value.trim() || !dismiss.hidden) return;
    queued = !queued;
    render();
    input.focus();
    settle();
  }
  dismiss.onclick = () => ipcRenderer.invoke('chipgo:launch-transfer',{text:'',submit:false});
  button.onclick = toggle;
  input.oninput = () => {render();settle();};
  input.addEventListener('compositionstart', () => {composing = true;clearTimeout(timer);});
  input.addEventListener('compositionend', () => {composing = false;settle();});
  input.onkeydown = event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if ((event.key === 'Enter' && !event.shiftKey && !queued) || (event.key === 'Escape' && queued)) {
      event.preventDefault();
      if (!event.repeat) toggle();
    }
  };
  ipcRenderer.once('chipgo:launch-connected', () => {ready = true;settle();});
  render();
  input.focus();
});
