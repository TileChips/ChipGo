const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('layoutViewer', {
  onPreview: receive => ipcRenderer.on('layout-viewer:preview', (_event, preview) => receive(preview)),
  onCommand: receive => ipcRenderer.on('layout-viewer:command', (_event, command) => receive(command)),
  readChunk: (revision,index,offset) => ipcRenderer.invoke('layout-viewer:read-chunk',revision,index,offset),
});
