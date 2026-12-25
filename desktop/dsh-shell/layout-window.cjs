const path = require('node:path');
const {BrowserWindow,ipcMain} = require('electron');

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const COMMANDS = new Set(['zoom-in', 'zoom-out', 'zoom-max', 'fit']);

function createLayoutWindow({getParent, appearance, icon, text, resolveEvidence}) {
  let viewer, loaded, chunkSource, revision=0;
  ipcMain.handle('layout-viewer:read-chunk',async(event,sourceRevision,index,offset)=>{
    if (!chunkSource || sourceRevision!==revision || event.sender!==viewer?.webContents || event.senderFrame!==event.sender.mainFrame ||
        !Number.isSafeInteger(index) || index < -1-chunkSource.instancePages || index>=chunkSource.count)
      throw Error('Layout chunk unavailable');
    const base=index===-1 ? 'summary' : index< -1 ? 'instances-'+(-2-index) : 'nets-'+index;
    const target=resolveEvidence(path.join(chunkSource.directory,base+chunkSource.extension));
    if (path.dirname(target)!==chunkSource.directory) throw Error('Invalid layout chunk path');
    return require('./layout-bytes.cjs').readLayoutSlice(target,offset);
  });
  return async (command, preview) => {
    if (command === 'state') return {open: !!viewer};
    if (command === 'capture') {
      const window = viewer;
      if (!window) throw Error(text('版图窗口尚未打开', 'The layout window is closed'));
      await loaded;
      const image = await window.webContents.capturePage();
      return {ok:true, mediaType:'image/png', ...image.getSize(), data:image.toPNG().toString('base64')};
    }
    if (command === 'close') {
      viewer?.close();
      return {open: false};
    }
    if (COMMANDS.has(command)) {
      const window = viewer;
      if (!window) throw Error(text('版图窗口尚未打开', 'The layout window is closed'));
      await loaded;
      if (window.isDestroyed()) return {open: false};
      window.webContents.send('layout-viewer:command', command);
      return {open: true};
    }
    if (command !== 'open') throw Error('Unknown layout window command');

    const {inspection, bytes} = preview || {};
    const die = inspection?.model?.die;
    const validModel = Array.isArray(die) && die.length === 4 && die.every(Number.isFinite) &&
      die[0] < die[2] && die[1] < die[3] && Array.isArray(inspection.model.layers) &&
      Number.isFinite(inspection.model.units) && inspection.model.units>0 &&
      Array.isArray(inspection.model.instances) && Array.isArray(inspection.model.nets);
    const validPng = bytes instanceof Uint8Array && bytes.byteLength <= 16 * 1024 * 1024 &&
      PNG_HEADER.every((byte, index) => bytes[index] === byte);
    if (!validModel && !validPng) throw Error(text('无法打开此版图预览', 'This layout preview cannot be opened'));
    const directory=preview.chunkDirectory;
    const chunks=validModel && inspection.model.chunks;
    const source=Array.isArray(chunks) && typeof directory==='string' &&
      /^layout-data-[a-f0-9]{24}$/.test(path.basename(directory)) ?
      {directory:resolveEvidence(directory,true),count:chunks.length,instancePages:inspection.model.instancePages || 0,
       extension:Number.isSafeInteger(inspection.model.instancePages) ? '.json' : '.json.gz'} : null;

    const locale = preview.locale === 'zh' ? 'zh' : 'en';
    const title = locale === 'zh' ? '版图查看器 — ChipGO' : 'Layout viewer — ChipGO';
    if (!viewer) {
      const parent = getParent();
      const window = new BrowserWindow({
        parent, width: 1160, height: 840, minWidth: 540, minHeight: 360,
        show: false, title, icon, backgroundColor: '#101820',
        webPreferences: {
          preload: path.join(__dirname, 'layout-window-preload.cjs'),
          sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
        },
      });
      viewer = window;
      window.removeMenu();
      window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.once('closed', () => {
        viewer = null;
        loaded = null;
        chunkSource = null;
      });
      loaded = window.loadFile(path.join(__dirname, 'layout-window.html')).catch(error => {
        if (!window.isDestroyed()) window.destroy();
        throw error;
      });
    }
    const window = viewer;
    await loaded;
    if (window.isDestroyed()) return {open: false};
    window.setTitle(title);
    chunkSource=source;
    window.webContents.send('layout-viewer:preview', {
      locale, context: typeof preview.context==='string' ? preview.context.slice(0,512) : '', dark: appearance().dark, ...(validModel ? {inspection,sourceRevision:++revision,hasGeometryFile:!!source} : {bytes}),
    });
    window.show();
    window.focus();
    return {open: true};
  };
}

module.exports = {createLayoutWindow};
