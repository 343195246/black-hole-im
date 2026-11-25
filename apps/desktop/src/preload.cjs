const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('blackhole:api-trace', (_event, summary) => console.info(summary));

const methods = [
  'mode', 'requestSms', 'register', 'login', 'activate', 'verification', 'approve', 'logout',
  'list', 'search', 'requestFriend', 'decide', 'open', 'revoke', 'history', 'markRead', 'pending', 'send',
  'pickAttachment', 'sendAttachment', 'previewAttachment', 'thumbnailAttachment',
  'loadInlineVideo', 'cancelInlineVideo', 'saveAttachment',
];

contextBridge.exposeInMainWorld('blackhole', {
  ...Object.fromEntries(methods.map(method => [method, args => ipcRenderer.invoke('blackhole:command', method, args)])),
  onAttachmentProgress: callback => {
    ipcRenderer.on('blackhole:attachment-progress', (_event, detail) => callback(detail));
  },
});
