const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kaoBridge', {
  platform: process.platform,
  search: (query) => ipcRenderer.invoke('yt:search', query),
  getStreamUrl: (videoId, options) => ipcRenderer.invoke('yt:stream', videoId, options),
  getRelated: (videoId) => ipcRenderer.invoke('yt:related', videoId),
});
