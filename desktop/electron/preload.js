const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  logout: () => ipcRenderer.invoke('crm-logout'),
  quitApp: () => ipcRenderer.invoke('crm:quit-app'),
  notifyIncomingMessage: (payload) => ipcRenderer.send('crm:notify-message', payload),
  setUnreadCount: (count) => ipcRenderer.send('crm:set-unread-count', count),
  onOpenThread: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, threadId) => callback(threadId);
    ipcRenderer.on('crm:open-thread', handler);
    return () => ipcRenderer.removeListener('crm:open-thread', handler);
  },
});
