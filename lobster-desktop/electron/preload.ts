import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('lobsterAPI', {
  gatewayStatus: () => ipcRenderer.invoke('gateway:status'),
  gatewayStart: () => ipcRenderer.invoke('gateway:start'),
  gatewayStop: () => ipcRenderer.invoke('gateway:stop'),
  gatewayRestart: () => ipcRenderer.invoke('gateway:restart'),
  gatewayInfo: () => ipcRenderer.invoke('gateway:info'),
  registerUser: () => ipcRenderer.invoke('user:register'),
  systemStatus: () => ipcRenderer.invoke('system:status'),
  pluginsList: () => ipcRenderer.invoke('plugins:list'),
  sessionsList: () => ipcRenderer.invoke('sessions:list'),

  mailAddAccount: (profile: any) => ipcRenderer.invoke('mail:addAccount', profile),
  mailWebLogin: (accountKey: string, force?: boolean) => ipcRenderer.invoke('mail:webLogin', accountKey, !!force),
  mailListAccounts: () => ipcRenderer.invoke('mail:listAccounts'),
  mailListFolders: (accountKey: string) => ipcRenderer.invoke('mail:listFolders', accountKey),
  mailListMessages: (accountKey: string, folder: string) => ipcRenderer.invoke('mail:listMessages', accountKey, folder),
  mailGetMessage: (accountKey: string, folder: string, rowIndex: number) =>
    ipcRenderer.invoke('mail:getMessage', accountKey, folder, rowIndex),
  mailDeleteMessage: (accountKey: string, folder: string, rowIndex: number) =>
    ipcRenderer.invoke('mail:deleteMessage', accountKey, folder, rowIndex),
  mailMoveMessage: (accountKey: string, fromFolder: string, rowIndex: number, toFolder: string) =>
    ipcRenderer.invoke('mail:moveMessage', accountKey, fromFolder, rowIndex, toFolder),
  mailSetFlag: (accountKey: string, folder: string, rowIndex: number, important: boolean) =>
    ipcRenderer.invoke('mail:setFlag', accountKey, folder, rowIndex, important),
  mailSyncAccount: (accountKey: string) => ipcRenderer.invoke('mail:syncAccount', accountKey),
  mailSyncAll: () => ipcRenderer.invoke('mail:syncAll'),
  mailMirrorRoot: () => ipcRenderer.invoke('mail:mirrorRoot'),

  sendChat: (text: string) => ipcRenderer.invoke('chat:send', text),
});
