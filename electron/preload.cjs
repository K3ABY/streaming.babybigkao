const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kaoBridge', {
  platform: process.platform,
  search: (query) => ipcRenderer.invoke('yt:search', query),
  getStreamUrl: (videoId, options) => ipcRenderer.invoke('yt:stream', videoId, options),
  getRelated: (videoId) => ipcRenderer.invoke('yt:related', videoId),
  setPlaybackActive: (active) => ipcRenderer.invoke('app:setPlaybackActive', Boolean(active)),
  onTrayCommand: (callback) => {
    const handler = (_event, command) => callback(command);
    ipcRenderer.on('tray:command', handler);
    return () => ipcRenderer.removeListener('tray:command', handler);
  },
});
