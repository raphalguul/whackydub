const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  appVersion: ipcRenderer.invoke('get-app-version'),

  // LAN IPs for the host to share with players
  getLanIPs: () => ipcRenderer.invoke('get-lan-ips'),

  // File/folder picker dialogs
  showOpenDialog: (options) => ipcRenderer.invoke('show-open-dialog', options),
  showSaveDialog: (options) => ipcRenderer.invoke('show-save-dialog', options),

  // Settings persistence
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (data) => ipcRenderer.invoke('save-settings', data),

  // User data path
  getUserDataPath: () => ipcRenderer.invoke('get-user-data-path'),

  // Open external URL or file
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openServerSetupGuide: () => ipcRenderer.invoke('open-server-setup-guide'),

  // Auto-update (installed app only)
  getUpdateState: () => ipcRenderer.invoke('get-update-state'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  setGameActive: (active) => ipcRenderer.send('set-game-active', !!active),
  onUpdateState: (callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('update-state', listener);
    return () => ipcRenderer.removeListener('update-state', listener);
  },

  // Binary management
  getBinaryStatus: () => ipcRenderer.invoke('get-binary-status'),
  downloadFfmpeg: (callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('ffmpeg-download-progress', listener);
    return ipcRenderer.invoke('download-ffmpeg').finally(() => {
      ipcRenderer.removeListener('ffmpeg-download-progress', listener);
    });
  },
  downloadWhisperCpu: (callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('whisper-cpu-download-progress', listener);
    return ipcRenderer.invoke('download-whisper-cpu').finally(() => {
      ipcRenderer.removeListener('whisper-cpu-download-progress', listener);
    });
  },
  downloadWhisperCuda: (callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('whisper-cuda-download-progress', listener);
    return ipcRenderer.invoke('download-whisper-cuda').finally(() => {
      ipcRenderer.removeListener('whisper-cuda-download-progress', listener);
    });
  },
  downloadModel: (modelName, callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('model-download-progress', listener);
    return ipcRenderer.invoke('download-model', modelName).finally(() => {
      ipcRenderer.removeListener('model-download-progress', listener);
    });
  },
  validateBinary: (type, filePath) => ipcRenderer.invoke('validate-binary', type, filePath),
  validateWhisperCpuFolder: (folderPath) => ipcRenderer.invoke('validate-whisper-cpu-folder', folderPath),
  validateWhisperCudaFolder: (folderPath) => ipcRenderer.invoke('validate-whisper-cuda-folder', folderPath),
  validateModelFolder: (folderPath) => ipcRenderer.invoke('validate-model-folder', folderPath),
  probeGpuSupport: () => ipcRenderer.invoke('probe-gpu-support'),
  scanFolderForBinary: (rootFolder, expectedNames, maxDepth) =>
    ipcRenderer.invoke('scan-folder-for-binary', rootFolder, expectedNames, maxDepth),
  checkCudaAvailable: () => ipcRenderer.invoke('check-cuda-available'),
  getTranscribeCapability: () => ipcRenderer.invoke('get-transcribe-capability'),

  // Steam path detection
  detectSteamWorkshopPath: () => ipcRenderer.invoke('detect-steam-workshop-path'),
  detectWTDInstallPath: () => ipcRenderer.invoke('detect-wtd-install-path'),

  // Server info
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  getLoadingProgress: () => ipcRenderer.invoke('get-loading-progress'),

  // Startup progress (main → renderer, splash screen)
  onLoadingProgress: (callback) => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on('loading-progress', listener);
    return () => ipcRenderer.removeListener('loading-progress', listener);
  },

  // Setup wizard IPC
  notifySetupComplete: (settings) => ipcRenderer.send('setup-complete', settings),
  notifySetupSkip: () => ipcRenderer.send('setup-skip'),
  rerunSetupWizard: () => ipcRenderer.invoke('rerun-setup-wizard'),
});
