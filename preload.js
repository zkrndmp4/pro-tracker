const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('riotTracker', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  getPlatforms: () => ipcRenderer.invoke('get-platforms'),
  getThemeOptions: () => ipcRenderer.invoke('get-theme-options'),
  setRiotApiKey: (key) => ipcRenderer.invoke('set-riot-api-key', key),
  setRefreshRate: (seconds) => ipcRenderer.invoke('set-refresh-rate', seconds),
  setTheme: (themeId) => ipcRenderer.invoke('set-theme', themeId),
  setMenuBarMode: (mode) => ipcRenderer.invoke('set-menu-bar-mode', mode),
  getPlayers: () => ipcRenderer.invoke('get-players'),
  addPlayer: (payload) => ipcRenderer.invoke('add-player', payload),
  removePlayer: (playerId) => ipcRenderer.invoke('remove-player', playerId),
  setPlayerAlias: (playerId, alias) => ipcRenderer.invoke('set-player-alias', playerId, alias),
  setPlayerOrder: (orderedIds) => ipcRenderer.invoke('set-player-order', orderedIds),
  manualRefresh: (playerId) => ipcRenderer.invoke('manual-refresh', playerId),
  refreshAll: () => ipcRenderer.invoke('refresh-all'),
  openOpgg: (url) => ipcRenderer.invoke('open-opgg', url),
  openRiotDevPortal: () => ipcRenderer.invoke('open-riot-dev-portal'),
  setNtfyConfig: (config) => ipcRenderer.invoke('set-ntfy-config', config),
  sendTestNtfy: (topic) => ipcRenderer.invoke('send-test-ntfy', topic),

  onStatusUpdate: (callback) => ipcRenderer.on('status-update', (_, data) => callback(data)),
  onNotification: (callback) => ipcRenderer.on('notification', (_, data) => callback(data)),
  removeAllListeners: (channel) => ipcRenderer.removeAllListeners(channel),
});
