const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('blackhole:api-trace', (_event, summary) => console.info(summary));

const coldStart = process.argv.includes('--blackhole-cold-start');
const launchVisible = coldStart && location.href === 'blackhole://desktop/index.html'
  ? ipcRenderer.invoke('blackhole:launch-visible').catch(() => false) : Promise.resolve(false);

const methods = [
  'servers', 'defaultServer', 'discoverServer', 'openServer', 'replenishKeys', 'unverifiedDevices', 'trustDevices', 'deviceFingerprint',
  'mode', 'instance', 'requestSms', 'register', 'login', 'activate', 'verification', 'approve', 'logout',
  'list', 'search', 'requestFriend', 'decide', 'open', 'revoke', 'history', 'markRead', 'pending', 'send',
  'pickAttachment', 'discardPickedAttachment', 'sendAttachment', 'forwardMedia', 'previewAttachment', 'thumbnailAttachment',
  'profile', 'updateProfile', 'copyUsername', 'sendVoice',
  'restoreSession', 'cachedConversations', 'cachedHistory', 'clearMediaCache',
  'loadInlineVideo', 'cancelInlineVideo', 'cancelMediaLoad', 'openVideo', 'closeVideo', 'saveAttachment',
  'removeContact', 'blockContact', 'unblockContact', 'conversationSettings', 'recallMessage', 'deleteMessageView',
  'startRealtime', 'calls', 'callPreview', 'callSurface',
  'createGroup', 'groupDetails', 'listGroups', 'groupMembers', 'groupInvites', 'inviteGroupMember', 'room',
  'decideGroupInvite', 'removeGroupMember', 'setGroupRole', 'transferGroup',
  'report', 'reportStatus',
  'requestRecoveryEmail', 'bindRecoveryEmail', 'issueRecoveryCode', 'requestPasswordReset', 'confirmPasswordReset',
];

contextBridge.exposeInMainWorld('blackhole', {
  coldStart,
  whenLaunchVisible: () => launchVisible,
  ...Object.fromEntries(methods.map(method => [method, args => ipcRenderer.invoke('blackhole:command', method, args)])),
  onAttachmentProgress: callback => {
    ipcRenderer.on('blackhole:attachment-progress', (_event, detail) => callback(detail));
  },
  onRealtime: callback => {
    ipcRenderer.on('blackhole:realtime', (_event, update) => callback(update));
  },
  onCallRefresh: callback => {
    ipcRenderer.on('blackhole:call-refresh', () => callback());
  },
  onForeground: callback => {
    let received = false;
    ipcRenderer.on('blackhole:foreground', (_event, focused) => {
      received = true;
      callback(focused);
    });
    void ipcRenderer.invoke('blackhole:foreground').then(focused => {
      if (!received) callback(focused);
    }).catch(() => {});
  },
});
