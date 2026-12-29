'use strict';

const {WebContentsView,ipcMain} = require('electron');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

// The small view remains mounted across both documents, including a trial
// reload. In particular neither navigation nor IME composition loses a draft.
function launchView(window, appearance, deliver) {
  const file = path.join(__dirname,'launch-composer.html');
  const view = new WebContentsView({webPreferences:{
    preload:path.join(__dirname,'launch-composer.cjs'),sandbox:true,
    contextIsolation:true,nodeIntegration:false,spellcheck:false,backgroundThrottling:false,
  }});
  const wc = view.webContents;
  const size = () => {
    const [width,height] = window.getContentSize();
    const w = Math.min(768,width - 48);
    view.setBounds({x:Math.round((width-w)/2),y:Math.round(height/2)+20,width:w,height:186});
  };
  const local = e => !wc.isDestroyed() && e.sender === wc && e.senderFrame === wc.mainFrame &&
    e.senderFrame?.url === pathToFileURL(file).href;
  const theme = event => {event.returnValue = local(event) ? appearance() : {};};
  let connected = false, busy = false, closed = false;
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  function close() {
    if (closed) return;
    closed = true;
    done();
    window.off('resize',size);
    window.off('closed',close);
    ipcMain.off('chipgo:launch-appearance',theme);
    ipcMain.removeHandler('chipgo:launch-transfer');
    if (!window.isDestroyed()) {
      window.contentView.removeChildView(view);
      window.webContents.focus();
    }
    if (!wc.isDestroyed()) wc.close();
  }
  ipcMain.on('chipgo:launch-appearance',theme);
  ipcMain.handle('chipgo:launch-transfer', async (event,data) => {
    if (!local(event) || !connected || busy || typeof data?.text !== 'string' ||
      data.text.length > 100000 || typeof data.submit !== 'boolean') throw Error('Invalid launch request');
    busy = true;
    try {
      if (data.text) await deliver(data);
      close();
    } finally { busy = false; }
  });
  wc.setWindowOpenHandler(() => ({action:'deny'}));
  wc.on('will-navigate',event => event.preventDefault());
  wc.on('render-process-gone',close);
  wc.on('preload-error',close);
  view.setBackgroundColor('#00000000');
  window.contentView.addChildView(view);
  window.on('resize',size);
  window.once('closed',close);
  size();
  const loaded = wc.loadFile(file).then(() => {if (!closed) wc.focus();});
  return {close,loaded,connect() {
    if (connected || closed) return finished;
    connected = true;
    wc.send('chipgo:launch-connected');
    return finished;
  }};
}

module.exports = {launchView};
