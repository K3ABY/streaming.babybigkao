const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kaoBridge', {
  platform: process.platform,
  search: (query) => ipcRenderer.invoke('yt:search', query),
  getStreamUrl: (videoId) => ipcRenderer.invoke('yt:stream', videoId),
});
