const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

// ── Audio Session Isolation ─────────────────────────────────
// On Windows, all Chromium-based apps share the same Audio Service
// process (audioservice.exe), causing Discord screen-share to capture
// audio from every Chromium instance (Chrome, Edge, etc.) at once.
// These flags attempt to give the Electron app its own WASAPI session
// so Discord only captures audio from this app, not from Chrome/Edge.
app.commandLine.appendSwitch('enable-features', 'AudioServiceAudioContext');
app.commandLine.appendSwitch('app-user-model-id', 'com.whackydub.host');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
// `../server` pulls in express, socket.io, sharp (native) and other heavy
// modules — lazy-load it after the splash window is shown so startup isn't
// blocked by module parsing.
let _startServer = null;
function getStartServer() {
  if (!_startServer) _startServer = require('../server').startServer;
  return _startServer;
}
const config = require('../config');
const binaryManager = require('./binary-manager');

let mainWindow = null;
let mainWindowReady = false;
let serverStartPromise = null;
let serverStartProgress = null;

function sendLoadingProgress(progress) {
  serverStartProgress = progress;
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('loading-progress', progress);
  }
}

async function autoDetectPaths() {
  const result = {};
  try {
    const [ws, wtd] = await Promise.all([detectSteamWorkshopPath(), detectWTDInstallPath()]);
    if (ws?.found && ws.results[0]) result.workshopPath = ws.results[0].path;
    if (wtd?.found && wtd.results[0]) result.wtdInstallPath = wtd.results[0].path;
    if (result.workshopPath) console.log('[Detection] Workshop path:', result.workshopPath);
    if (result.wtdInstallPath) console.log('[Detection] WTD install path:', result.wtdInstallPath);
  } catch (e) {
    console.error('[Detection] Failed:', e.message);
  }
  return result;
}

// Fix COMSPEC for packaged apps on Windows (WOW64 file system redirection)
if (process.platform === 'win32' && process.env.ComSpec) {
  try {
    if (!fs.existsSync(process.env.ComSpec)) {
      const alt = (process.env.SystemRoot || 'C:\\Windows') + '\\Sysnative\\cmd.exe';
      if (fs.existsSync(alt)) process.env.ComSpec = alt;
    }
  } catch {}
}

// Single instance: launching the app again focuses the running window
// instead of starting a duplicate process that would also try to bind the ports.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

let serverHandles = null;
let serverUrl = null;

// ── Settings ────────────────────────────────────────────────

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    const data = fs.readFileSync(getSettingsPath(), 'utf8');
    return JSON.parse(data);
  } catch {
    return {};
  }
}

function saveSettings(settings) {
  const settingsPath = getSettingsPath();
  const dir = path.dirname(settingsPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}

function updateSettings(partial) {
  const settings = loadSettings();
  Object.assign(settings, partial);
  saveSettings(settings);
}

function isFirstRun() {
  return !fs.existsSync(getSettingsPath());
}

// ── Steam Workshop Detection ────────────────────────────────

async function detectSteamWorkshopPath() {
  const APP_ID = '1495860';
  const results = [];

  try {
    const regKeys = [
      'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam',
      'HKLM\\SOFTWARE\\Valve\\Steam',
      'HKCU\\Software\\Valve\\Steam',
    ];

    let steamPath = null;
    for (const key of regKeys) {
      try {
        const result = require('child_process').execSync(
          `reg query "${key}" /v InstallPath`,
          { encoding: 'utf8', windowsHide: true }
        );
        const match = result.match(/InstallPath\s+REG_SZ\s+(.+)/);
        if (match) {
          steamPath = match[1].trim();
          break;
        }
      } catch {}
    }

    if (!steamPath) {
      const defaultPath = 'C:\\Program Files (x86)\\Steam';
      if (fs.existsSync(defaultPath)) steamPath = defaultPath;
    }

    if (!steamPath) return { found: false, results: [] };

    const vdfPath = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
    const libraryPaths = [];

    if (fs.existsSync(vdfPath)) {
      const vdfContent = fs.readFileSync(vdfPath, 'utf8');
      const regex = /"path"\s+"(.+?)"/g;
      let m;
      while ((m = regex.exec(vdfContent)) !== null) {
        libraryPaths.push(m[1].replace(/\\\\/g, '\\'));
      }
    }

    if (!libraryPaths.includes(steamPath)) {
      libraryPaths.push(steamPath);
    }

    for (const libPath of libraryPaths) {
      const workshopDir = path.join(libPath, 'steamapps', 'workshop', 'content', APP_ID);
      if (fs.existsSync(workshopDir)) {
        const items = fs.readdirSync(workshopDir).filter(f => {
          try { return fs.statSync(path.join(workshopDir, f)).isDirectory(); } catch { return false; }
        });
        if (items.length > 0) {
          results.push({ path: workshopDir, item_count: items.length });
        }
      }
    }
  } catch (err) {
    console.error('[Steam] Detection error:', err.message);
  }

  return { found: results.length > 0, results };
}

// ── WTD Install Detection ──────────────────────────────────

async function detectWTDInstallPath() {
  const results = [];

  try {
    const regKeys = [
      'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam',
      'HKLM\\SOFTWARE\\Valve\\Steam',
      'HKCU\\Software\\Valve\\Steam',
    ];

    let steamPath = null;
    for (const key of regKeys) {
      try {
        const result = require('child_process').execSync(
          `reg query "${key}" /v InstallPath`,
          { encoding: 'utf8', windowsHide: true }
        );
        const match = result.match(/InstallPath\s+REG_SZ\s+(.+)/);
        if (match) {
          steamPath = match[1].trim();
          break;
        }
      } catch {}
    }

    if (!steamPath) {
      const defaultPath = 'C:\\Program Files (x86)\\Steam';
      if (fs.existsSync(defaultPath)) steamPath = defaultPath;
    }

    if (!steamPath) return { found: false, results: [] };

    const vdfPath = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
    const libraryPaths = [];

    if (fs.existsSync(vdfPath)) {
      const vdfContent = fs.readFileSync(vdfPath, 'utf8');
      const regex = /"path"\s+"(.+?)"/g;
      let m;
      while ((m = regex.exec(vdfContent)) !== null) {
        libraryPaths.push(m[1].replace(/\\\\/g, '\\'));
      }
    }

    if (!libraryPaths.includes(steamPath)) {
      libraryPaths.push(steamPath);
    }

    for (const libPath of libraryPaths) {
      const installDir = path.join(libPath, 'steamapps', 'common', 'WhatTheDub', 'WhatTheDub_Data', 'StreamingAssets');
      if (fs.existsSync(installDir)) {
        results.push({ path: installDir });
      }
    }
  } catch (err) {
    console.error('[WTD Install] Detection error:', err.message);
  }

  return { found: results.length > 0, results };
}

// ── Setup Wizard ────────────────────────────────────────────

function showSetupWizard() {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      ipcMain.removeListener('setup-complete', onComplete);
      ipcMain.removeListener('setup-skip', onSkip);
      resolve(val);
    };

    const onComplete = (_, settings) => {
      const current = loadSettings();
      saveSettings({ ...current, ...settings });
      wizard.close();
      finish(settings);
    };
    const onSkip = () => {
      wizard.close();
      finish({});
    };

    ipcMain.on('setup-complete', onComplete);
    ipcMain.on('setup-skip', onSkip);

    const wizard = new BrowserWindow({
      width: 750,
      height: 680,
      resizable: true,
      title: 'Whacky Dub — Setup',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    wizard.loadFile(path.join(__dirname, 'setup-wizard.html'));

    wizard.on('closed', () => {
      finish({});
    });
  });
}

// ── IPC Handlers ────────────────────────────────────────────

function registerIpcHandlers() {
  ipcMain.handle('get-app-version', () => app.getVersion());

  ipcMain.handle('get-lan-ips', () => {
    const interfaces = os.networkInterfaces();
    const ips = [];
    for (const [name, addrs] of Object.entries(interfaces)) {
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal) {
          ips.push({ name, address: addr.address });
        }
      }
    }
    return ips;
  });

  ipcMain.handle('show-open-dialog', async (_, options) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(win, options);
    return result;
  });

  ipcMain.handle('show-save-dialog', async (_, options) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showSaveDialog(win, options);
    return result;
  });

  ipcMain.handle('get-settings', () => loadSettings());

  ipcMain.handle('save-settings', (_, data) => {
    const current = loadSettings();
    const merged = { ...current, ...data };
    saveSettings(merged);
    return merged;
  });

  ipcMain.handle('get-user-data-path', () => app.getPath('userData'));

  ipcMain.handle('open-external', (_, url) => {
    // Only web URLs may be opened externally. Without this, a compromised
    // renderer could hand shell.openExternal a file:// path or a custom
    // protocol handler (e.g. smb://) and get it launched by the OS.
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return { ok: false, error: 'Invalid URL' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'Only http(s) URLs may be opened' };
    }
    shell.openExternal(parsed.toString());
    return { ok: true };
  });

  ipcMain.handle('open-server-setup-guide', () => {
    const guidePath = path.join(__dirname, '..', 'Server Setup.md');
    if (fs.existsSync(guidePath)) {
      shell.openPath(guidePath);
    } else {
      shell.openExternal('https://github.com/ggml-org/whisper.cpp');
    }
  });

  ipcMain.handle('check-for-updates', async () => {
    try {
      const currentVersion = app.getVersion();
      const res = await fetch('https://api.github.com/repos/raphalguul/whackydub/releases/latest');
      if (!res.ok) return { available: false, error: 'Could not check for updates' };
      const release = await res.json();
      const latestVersion = release.tag_name.replace(/^v/, '');
      if (latestVersion > currentVersion) {
        return {
          available: true,
          version: latestVersion,
          url: release.html_url,
          notes: release.body,
        };
      }
      return { available: false };
    } catch (err) {
      return { available: false, error: err.message };
    }
  });

  ipcMain.handle('get-binary-status', () => {
    const settings = loadSettings();
    return {
      ffmpegPath: settings.ffmpegPath || null,
      whisperCpuDir: settings.whisperCpuDir || null,
      whisperCudaDir: settings.whisperCudaDir || null,
      whisperModelsDir: settings.whisperModelsDir || null,
    };
  });

  ipcMain.handle('download-ffmpeg', async (event) => {
    const userDataPath = app.getPath('userData');
    const ffmpegPath = await binaryManager.downloadFfmpeg(userDataPath, (progress) => {
      event.sender.send('ffmpeg-download-progress', progress);
    });
    updateSettings({ ffmpegPath });
    return ffmpegPath;
  });

  ipcMain.handle('download-whisper-cpu', async (event) => {
    const userDataPath = app.getPath('userData');
    const whisperCpuDir = await binaryManager.downloadWhisperCpu(userDataPath, (progress) => {
      event.sender.send('whisper-cpu-download-progress', progress);
    });
    updateSettings({ whisperCpuDir });
    return whisperCpuDir;
  });

  ipcMain.handle('download-whisper-cuda', async (event) => {
    const userDataPath = app.getPath('userData');
    const whisperCudaDir = await binaryManager.downloadWhisperCuda(userDataPath, (progress) => {
      event.sender.send('whisper-cuda-download-progress', progress);
    });
    updateSettings({ whisperCudaDir, transcribeUseCuda: true });
    return whisperCudaDir;
  });

  ipcMain.handle('download-model', async (event, modelName) => {
    const userDataPath = app.getPath('userData');
    const modelsDir = await binaryManager.downloadModel(userDataPath, modelName, (progress) => {
      event.sender.send('model-download-progress', progress);
    });
    updateSettings({ whisperModelsDir: modelsDir });
    return modelsDir;
  });

  ipcMain.handle('validate-binary', async (_, type, filePath) => {
    if (type === 'ffmpeg') {
      return binaryManager.validateFfmpeg(filePath);
    } else if (type === 'whisper') {
      return binaryManager.validateWhisper(filePath);
    }
    return { valid: false };
  });

  ipcMain.handle('validate-whisper-cpu-folder', (_, folderPath) => {
    return binaryManager.validateWhisperCpuFolder(folderPath);
  });

  ipcMain.handle('validate-whisper-cuda-folder', (_, folderPath) => {
    return binaryManager.validateWhisperCudaFolder(folderPath);
  });

  ipcMain.handle('scan-folder-for-binary', (_, rootFolder, expectedNames, maxDepth) => {
    return binaryManager.scanFolderForBinary(rootFolder, expectedNames, maxDepth);
  });

  ipcMain.handle('validate-model-folder', (_, folderPath) => {
    return binaryManager.validateModelFolder(folderPath);
  });

  ipcMain.handle('probe-gpu-support', async () => {
    const settings = loadSettings();
    const binDir = settings.whisperCudaDir;
    const modelsDir = settings.whisperModelsDir;
    if (!binDir || !modelsDir) {
      return { gpuDetected: false, cudaInfo: [], probed: false, error: 'Whisper CUDA paths not configured' };
    }
    return binaryManager.probeGpuSupport(binDir, modelsDir);
  });

  ipcMain.handle('check-cuda-available', () => {
    const settings = loadSettings();
    const cudaDir = settings.whisperCudaDir;
    if (!cudaDir) return { available: false, reason: 'No CUDA directory configured' };
    const result = binaryManager.validateWhisperCudaFolder(cudaDir);
    if (!result) return { available: false, reason: 'CUDA directory not found or invalid' };
    if (!result.valid) return { available: false, reason: `Missing DLLs: ${result.cudaCheck.missing.join(', ')}` };
    return { available: true };
  });

  ipcMain.handle('detect-steam-workshop-path', () => detectSteamWorkshopPath());

  ipcMain.handle('detect-wtd-install-path', () => detectWTDInstallPath());

  ipcMain.handle('get-server-url', () => serverUrl);

  ipcMain.handle('get-loading-progress', () => serverStartProgress);

  ipcMain.handle('rerun-setup-wizard', async () => {
    const settings = await showSetupWizard();
    if (Object.keys(settings).length > 0) {
      // Settings changed — restart app so paths are re-resolved
      app.relaunch();
      app.exit(0);
      return { restarted: true };
    }
    return { cancelled: true };
  });
}

// ── Main ────────────────────────────────────────────────────

app.whenReady().then(async () => {
  if (!gotTheLock) return;

  // Create the main window and show the splash FIRST so the user sees
  // something immediately — before any of the synchronous IPC registration
  // or startup work below. The host dashboard is loaded once the server is
  // ready, at which point this window navigates away from the splash.
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    fullscreen: true,
    title: 'Whacky Dub — Host',
    show: true,
    backgroundColor: '#14161f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'loading.html'));
  mainWindow.on('ready-to-show', () => {
    mainWindowReady = true;
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    mainWindowReady = false;
  });

  registerIpcHandlers();

  const userData = app.getPath('userData');
  sendLoadingProgress({ phase: 'preparing', pct: 5, label: 'Preparing…', detail: null });

  // Run setup work in parallel: setup wizard (first run only), binary
  // detection/download, and Steam/WTD path auto-detection. Doing these
  // concurrently shaves a chunk off cold-start wall-clock time.
  let settings = loadSettings();
  const firstRun = isFirstRun();
  const needWorkshop = !settings.workshopPath;
  const needWtd = !settings.wtdInstallPath;

  const [wizardSettings, binaries, detection] = await Promise.all([
    firstRun ? showSetupWizard() : Promise.resolve({}),
    binaryManager.ensureBinaries(userData, settings),
    (needWorkshop || needWtd) ? autoDetectPaths() : Promise.resolve({}),
  ]);
  if (!mainWindow) { app.quit(); return; }

  // Merge auto-detected + wizard paths into settings
  if (detection.workshopPath && !settings.workshopPath) settings.workshopPath = detection.workshopPath;
  if (detection.wtdInstallPath && !settings.wtdInstallPath) settings.wtdInstallPath = detection.wtdInstallPath;
  if (wizardSettings && typeof wizardSettings === 'object') Object.assign(settings, wizardSettings);

  sendLoadingProgress({ phase: 'binaries', pct: 20, label: 'Checking binaries…', detail: null });

  // If ffmpeg is still missing, prompt user
  if (!binaries.ffmpegPath) {
    const result = await dialog.showMessageBox(mainWindow || null, {
      type: 'warning',
      title: 'ffmpeg Not Found',
      message: 'ffmpeg is required for video processing.',
      buttons: ['Download ffmpeg', 'Browse to existing file', 'Continue without ffmpeg'],
      defaultId: 0,
    });

    if (result.response === 0) {
      binaries.ffmpegPath = await binaryManager.downloadFfmpeg(userData);
    } else if (result.response === 1) {
      const browseResult = await dialog.showOpenDialog({
        title: 'Select ffmpeg.exe',
        filters: [{ name: 'Executables', extensions: ['exe'] }],
        properties: ['openFile'],
      });
      if (!browseResult.canceled && browseResult.filePaths[0]) {
        const validation = await binaryManager.validateFfmpeg(browseResult.filePaths[0]);
        if (validation.valid) {
          binaries.ffmpegPath = browseResult.filePaths[0];
          settings.ffmpegPath = binaries.ffmpegPath;
          saveSettings(settings);
        } else {
          await dialog.showMessageBox({
            type: 'error',
            title: 'Invalid File',
            message: 'This does not appear to be ffmpeg.',
          });
        }
      }
    }
  }
  if (!mainWindow) { app.quit(); return; }

  // Update settings with binary paths
  if (binaries.ffmpegPath && !settings.ffmpegPath) {
    settings.ffmpegPath = binaries.ffmpegPath;
    saveSettings(settings);
  }
  if (binaries.whisperCpuDir && !settings.whisperCpuDir) {
    settings.whisperCpuDir = binaries.whisperCpuDir;
    saveSettings(settings);
  }
  if (binaries.whisperCudaDir && !settings.whisperCudaDir) {
    settings.whisperCudaDir = binaries.whisperCudaDir;
    saveSettings(settings);
  }

  // Configure server paths for Electron
  try {
    config.resolveForElectron(app, {
      ...settings,
      ffmpegPath: binaries.ffmpegPath || settings.ffmpegPath,
      whisperCpuDir: binaries.whisperCpuDir || settings.whisperCpuDir,
      whisperCudaDir: binaries.whisperCudaDir || settings.whisperCudaDir,
    });
  } catch (err) {
    console.error('Failed to configure paths:', err);
    await dialog.showMessageBox(mainWindow || null, {
      type: 'error',
      title: 'Setup Error',
      message: `Failed to set up application directories. A file is blocking the path where a directory should be.\n\n${err.message}\n\nDelete "%APPDATA%\\WhackyDub" and restart.`,
    });
    app.quit();
    return;
  }

  // Start the server, feeding live progress to the splash screen. Errors are
  // surfaced in a dialog instead of silently leaving a frozen splash.
  const isLocalDev = process.argv.includes('--local') || process.env.LOCAL_MODE === 'true';
  sendLoadingProgress({ phase: 'server', pct: 30, label: 'Starting server…', detail: null });
  try {
    serverStartPromise = getStartServer()({ onProgress: sendLoadingProgress, local: isLocalDev });
    serverHandles = await serverStartPromise;
    serverUrl = `http://localhost:${config.PORT}`;
  } catch (err) {
    if (err && err.userCancelled) { app.quit(); return; }
    console.error('Failed to start server:', err);
    await dialog.showMessageBox(mainWindow || null, {
      type: 'error',
      title: 'Server Error',
      message: `Failed to start the game server: ${err.message}`,
    });
    app.quit();
    return;
  }
  if (!mainWindow) { app.quit(); return; }

  sendLoadingProgress({ phase: 'ready', pct: 100, label: 'Ready', detail: null });
  // Server is up — switch from the loading page to the host dashboard.
  mainWindow.loadURL(`http://localhost:${config.HOST_PORT}/host`);
});

app.on('window-all-closed', () => {
  if (mainWindowReady) {
    app.quit();
  }
  // If mainWindowReady is false, the wizard just closed — don't quit yet
});

app.on('before-quit', async () => {
  if (serverHandles) {
    console.log('[Electron] Shutting down server...');
    // notifyShutdown emits `server-shutdown` to every client and waits for the
    // packet to drain — a bare emit right before close can drop it.
    try {
      if (serverHandles.notifyShutdown) await serverHandles.notifyShutdown();
      else if (serverHandles.io) serverHandles.io.emit('server-shutdown');
    } catch {}

    await new Promise((resolve) => {
      if (serverHandles.server) {
        serverHandles.server.close(() => {
          if (serverHandles.hostServer) {
            serverHandles.hostServer.close(resolve);
          } else {
            resolve();
          }
        });
      } else {
        resolve();
      }
      setTimeout(resolve, 3000);
    });

    serverHandles = null;
  }
});
