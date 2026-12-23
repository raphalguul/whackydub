const path = require('path');
const fs = require('fs');

const config = {
  PORT: parseInt(process.env.PORT, 10) || 3000,
  HOST_PORT: parseInt(process.env.HOST_PORT, 10) || 3001,
  // Resolved at runtime: Electron autodetects it (or the setup wizard sets it).
  // Never hardcode a machine-specific path here — this file ships publicly.
  WTD_WS_PATH: null,
  WTD_INSTALL_PATH: null,
  CUSTOM_PACK_DIRS: [],
  CUSTOM_PACKS_DIR: path.join(__dirname, 'CustomPacks'),
  CUSTOM_EMOJIS_DIR: path.join(__dirname, 'CustomEmojis'),
  EMOJI_SMALL_CACHE_DIR: path.join(__dirname, 'cache', 'emojis-small'),
  RECORDINGS_DIR: path.join(__dirname, 'recordings'),
  EXPORTS_DIR: path.join(__dirname, 'exports'),
  MAX_PLAYERS: 10,
  MIN_PLAYERS: 1,
  MAX_AUDIENCE: 50,
  DUB_MIN_DURATION_MS: 1000,
  DEFAULT_ROUNDS: 6,
  DEFAULT_RECORD_TIMER: 80,
  DEFAULT_VOTE_TIMER: 30,
  BEST_VOTE_POINTS: 32,
  BONUS_VOTE_POINTS: 11,
  ROOM_CODE_LENGTH: 4,
  FFMPEG_PATH: process.env.FFMPEG_PATH || 'ffmpeg',

  WHISPER_CPU_DIR: null,
  WHISPER_CUDA_DIR: null,
  WHISPER_MODELS_DIR: null,

  THUMBNAIL_CACHE_DIR: path.join(__dirname, 'cache', 'thumbnails'),
  COMPRESSION_CACHE_DIR: path.join(__dirname, 'cache', 'compressed'),
  NORMALIZED_CACHE_DIR: path.join(__dirname, 'cache', 'normalized'),
  COMPRESSION_MAX_CONCURRENT: 2,
  COMPRESSION_PRESET: 'slow',
  COMPRESSION_RETRY_PRESET: 'medium',
  COMPRESSION_TIMEOUT_MS: 300000,
  COMPRESSION_ENABLED: true,

  SOUND_EFFECTS_DIR: path.join(__dirname, 'Sound Effects'),
  SOUND_EFFECTS_PREFIXES: { wtf: 'FuckedUp', eww: 'Gross', love: 'Beloved', winner: 'Winner' },
  SOUND_EFFECTS_TARGET_LUFS: -20,
  SFX_MANIFEST_FILE: path.join(__dirname, 'Sound Effects', '.normalized.json'),

  MUSIC_DIR: path.join(__dirname, 'Music'),
  MUSIC_PREFIXES: { lobby: 'Lobby', dub: 'Dub', voting: 'Voting', end: 'End' },
  MUSIC_TARGET_LUFS: -29.5,
  MUSIC_MANIFEST_FILE: path.join(__dirname, 'Music', '.normalized.json'),

  STOCK_AUDIO_TARGET_BITRATE: 128,

  DEFAULT_SAME_VIDEO_MODE: false,
  DEFAULT_VIDEO_REPLAY_COUNT: 2,

  WORKSHOP_CACHE_FILE: path.join(__dirname, 'workshop-names.json'),
  // Read-only baseline catalog shipped with the app. resolveForElectron() redirects
  // WORKSHOP_CACHE_FILE to a writable userData copy but leaves this pointing at the
  // bundled file so fresh installs can be seeded with the full catalog.
  WORKSHOP_CACHE_BUNDLED_FILE: path.join(__dirname, 'workshop-names.json'),

  CLIP_HISTORY_FILE: path.join(__dirname, 'clip-play-history.json'),
};

/**
 * Redirects writable paths to Electron's userData directory.
 * Call this before starting the server when running in Electron.
 * @param {Electron.App} app - The Electron app instance
 * @param {object} [settings] - Optional settings from userData/settings.json
 */
config.resolveForElectron = function resolveForElectron(app, settings = {}) {
  const userData = app.getPath('userData');
  const appPath = app.getAppPath();

  // Writable directories → userData
  config.RECORDINGS_DIR = path.join(userData, 'recordings');
  config.EXPORTS_DIR = path.join(userData, 'exports');
  config.COMPRESSION_CACHE_DIR = path.join(userData, 'cache', 'compressed');
  config.THUMBNAIL_CACHE_DIR = path.join(userData, 'cache', 'thumbnails');
  config.NORMALIZED_CACHE_DIR = path.join(userData, 'cache', 'normalized');
  // ClipLibrary cache dir is derived from COMPRESSION_CACHE_DIR's parent
  config._cacheDir = path.join(userData, 'cache');

  // Read-only assets → alongside the asar (not inside it)
  if (app.isPackaged) {
    config.SOUND_EFFECTS_DIR = path.join(path.dirname(app.getPath('exe')), 'Sound Effects');
  } else {
    config.SOUND_EFFECTS_DIR = path.join(appPath, 'Sound Effects');
  }
  config.SFX_MANIFEST_FILE = path.join(config.SOUND_EFFECTS_DIR, '.normalized.json');

  // Music assets → alongside the asar (not inside it)
  if (app.isPackaged) {
    config.MUSIC_DIR = path.join(path.dirname(app.getPath('exe')), 'Music');
  } else {
    config.MUSIC_DIR = path.join(appPath, 'Music');
  }
  config.MUSIC_MANIFEST_FILE = path.join(config.MUSIC_DIR, '.normalized.json');

  // CustomPacks (user-created clip packs) → alongside the asar. Persistent
  // user content stored in the install dir; treated like Sound Effects/Music.
  if (app.isPackaged) {
    config.CUSTOM_PACKS_DIR = path.join(path.dirname(app.getPath('exe')), 'CustomPacks');
  } else {
    config.CUSTOM_PACKS_DIR = path.join(appPath, 'CustomPacks');
  }

  // CustomEmojis (user-created emoji PNGs) → alongside the asar. Persistent
  // user content stored in the install dir; treated like Sound Effects/Music.
  if (app.isPackaged) {
    config.CUSTOM_EMOJIS_DIR = path.join(path.dirname(app.getPath('exe')), 'CustomEmojis');
  } else {
    config.CUSTOM_EMOJIS_DIR = path.join(appPath, 'CustomEmojis');
  }

  // Player-side emoji variants (128px palette PNGs) → userData. The host
  // dashboard reads the originals straight from CUSTOM_EMOJIS_DIR instead.
  config.EMOJI_SMALL_CACHE_DIR = path.join(userData, 'cache', 'emojis-small');

  // Workshop path from settings or autodetect
  if (settings.workshopPath) {
    config.WTD_WS_PATH = settings.workshopPath;
  }

  // Base game path from settings or autodetect
  if (settings.wtdInstallPath) {
    config.WTD_INSTALL_PATH = settings.wtdInstallPath;
  }

  // Custom pack directories from settings
  if (settings.customPackDirs) {
    config.CUSTOM_PACK_DIRS = settings.customPackDirs;
  }

  // ffmpeg from binary manager or settings
  if (settings.ffmpegPath) {
    config.FFMPEG_PATH = settings.ffmpegPath;
  }

  // Whisper from settings (three separate directories)
  if (settings.whisperCpuDir) {
    config.WHISPER_CPU_DIR = settings.whisperCpuDir;
  }
  if (settings.whisperCudaDir) {
    config.WHISPER_CUDA_DIR = settings.whisperCudaDir;
  }
  if (settings.whisperModelsDir) {
    config.WHISPER_MODELS_DIR = settings.whisperModelsDir;
  }

  // Fallback defaults for whisper directories
  const binariesDir = path.join(userData, 'binaries');
  if (!config.WHISPER_CPU_DIR) {
    config.WHISPER_CPU_DIR = path.join(binariesDir, 'whisper-cpu');
  }
  if (!config.WHISPER_CUDA_DIR) {
    config.WHISPER_CUDA_DIR = path.join(binariesDir, 'whisper-cuda');
  }
  if (!config.WHISPER_MODELS_DIR) {
    config.WHISPER_MODELS_DIR = path.join(binariesDir, 'whisper-models');
  }

  // Writable files that were on __dirname (inside the asar in packaged builds)
  config.WORKSHOP_CACHE_FILE = path.join(userData, 'workshop-names.json');
  config.CLIP_HISTORY_FILE = path.join(userData, 'clip-play-history.json');

  // Ensure writable directories exist (incl. the CustomPacks/CustomEmojis drop-folders)
  for (const dir of [config.RECORDINGS_DIR, config.EXPORTS_DIR, config.COMPRESSION_CACHE_DIR, config.THUMBNAIL_CACHE_DIR, config.NORMALIZED_CACHE_DIR, config.CUSTOM_PACKS_DIR, config.CUSTOM_EMOJIS_DIR, config.EMOJI_SMALL_CACHE_DIR]) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch (e) {
      console.error('Failed to create directory:', dir, e.message);
    }
  }
};

module.exports = config;
