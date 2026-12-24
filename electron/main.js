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
const { reconcileTranscribeSettings } = require('./transcribe-capability');
// electron-updater is only needed once the app is ready and busy with an
// update check, so load it lazily like the server module above.
let _autoUpdater = null;
function getAutoUpdater() {
  if (!_autoUpdater) _autoUpdater = require('electron-updater').autoUpdater;
  return _autoUpdater;
}

let mainWindow = null;
let mainWindowReady = false;
let serverStartPromise = null;
let serverStartProgress = null;
// Shared with boot's ensureBinaries() so the setup wizard sees the same live
// detection (PATH / userData binaries) that the server will actually use.
let binariesDetectionPromise = null;

async function resolveLiveFfmpeg(settings) {
  if (settings.ffmpegPath) {
    const validation = await binaryManager.validateFfmpeg(settings.ffmpegPath);
    if (validation.valid) return settings.ffmpegPath;
  }
  const detected = await (binariesDetectionPromise || binaryManager.ensureBinaries(app.getPath('userData'), settings));
  return detected.ffmpegPath || null;
}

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

// ── Update preferences ──────────────────────────────────────
// Kept in its own userData file (not settings.json) so a factory-reset of game
// settings can never silently re-enable update prompts. Survives app updates
// because userData lives outside the install directory.

function getUpdateSettingsPath() {
  return path.join(app.getPath('userData'), 'update-settings.json');
}

function readUpdateSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(getUpdateSettingsPath(), 'utf8'));
    return {
      skippedVersion: typeof raw.skippedVersion === 'string' ? raw.skippedVersion : null,
      lastCheckAt: typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null,
    };
  } catch {
    return { skippedVersion: null, lastCheckAt: null };
  }
}

function writeUpdateSettings(settings) {
  try {
    const dir = path.dirname(getUpdateSettingsPath());
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getUpdateSettingsPath(), JSON.stringify({
      skippedVersion: settings.skippedVersion || null,
      lastCheckAt: settings.lastCheckAt || null,
    }, null, 2));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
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

  // ── Auto-update ──────────────────────────────────────────
  // See the `runUpdateCheck` section below. All dialogs are raised by the main
  // process; the renderer only displays status and triggers a manual check.
  ipcMain.handle('get-update-state', () => getUpdateState());

  ipcMain.handle('check-for-updates', async () => await runUpdateCheck({ manual: true }));

  // The host page reports whether a game is live so an update prompt never
  // lands mid-game; it is queued and shown when the dashboard is back on the
  // create screen. Fire-and-forget: the renderer must never block on a dialog.
  ipcMain.on('set-game-active', (_, active) => {
    const wasActive = gameActive;
    gameActive = !!active;
    if (wasActive && !gameActive) flushDeferredUpdateAction();
  });

  ipcMain.handle('get-binary-status', async () => {
    const settings = loadSettings();
    return {
      ffmpegPath: await resolveLiveFfmpeg(settings),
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

  // The dashboard asks the main process which Whisper backends are actually
  // usable and which transcription flags follow from them, so the UI cannot
  // drift onto a CPU path when only CUDA is installed.
  ipcMain.handle('get-transcribe-capability', () => {
    const settings = loadSettings();
    const { capability, patch, changed } = reconcileTranscribeSettings(settings, {
      cpuDir: config.WHISPER_CPU_DIR || settings.whisperCpuDir,
      cudaDir: config.WHISPER_CUDA_DIR || settings.whisperCudaDir,
      modelsDir: config.WHISPER_MODELS_DIR || settings.whisperModelsDir,
    });
    if (changed) updateSettings(patch);
    return capability;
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

// ── Auto-update ─────────────────────────────────────────────
// electron-updater reads resources/app-update.yml (generated from the
// `publish` block in electron-builder.yml) and pulls latest.yml plus the
// installer from GitHub Releases. Only packaged builds can update: a dev run
// has no install directory and no app-update.yml.

let updateCheckInProgress = false;
let updateDownloadInProgress = false;
let updateIsAvailable = false;
let gameActive = false;
let deferredUpdateAction = null;

// Native dialogs from the main process are safe (the renderer alert()/confirm()
// focus bug only affects `public/host`). Attach them to the window when there
// is one so they are modal to the dashboard instead of a detached dialog.
function showMessageBox(options) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

function getUpdateState() {
  const prefs = readUpdateSettings();
  return {
    packaged: app.isPackaged,
    version: app.getVersion(),
    skippedVersion: prefs.skippedVersion,
    lastCheckAt: prefs.lastCheckAt,
    available: updateIsAvailable,
    downloading: updateDownloadInProgress,
  };
}

function sendUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('update-state', getUpdateState());
  }
}

// Update dialogs must never interrupt a live game: the host dashboard reports
// when a game is active, and anything due meanwhile is parked until it is back
// on the create screen.
async function whenGameIdle(fn) {
  if (gameActive) {
    deferredUpdateAction = fn;
    return null;
  }
  return await fn();
}

async function flushDeferredUpdateAction() {
  const action = deferredUpdateAction;
  deferredUpdateAction = null;
  if (!action) return;
  try {
    await action();
  } catch (e) {
    console.error('[UPDATE] Deferred prompt failed:', e);
  }
}

function configureAutoUpdater() {
  try {
    const autoUpdater = getAutoUpdater();
    autoUpdater.autoDownload = false;
    // "Later" after a download installs silently on the next quit.
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('error', (error) => {
      console.error('[UPDATE]', error && error.message ? error.message : error);
    });
    autoUpdater.on('update-downloaded', async (info) => {
      updateDownloadInProgress = false;
      sendUpdateState();
      await whenGameIdle(() => showUpdateReadyDialog(info));
    });
  } catch (e) {
    // A missing/broken updater must never block app startup; the manual check
    // surfaces the error through runUpdateCheck's result instead.
    console.error('[UPDATE] Could not initialise the updater:', e);
  }
}

async function showUpdateReadyDialog(info) {
  const { response } = await showMessageBox({
    type: 'info',
    title: 'Whacky Dub update ready',
    message: `Version ${info.version} is ready to install.`,
    detail: 'Whacky Dub must restart to finish installing the update. You can also choose Later and it will install the next time you quit.',
    buttons: ['Restart now', 'Later'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) {
    // Visible installer run: the custom NSIS macro asks about overwriting
    // modified shipped files. Silent installs (install-on-quit) default to
    // keeping them.
    getAutoUpdater().quitAndInstall(false, true);
  }
}

function decodeReleaseNoteEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, decimal) => {
      const code = Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/gi, '&');
}

function releaseNoteToPlainText(value) {
  if (typeof value !== 'string' || !value) return '';

  // GitHub release notes are HTML (e.g. <p>, <br>, <li>). Strip tags before
  // decoding entities so literal angle brackets in the text survive.
  const withoutTags = value
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|ul|ol|blockquote|tr|table)>/gi, '\n')
    .replace(/<[^>]*>/g, '');

  return decodeReleaseNoteEntities(withoutTags)
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function releaseNotesText(info) {
  const notes = info && info.releaseNotes;
  if (Array.isArray(notes)) {
    return notes
      .map((item) => releaseNoteToPlainText(item && item.note))
      .filter(Boolean)
      .join('\n');
  }
  return releaseNoteToPlainText(notes);
}

async function downloadUpdate() {
  // Only download after a check that actually found a newer version: otherwise
  // electron-updater has no cached update info and throws "Please check update first".
  if (!updateIsAvailable || updateDownloadInProgress) return;
  updateDownloadInProgress = true;
  sendUpdateState();
  try {
    await getAutoUpdater().downloadUpdate();
  } catch (e) {
    updateDownloadInProgress = false;
    sendUpdateState();
    await showMessageBox({
      type: 'error',
      title: 'Whacky Dub update',
      message: 'Could not download the update.',
      detail: e && e.message ? e.message : String(e),
    });
  }
}

async function showUpdateDialog(info, options = {}) {
  const manual = !!options.manual;
  const version = String(info.version || '');
  const prefs = readUpdateSettings();
  const wasSkipped = prefs.skippedVersion === version;
  // A manual check can still install a version the user skipped, so it gets a
  // simpler prompt (and no way to skip again).
  const buttons = manual && wasSkipped
    ? ['Install now', 'Close']
    : ['Update now', 'Skip this version', 'Not now'];
  const notes = releaseNotesText(info);
  const detail = [
    wasSkipped
      ? 'You previously chose to skip this version.'
      : 'A newer version of Whacky Dub is available.',
    '',
    notes || 'Open the GitHub release page for details.',
  ].join('\n');

  const { response } = await showMessageBox({
    type: 'info',
    title: 'Whacky Dub update',
    message: `Version ${version} is available.`,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
  });

  if (response === 0) {
    // Kick off the download; the "ready to install" dialog follows later.
    downloadUpdate();
    return { action: 'download' };
  }

  if (!manual && !wasSkipped && response === 1) {
    prefs.skippedVersion = version;
    writeUpdateSettings(prefs);
    sendUpdateState();
    return { action: 'skip' };
  }

  return { action: 'later' };
}

async function runUpdateCheck(options = {}) {
  const manual = !!options.manual;
  if (!app.isPackaged) {
    return {
      ok: false,
      packaged: false,
      error: 'Update checks are only available in the installed app.',
    };
  }
  if (updateCheckInProgress || updateDownloadInProgress) {
    return { ok: false, packaged: true, busy: true, error: 'An update check is already in progress.' };
  }

  updateCheckInProgress = true;
  updateIsAvailable = false;
  const prefs = readUpdateSettings();
  prefs.lastCheckAt = new Date().toISOString();
  writeUpdateSettings(prefs);
  sendUpdateState();

  try {
    const result = await getAutoUpdater().checkForUpdates();
    const info = result && result.updateInfo;

    // checkForUpdates() returns updateInfo even when the installed version is
    // already current. Only isUpdateAvailable means there is a newer release.
    updateIsAvailable = !!(result && result.isUpdateAvailable) && !!info && !!info.version;
    sendUpdateState();
    if (!updateIsAvailable) return { ok: true, packaged: true, available: false };

    if (!manual && prefs.skippedVersion === info.version) {
      return { ok: true, packaged: true, available: true, version: String(info.version), skipped: true };
    }

    const choice = await whenGameIdle(() => showUpdateDialog(info, { manual }));
    const base = { ok: true, packaged: true, available: true, version: String(info.version) };
    if (!choice) return { ...base, deferred: true };
    return { ...base, ...choice };
  } catch (e) {
    return { ok: false, packaged: true, error: e && e.message ? e.message : String(e) };
  } finally {
    updateCheckInProgress = false;
  }
}

// ── Main ────────────────────────────────────────────────────

app.whenReady().then(async () => {
  if (!gotTheLock) return;

  configureAutoUpdater();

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

  binariesDetectionPromise = binaryManager.ensureBinaries(userData, settings);
  const [wizardSettings, binaries, detection] = await Promise.all([
    firstRun ? showSetupWizard() : Promise.resolve({}),
    binariesDetectionPromise,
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

  // Keep transcription flags aligned with the installed whisper binaries.
  // A CUDA-only install with transcribeUseCuda:false would silently fail on
  // the CPU path; no package (or no models) means transcription must be off.
  const transcribeCheck = reconcileTranscribeSettings(settings, {
    cpuDir: config.WHISPER_CPU_DIR,
    cudaDir: config.WHISPER_CUDA_DIR,
    modelsDir: config.WHISPER_MODELS_DIR,
  });
  if (transcribeCheck.changed) {
    Object.assign(settings, transcribeCheck.patch);
    saveSettings(settings);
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

  // Startup update check (installed builds only). Delayed so it never competes
  // with server boot; failures are silent here — the landing page still has a
  // manual "Check For Updates" button.
  if (app.isPackaged) {
    setTimeout(() => {
      runUpdateCheck({ manual: false }).catch((e) => console.error('[UPDATE] Startup check failed:', e));
    }, 3000);
  }
});

app.on('window-all-closed', () => {
  if (mainWindowReady) {
    app.quit();
  }
  // If mainWindowReady is false, the wizard just closed — don't quit yet
});

// Quit is gated so the async server teardown finishes before the process
// exits. electron-updater's install-on-quit handler runs on the real `quit`
// event, so it must not be pre-empted by a half-finished shutdown.
let quitting = false;

async function shutdownServer() {
  if (!serverHandles) return;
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

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  shutdownServer()
    .catch((e) => console.error('[Electron] Shutdown failed:', e))
    .finally(() => {
      quitting = true;
      app.quit();
    });
});
