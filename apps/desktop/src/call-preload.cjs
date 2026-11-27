const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('callWindow', {
  state: () => ipcRenderer.invoke('blackhole:call-window', 'state'),
  token: () => ipcRenderer.invoke('blackhole:call-window', 'token'),
  action: (action, user) => ipcRenderer.invoke('blackhole:call-window', 'action', { action, user }),
  minimize: () => ipcRenderer.invoke('blackhole:call-window', 'minimize'),
  onState: callback => ipcRenderer.on('blackhole:call-state', (_event, update) => callback(update)),
});
