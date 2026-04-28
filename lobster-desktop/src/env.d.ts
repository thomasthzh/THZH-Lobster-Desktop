declare global {
  interface Window {
    lobsterAPI: {
      gatewayStatus: () => Promise<any>;
      gatewayStart: () => Promise<any>;
      gatewayStop: () => Promise<any>;
      gatewayRestart: () => Promise<any>;
      gatewayInfo: () => Promise<any>;
      registerUser: () => Promise<any>;
      systemStatus: () => Promise<any>;
      pluginsList: () => Promise<any>;
      sessionsList: () => Promise<any>;
      mailAddAccount: (profile: any) => Promise<any>;
      mailWebLogin: (accountKey: string, force?: boolean) => Promise<any>;
      mailListAccounts: () => Promise<any>;
      mailListFolders: (accountKey: string) => Promise<any>;
      mailListMessages: (accountKey: string, folder: string) => Promise<any>;
      mailGetMessage: (accountKey: string, folder: string, rowIndex: number) => Promise<any>;
      mailDeleteMessage: (accountKey: string, folder: string, rowIndex: number) => Promise<any>;
      mailMoveMessage: (accountKey: string, fromFolder: string, rowIndex: number, toFolder: string) => Promise<any>;
      mailSetFlag: (accountKey: string, folder: string, rowIndex: number, important: boolean) => Promise<any>;
      mailSyncAccount: (accountKey: string) => Promise<any>;
      mailSyncAll: () => Promise<any>;
      mailMirrorRoot: () => Promise<any>;
      sendChat: (text: string) => Promise<any>;
    };
  }
}

export {};
