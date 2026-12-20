const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('prive', {
  listSources: () => ipcRenderer.invoke('list-sources'),
  setSource: id => ipcRenderer.invoke('set-source', id),
  startAudio: pid => ipcRenderer.invoke('start-audio', pid),
  stopAudio: () => ipcRenderer.invoke('stop-audio'),
  setWindowLive: live => ipcRenderer.invoke('set-window-live', live === true),
  onPcm: cb => ipcRenderer.on('audio-pcm', (_e, buf) => cb(buf)),
  onLog: cb => ipcRenderer.on('helper-log', (_e, msg) => cb(msg))
});
