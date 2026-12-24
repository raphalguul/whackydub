require('dotenv').config();
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { spawn } = require('child_process');
const ClipLibrary = require('./game/ClipLibrary');
const { parseSrt } = require('./game/SrtParser');
const { GameState, STATES, BONUS_TYPES, buildEmojiSecretInfo } = require('./game/GameState');
const config = require('./config');
const { transcribe, listAvailableModels, MODEL_PREFERENCE } = require('./transcribe');
const VideoCompressor = require('./game/VideoCompressor');
const clipPlayHistory = require('./game/ClipPlayHistory');
const { createProxyMiddleware } = require('http-proxy-middleware');

// ── Diagnostic logging ──────────────────────────────────────
// Every diagnostic line goes to BOTH the console and a log file so that
// packaged Electron builds (which have no visible console) still capture
// evidence. The log file lives next to the writable recordings dir, so it
// lands in userData when running inside Electron and in the project dir
// for plain `node server.js`.
function getDiagnosticLogPath() {
  const logsDir = path.join(path.dirname(config.RECORDINGS_DIR), 'logs');
  try {
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
  } catch {}
  return path.join(logsDir, 'whacky-dub.log');
}

function diagLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try { fs.appendFileSync(getDiagnosticLogPath(), line + '\n'); } catch {}
}

function diagError(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.error(line);
  try { fs.appendFileSync(getDiagnosticLogPath(), line + '\n'); } catch {}
}

// Bump whenever the normalization chain changes so stale cached output is wiped once on boot
const NORMALIZE_CHAIN_VERSION = 3;

async function startServer(options = {}) {
const isLocalMode = options.local || process.argv.includes('--local') || process.env.LOCAL_MODE === 'true';
diagLog(`[boot] Whacky Dub server starting (mode=${isLocalMode ? 'local' : 'standard'}) pid=${process.pid}`);
diagLog(`[boot] Node ${process.version}, ${process.platform} ${process.arch}`);
diagLog(`[boot] ffmpeg=${config.FFMPEG_PATH}`);
diagLog(`[boot] recordings_dir=${config.RECORDINGS_DIR}`);
diagLog(`[boot] exports_dir=${config.EXPORTS_DIR}`);

const TUNNEL_DAEMON_URL = process.env.TUNNEL_DAEMON_URL || 'http://127.0.0.1:8787';
const GAME_ID = 'dub';
const PLAYER_PORT = options.port || config.PORT;

// Per-boot secret handed only to the host dashboard (served on the host origin,
// never through the player/tunnel origin). Global destructive host actions
// (create-game, reset-server, shutdown-server) require it so a remote player
// cannot emit them from the console.
const HOST_SECRET = crypto.randomUUID();

async function registerWithTunnelDaemon() {
  try {
    const res = await fetch(`${TUNNEL_DAEMON_URL}/register-game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId: GAME_ID, port: PLAYER_PORT, healthUrl: `http://localhost:${PLAYER_PORT}/health` }),
    });
    if (res.ok) diagLog(`[TUNNEL] Registered with tunnel daemon`);
    else diagLog(`[TUNNEL] Registration failed: ${res.status}`);
  } catch (e) {
    diagLog(`[TUNNEL] Could not reach tunnel daemon: ${e.message}`);
  }
}

async function setActiveGame() {
  try {
    const res = await fetch(`${TUNNEL_DAEMON_URL}/set-active-game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId: GAME_ID }),
    });
    if (res.ok) diagLog(`[TUNNEL] Set active game: ${GAME_ID}`);
    else diagLog(`[TUNNEL] Set active game failed: ${res.status}`);
  } catch (e) {
    diagLog(`[TUNNEL] Could not set active game: ${e.message}`);
  }
}

const app = express();
const certDir = path.join(require('os').homedir(), '.whacky-dub');
let useHttps = false;
let tlsKey = null, tlsCert = null;
try {
  tlsKey = fs.readFileSync(path.join(certDir, 'key.pem'));
  tlsCert = fs.readFileSync(path.join(certDir, 'cert.pem'));
  useHttps = true;
} catch {}
const server = useHttps
  ? https.createServer({ key: tlsKey, cert: tlsCert }, app)
  : http.createServer(app);

// ── Security headers ────────────────────────────────────────
// Applied to both origins. Everything is same-origin (no CDNs, no external
// fonts), so 'self' is accurate. 'unsafe-inline' is required: the player page has
// an inline bootstrap script and both pages use inline style="" attributes.
// blob: is required — MediaRecorder playback and recording previews are blobs.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

// The player origin sits behind cloudflared, so every public request arrives
// from loopback. Trust X-Forwarded-For only when the socket really is local —
// that yields the real client IP for rate limiting without letting a LAN client
// spoof the header to dodge the limits.
app.set('trust proxy', 'loopback');
app.use(securityHeaders);

// ── Rate limiting ───────────────────────────────────────────
// Cheap in-house sliding window (no extra dependency). Private/loopback clients
// are exempt, so the host machine, LAN players and local testing never hit a
// limit; only traffic arriving through the public tunnel is capped.
const RATE_BUCKETS = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_SWEEP_MS = 5 * 60 * 1000;

function isPrivateOrLoopback(ip) {
  if (!ip) return true;
  const v = String(ip).replace(/^::ffff:/, '');
  if (v === '::1' || v === 'localhost' || v.startsWith('127.')) return true;
  if (v.startsWith('10.') || v.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return true;
  if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  return false;
}

function rateLimit(name, maxPerWindow) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || '';
    if (isPrivateOrLoopback(ip)) return next();
    const now = Date.now();
    const key = `${name}|${ip}`;
    const hits = (RATE_BUCKETS.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
    if (hits.length >= maxPerWindow) {
      const retryMs = RATE_WINDOW_MS - (now - hits[0]);
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
      return res.status(429).json({ error: 'Too many requests — please slow down.' });
    }
    hits.push(now);
    RATE_BUCKETS.set(key, hits);
    next();
  };
}

const rateSweeper = setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [key, hits] of RATE_BUCKETS) {
    const live = hits.filter(t => t > cutoff);
    if (live.length === 0) RATE_BUCKETS.delete(key);
    else RATE_BUCKETS.set(key, live);
  }
}, RATE_SWEEP_MS);
if (typeof rateSweeper.unref === 'function') rateSweeper.unref();

// Ceiling on simultaneous ffmpeg export processes. Rate limits alone still admit
// a request every few seconds per IP; this is what actually keeps the host's CPU
// from being pinned by a burst of /api/export-submission calls.
const MAX_CONCURRENT_EXPORTS = 3;
let activeExportCount = 0;

// How long a disconnected player/audience member keeps their seat (and, for
// the audience, their emoji) before the server reaps it. They stay listed as
// "Disconnected" for this long so the host can see who dropped. Also the
// window in which Socket.IO connection state recovery keeps the same socket id.
const DISCONNECT_GRACE_MS = 180000;

const io = new Server(server, {
  pingInterval: 30000,
  pingTimeout: 120000,
  transports: ['polling', 'websocket'],
  // A drop shorter than the grace window keeps the SAME socket id and replays
  // packets missed while offline, so id-keyed state (assignments, votes) never
  // needs re-keying. Longer outages fall back to the token resume path.
  connectionStateRecovery: {
    maxDisconnectionDuration: DISCONNECT_GRACE_MS,
    skipMiddlewares: false,
  },
});

const hostApp = express();
const hostServer = http.createServer(hostApp);
hostApp.use(securityHeaders);

app.use(express.json());

// Ensure recordings directory
if (!fs.existsSync(config.RECORDINGS_DIR)) {
  fs.mkdirSync(config.RECORDINGS_DIR, { recursive: true });
}
if (!fs.existsSync(config.EXPORTS_DIR)) {
  fs.mkdirSync(config.EXPORTS_DIR, { recursive: true });
}

if (!fs.existsSync(config.NORMALIZED_CACHE_DIR)) {
  fs.mkdirSync(config.NORMALIZED_CACHE_DIR, { recursive: true });
}

// One-time wipe when the normalization chain changes (old cache was produced with a different chain)
{
  const chainMarkerPath = path.join(config.NORMALIZED_CACHE_DIR, '.chain-version');
  let existing = null;
  try { existing = fs.readFileSync(chainMarkerPath, 'utf-8'); } catch {}
  if (existing !== String(NORMALIZE_CHAIN_VERSION)) {
    try {
      const files = fs.readdirSync(config.NORMALIZED_CACHE_DIR);
      let removed = 0;
      for (const f of files) {
        if (f === '.chain-version') continue;
        fs.unlinkSync(path.join(config.NORMALIZED_CACHE_DIR, f));
        removed++;
      }
      fs.writeFileSync(chainMarkerPath, String(NORMALIZE_CHAIN_VERSION));
      diagLog(`[normalize] chain version ${NORMALIZE_CHAIN_VERSION}, cleared ${removed} stale cache entr${removed === 1 ? 'y' : 'ies'}`);
    } catch (e) {
      console.warn('[normalize] Chain cache wipe failed:', e.message);
    }
  }
}

// Load persistent clip play history (survives restarts and app updates)
const clipHistoryBoot = clipPlayHistory.init(config.CLIP_HISTORY_FILE, {
  onError: (message) => diagLog(`[clip-history] ${message}`),
});
diagLog(
  `[boot] clip play history: ${clipHistoryBoot.loaded} played clip${clipHistoryBoot.loaded === 1 ? '' : 's'}` +
  `${clipHistoryBoot.version ? `, format v${clipHistoryBoot.version}` : ''}` +
  `${clipHistoryBoot.quarantined ? ', previous file was unreadable and quarantined' : ''}` +
  ` (${config.CLIP_HISTORY_FILE})`
);

// Serve static client files (no-store so fresh .js/.css on every page load — no disk cache)
const noCache = {
  maxAge: 0,
  etag: true,
  lastModified: true,
  setHeaders(res) { res.set('Cache-Control', 'no-store'); },
};
app.use('/player', express.static(path.join(__dirname, 'public', 'player'), noCache));
hostApp.use('/host', express.static(path.join(__dirname, 'public', 'host'), noCache));
app.use('/recordings', express.static(config.RECORDINGS_DIR));
// NOTE: exports/ is deliberately NOT served over HTTP. Nothing ever requests it
// (the host opens exported files from disk); publishing it only exposed finished
// dubs on the tunneled origin.
app.use('/sound-effects', express.static(config.SOUND_EFFECTS_DIR));
app.use('/music', express.static(config.MUSIC_DIR));
app.use('/emoji', express.static(path.join(__dirname, 'public', 'emoji'), noCache));
app.use('/shared', express.static(path.join(__dirname, 'public', 'shared'), noCache));
hostApp.use('/emoji', express.static(path.join(__dirname, 'public', 'emoji'), noCache));
hostApp.use('/shared', express.static(path.join(__dirname, 'public', 'shared'), noCache));
// Custom emoji: the host dashboard serves the originals (local machine, it may
// render them large); players get a generated 128px variant, with the original
// as fallthrough so a missing variant degrades to full-size instead of alt-text.
hostApp.use('/custom-emoji', express.static(config.CUSTOM_EMOJIS_DIR));
app.use('/custom-emoji', express.static(config.EMOJI_SMALL_CACHE_DIR));
app.use('/custom-emoji', express.static(config.CUSTOM_EMOJIS_DIR));

// Host-only: the dashboard fetches this from the host origin (port 3001) and
// sends it back with global destructive actions. Remote players only ever reach
// the player origin/tunnel, which does not expose this route.
hostApp.get('/api/host-secret', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ secret: HOST_SECRET });
});

// Custom emoji scanner (runs at boot). Raster sources are shrunk into
// EMOJI_SMALL_CACHE_DIR for players; the host reads the originals directly.
const PLAYER_EMOJI_DIM = 128;
function scanCustomEmojis() {
  const map = {};
  try {
    // Legacy full-size emoji cache (pre-player-variant). Purely derived data:
    // the host now serves CustomEmojis directly, so drop the duplicate.
    const legacyCache = path.join(path.dirname(config.EMOJI_SMALL_CACHE_DIR), 'emojis');
    if (legacyCache !== config.EMOJI_SMALL_CACHE_DIR && fs.existsSync(legacyCache)) {
      try {
        fs.rmSync(legacyCache, { recursive: true, force: true });
        console.log(`[CustomEmojis] Removed legacy full-size cache: ${legacyCache}`);
      } catch (e) {
        console.warn('[CustomEmojis] Could not remove legacy cache:', e.message);
      }
    }
    if (!fs.existsSync(config.CUSTOM_EMOJIS_DIR)) {
      return map;
    }
    if (!fs.existsSync(config.EMOJI_SMALL_CACHE_DIR)) {
      fs.mkdirSync(config.EMOJI_SMALL_CACHE_DIR, { recursive: true });
    }
    const files = fs.readdirSync(config.CUSTOM_EMOJIS_DIR);
    const scanned = new Set();
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.png' && ext !== '.svg' && ext !== '.webp') continue;
      const name = path.basename(file, ext);
      const key = name.toLowerCase();
      if (map[key]) {
        console.warn(`[CustomEmojis] Duplicate key (case-insensitive): ${file} — skipping`);
        continue;
      }
      const inputPath = path.join(config.CUSTOM_EMOJIS_DIR, file);
      const outputPath = path.join(config.EMOJI_SMALL_CACHE_DIR, file);
      // ?v= busts browser caches when a source file is replaced (express.static
      // only sends max-age=0 + ETag, so a stale URL can otherwise outlive the file)
      let version = 0;
      try { version = Math.round(fs.statSync(inputPath).mtimeMs); } catch (e) { /* raced */ }
      const url = '/custom-emoji/' + encodeURIComponent(file) + (version ? `?v=${version}` : '');

      processEmojiImage(inputPath, outputPath);
      scanned.add(file);

      // builtin-secret / custom-secret (SECRET_…) / regular, incl. the
      // `secretNames` fragments clients use to hide ineligible entries
      map[key] = { url, ...buildEmojiSecretInfo(key) };
    }
    // Drop variants whose source file was deleted
    for (const stale of fs.readdirSync(config.EMOJI_SMALL_CACHE_DIR)) {
      if (scanned.has(stale)) continue;
      try { fs.unlinkSync(path.join(config.EMOJI_SMALL_CACHE_DIR, stale)); } catch (e) { /* ignore */ }
    }
    console.log(`[CustomEmojis] Loaded ${Object.keys(map).length} custom emoji(s)`);
  } catch (e) {
    console.warn('[CustomEmojis] Could not scan directory:', e.message);
  }
  return map;
}

const customEmojiMap = scanCustomEmojis();

// Player-side emoji variant: 128px palette PNG (WebP sources stay WebP).
// Players only ever render these at 16-24px (picker/chips), so the full-size
// originals stay host-only.
async function processEmojiImage(inputPath, outputPath) {
  try {
    const ext = path.extname(inputPath).toLowerCase();
    const inputStat = fs.statSync(inputPath);
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).mtimeMs >= inputStat.mtimeMs) {
      return; // Variant is fresh
    }
    if (ext === '.svg') {
      // Vectors are tiny; serve as-is
      fs.copyFileSync(inputPath, outputPath);
      return;
    }
    const sharp = require('sharp');
    const pipeline = sharp(inputPath)
      .resize(PLAYER_EMOJI_DIM, PLAYER_EMOJI_DIM, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } });
    // Keep the encoder matching the extension — express.static types by file
    // extension, so a .webp variant must actually contain WebP bytes.
    if (ext === '.webp') {
      await pipeline.webp({ quality: 80 }).toFile(outputPath);
    } else {
      await pipeline.png({ palette: true, quality: 80, colours: 256 }).toFile(outputPath);
    }
  } catch (e) {
    console.warn(`[CustomEmojis] Failed to process ${path.basename(inputPath)}:`, e.message);
    // Fallback: players get the full-size original via the static fallthrough
    try {
      fs.copyFileSync(inputPath, outputPath);
    } catch (copyErr) {
      console.error(`[CustomEmojis] Fallback copy also failed:`, copyErr.message);
    }
  }
}

// Award sound effects scanner (dynamic — files may be renamed to .mp3 by normalization)
function scanAwardSoundEffects() {
  const out = { wtf: { stock: [] }, eww: { stock: [] }, love: { stock: [] }, winner: { stock: [] } };
  const prefixes = config.SOUND_EFFECTS_PREFIXES;
  const exts = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aac', '.webm', '.m4a', '.opus']);
  try {
    const files = fs.readdirSync(config.SOUND_EFFECTS_DIR);
    for (const file of files) {
      if (file.includes('.normalizing')) continue;
      const ext = path.extname(file).toLowerCase();
      if (!exts.has(ext)) continue;
      const base = path.basename(file, ext);
      for (const [type, prefix] of Object.entries(prefixes)) {
        if (base.startsWith(prefix + '_')) {
          if (!out[type]) out[type] = { stock: [] };
          out[type].stock.push('/sound-effects/' + encodeURIComponent(file));
        }
      }
    }
  } catch (e) {
    console.warn('[SFX] Could not scan sound effects directory:', e.message);
  }
  return out;
}

const awardSoundEffects = scanAwardSoundEffects();
{
  const counts = Object.entries(awardSoundEffects).map(([t, s]) => `${t}:${s.stock.length}`).join(', ');
  console.log(`Loaded award sound effects: ${counts || 'none'}`);
}

function getAwardSoundEffects(roomCode) {
  const stock = scanAwardSoundEffects();
  const audience = roomAudienceSfx.get(roomCode) || {};
  const toUrl = (p) => `/recordings/${encodeURIComponent(path.basename(p))}`;
  return {
    wtf: { stock: stock.wtf?.stock || [], audience: (audience.wtf || []).map(toUrl) },
    eww: { stock: stock.eww?.stock || [], audience: (audience.eww || []).map(toUrl) },
    love: { stock: stock.love?.stock || [], audience: (audience.love || []).map(toUrl) },
  };
}

function pickRandomWinnerSong() {
  const pool = scanAwardSoundEffects().winner?.stock;
  if (!pool || pool.length === 0) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

// Music catalog scanner (dynamic — files may be renamed to .mp3 by normalization)
function scanMusicCatalog() {
  const out = { lobby: [], dub: [], voting: [], end: [] };
  const prefixes = config.MUSIC_PREFIXES;
  const exts = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aac', '.webm', '.m4a', '.opus']);
  try {
    const files = fs.readdirSync(config.MUSIC_DIR);
    for (const file of files) {
      if (file.includes('.normalizing')) continue;
      const ext = path.extname(file).toLowerCase();
      if (!exts.has(ext)) continue;
      const base = path.basename(file, ext);
      for (const [type, prefix] of Object.entries(prefixes)) {
        if (base.startsWith(prefix + '_')) {
          out[type].push('/music/' + encodeURIComponent(file));
        }
      }
    }
  } catch (e) {
    console.warn('[music] Could not scan music directory:', e.message);
  }
  return out;
}

const musicCatalog = scanMusicCatalog();
{
  const counts = Object.entries(musicCatalog).map(([t, l]) => `${t}:${l.length}`).join(', ');
  console.log(`Loaded music tracks: ${counts || 'none'}`);
}

// Audience SFX tracking
const AWARD_TYPES = ['wtf', 'eww', 'love'];
const roomAudienceSfx = new Map();         // roomCode → { wtf: [urls], eww: [urls], love: [urls] }
const roomAudienceSfxProgress = new Map(); // roomCode → Map<audienceId, { wtf: url|null, eww: url|null, love: url|null }>

function getSfxProgress(roomCode, audienceId) {
  if (!roomAudienceSfxProgress.has(roomCode)) roomAudienceSfxProgress.set(roomCode, new Map());
  const progressMap = roomAudienceSfxProgress.get(roomCode);
  if (!progressMap.has(audienceId)) progressMap.set(audienceId, { wtf: null, eww: null, love: null });
  return progressMap.get(audienceId);
}

function normalizeSfxProgress(progress) {
  const out = {};
  for (const t of AWARD_TYPES) out[t] = !!progress[t];
  return out;
}

function emitAudienceSfxAssignments(roomCode, game) {
  if (!game.settings.audienceSfxEnabled) return;
  for (const member of game.audience.filter(a => a.connected)) {
    const progress = getSfxProgress(roomCode, member.id);
    io.to(member.id).emit('audience-sfx-update', normalizeSfxProgress(progress));
  }
}

function emitDubPhaseToRoom(roomCode, game, extra) {
  io.to(roomCode).emit('dub-phase', {
    timer: game.settings.recordTimer,
    gameState: game.toPublic(),
    ...extra,
  });
  emitAudienceSfxAssignments(roomCode, game);
}

function cleanupAudienceSfx(roomCode) {
  roomAudienceSfx.delete(roomCode);
  roomAudienceSfxProgress.delete(roomCode);
}

// Clip library
const clipSources = [];
if (config.WTD_WS_PATH) clipSources.push({ type: 'workshop', path: config.WTD_WS_PATH });
if (config.WTD_INSTALL_PATH) clipSources.push({ type: 'base-game', path: config.WTD_INSTALL_PATH });
for (const dir of (config.CUSTOM_PACK_DIRS || [])) {
  if (dir) clipSources.push({ type: 'custom', path: dir });
}
// Install-dir CustomPacks folder (persistent user content) — scan if present
if (config.CUSTOM_PACKS_DIR) {
  try {
    if (fs.existsSync(config.CUSTOM_PACKS_DIR)) {
      clipSources.push({ type: 'custom', path: config.CUSTOM_PACKS_DIR });
    }
  } catch (e) {
    console.warn('[CLIPLIB] Could not access CustomPacks folder:', e.message);
  }
}
if (!config.WTD_INSTALL_PATH) console.warn('[CLIPLIB] Base game path not configured — use Setup Wizard to detect it');
console.log(`[CLIPLIB] Initializing with ${clipSources.length} source(s):`);
for (const s of clipSources) console.log(`  - ${s.type}: ${s.path}`);
const clipLibrary = new ClipLibrary(clipSources, config._cacheDir || path.join(__dirname, 'cache'), config.FFMPEG_PATH);

const emitProgress = (phase, pct, label, detail) => {
  if (typeof options.onProgress === 'function') {
    options.onProgress({ phase, pct, label, detail });
  }
};
const clipProgress = (p) => emitProgress(
  'clips',
  35 + Math.round((p.current / (p.total || 1)) * 40),
  `Scanning clips… ${p.current}/${p.total || '?'}`,
  p.detail
);

// If a valid pack-index cache exists, serve it immediately and refresh in the
// background so the host dashboard comes up fast. On a cold first run (no
// cache) do a full scan with live progress before accepting connections.
const restoredPacks = clipLibrary.tryRestoreCache();
let libInfo = { totalPacks: clipLibrary.packs.length, totalClips: clipLibrary.clips.length };

if (restoredPacks > 0) {
  console.log(`[CLIPLIB] Serving ${libInfo.totalPacks} packs from cache, refreshing in background`);
  clipLibrary.scan({ onProgress: clipProgress })
    .then(final => console.log(`[CLIPLIB] Background refresh done: ${final.totalPacks} packs, ${final.totalClips} clips`))
    .catch(err => console.error('[CLIPLIB] Background refresh failed:', err));
} else {
  libInfo = await clipLibrary.scan({ onProgress: clipProgress });
  console.log(`Loaded ${libInfo.totalPacks} packs, ${libInfo.totalClips} clips`);
}
// Defer the initial video-duration probe so the host UI can come up first.
// Concurrency is kept low in ClipLibrary to avoid pegging disk/CPU on cold start.
setTimeout(() => {
  clipLibrary.clampDubTimings()
    .then(() => clipLibrary.savePackIndex())
    .catch(err => console.error('[CLIPLIB] clampDubTimings failed:', err));
}, 5000);

// Video compressor
const videoCompressor = new VideoCompressor({
  cacheDir: config.COMPRESSION_CACHE_DIR,
  ffmpegPath: config.FFMPEG_PATH,
  maxConcurrent: config.COMPRESSION_MAX_CONCURRENT,
  defaultPreset: config.COMPRESSION_PRESET,
  retryPreset: config.COMPRESSION_RETRY_PRESET,
  timeoutMs: config.COMPRESSION_TIMEOUT_MS,
  enabled: config.COMPRESSION_ENABLED,
});

// Per-round compression tracking
const roundCompressionPromises = new Map(); // roomCode -> [[promise,...], ...] per round
const roundCompressionFailures = new Map(); // roomCode -> [{round, clipId, error}]

// Track which rounds have had host-video-assigned sent (for same-video mode)
const hostVideoAssignedRounds = new Map(); // roomCode -> Set(roundNum)
const hostDubStartedRounds = new Map(); // roomCode -> Set(roundNum)

// Workshop name cache
const workshopNameCache = new Map();
const WORKSHOP_CACHE_FILE = config.WORKSHOP_CACHE_FILE;

function getWorkshopName(id) {
  const numericId = id.startsWith('ws:') ? id.slice(3) : id;
  const v = workshopNameCache.get(numericId);
  if (!v) return null;
  return typeof v === 'string' ? v : v.name;
}

function getWorkshopCreator(id) {
  const numericId = id.startsWith('ws:') ? id.slice(3) : id;
  const v = workshopNameCache.get(numericId);
  if (!v || typeof v === 'string') return null;
  return v.creator || null;
}

function getPackName(pack) {
  if (!pack) return '';
  if (pack.displayName) return pack.displayName;
  if (pack.source === 'workshop') return getWorkshopName(pack.id) || (pack.id.startsWith('ws:') ? pack.id.slice(3) : pack.id);
  const colonIdx = pack.id.indexOf(':');
  return colonIdx > 0 ? pack.id.slice(colonIdx + 1) : pack.id;
}

function getClipPackName(clip) {
  if (!clip) return '';
  const pack = clipLibrary.packs.find(p => p.id === clip.packId);
  return getPackName(pack) || clip.packId;
}

function setWorkshopEntry(id, name, creator) {
  const existing = workshopNameCache.get(id);
  if (existing && typeof existing === 'object') {
    existing.name = name;
    if (creator) existing.creator = creator;
  } else {
    workshopNameCache.set(id, { name, creator: creator || null });
  }
}

function loadWorkshopCache() {
  const readCacheFile = (file) => {
    try {
      const data = fs.readFileSync(file, 'utf-8');
      const parsed = JSON.parse(data);
      const out = new Map();
      for (const [k, v] of Object.entries(parsed)) {
        if (k === '_lastFetch') continue;
        if (typeof v === 'string') out.set(k, { name: v, creator: null });
        else if (v && typeof v === 'object') out.set(k, v);
      }
      return out;
    } catch {
      return null;
    }
  };

  const bundledPath = config.WORKSHOP_CACHE_BUNDLED_FILE || config.WORKSHOP_CACHE_FILE;
  const userPath = config.WORKSHOP_CACHE_FILE;
  const samePath = bundledPath === userPath;

  const bundled = readCacheFile(bundledPath);
  const user = samePath ? null : readCacheFile(userPath);

  // Baseline first (bundled catalog), then overlay the writable user cache.
  if (bundled) {
    for (const [k, v] of bundled) workshopNameCache.set(k, v);
  }
  if (user) {
    for (const [k, v] of user) {
      const base = workshopNameCache.get(k);
      if (!base) { workshopNameCache.set(k, v); continue; }
      const baseReal = base.name && base.name !== k;
      const userReal = v && v.name && v.name !== k;
      // Prefer a real name over a numeric-id placeholder (self-heals failed scrapes
      // when a refreshed bundled catalog ships the real name).
      if (baseReal && !userReal) {
        if (!base.creator && v.creator) base.creator = v.creator;
        continue;
      }
      if (v && !v.creator && base.creator) v.creator = base.creator;
      workshopNameCache.set(k, v);
    }
  }

  const bundledCount = bundled ? bundled.size : 0;
  const userCount = user ? user.size : 0;
  if (workshopNameCache.size === 0) {
    console.log('No workshop name cache found, starting fresh');
  } else if (user) {
    console.log(`Loaded ${workshopNameCache.size} workshop names (${userCount} cached, ${bundledCount} bundled baseline)`);
  } else {
    console.log(`Loaded ${workshopNameCache.size} workshop names from ${samePath ? 'cache' : 'bundled baseline'}`);
  }

  // Seed the writable userData copy when it's missing/corrupt so a fresh install
  // (or a bad file) gets the full catalog on disk. Also pick up newly-bundled IDs
  // on update. Never write back into the bundled file itself.
  if (workshopNameCache.size > 0 && !samePath) {
    let needsSeed = !user;
    if (!needsSeed) {
      for (const k of workshopNameCache.keys()) {
        if (!user.has(k)) { needsSeed = true; break; }
      }
    }
    if (needsSeed) saveWorkshopCache();
  }
}

function saveWorkshopCache() {
  try {
    const obj = Object.fromEntries(workshopNameCache);
    fs.writeFileSync(WORKSHOP_CACHE_FILE, JSON.stringify(obj, null, 2));
  } catch (e) {
    console.warn('Failed to save workshop cache:', e.message);
  }
}

async function fetchWorkshopName(workshopId) {
  const numericId = workshopId.startsWith('ws:') ? workshopId.slice(3) : workshopId;
  const cached = getWorkshopName(numericId);
  if (cached) return cached;

  // Only numeric IDs can be Steam workshop IDs
  if (!/^\d+$/.test(numericId)) {
    setWorkshopEntry(numericId, numericId);
    return numericId;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://steamcommunity.com/sharedfiles/filedetails/?id=${numericId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: controller.signal
      });
      clearTimeout(timeout);
      
      console.log(`[Steam] ${numericId}: HTTP ${res.status}`);
      
      // Handle rate limiting explicitly
      if (res.status === 429) {
        const retryAfter = res.headers.get('Retry-After');
        const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : 120000;
        return { status: 'RATE_LIMITED', retryAfter: waitMs };
      }
      
      const html = await res.text();
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : '';
      console.log(`[Steam] ${numericId}: title="${title}"`);
      
      // Detect error page
      if (!title || title === 'Steam Community :: Error' || title.includes('Error')) {
        throw new Error('Steam error page');
      }
      
      const name = titleMatch 
        ? titleMatch[1].replace(/^Steam Workshop::\s*/i, '').replace(/ - Steam Workshop$/i, '').trim()
        : numericId;
      setWorkshopEntry(numericId, name);
      saveWorkshopCache();
      return name;
      
    } catch (e) {
      clearTimeout(timeout);
      if (attempt < 3) {
        console.warn(`[Steam] ${numericId} attempt ${attempt} failed: ${e.message}, retrying...`);
        await new Promise(r => setTimeout(r, 1000 * attempt));
        continue;
      }
      console.warn(`[Steam] ${numericId} failed after 3 attempts: ${e.message}`);
      setWorkshopEntry(numericId, numericId);
      return numericId;
    }
  }
}

// Load cache on startup
loadWorkshopCache();

// Give ClipPlayHistory human-readable pack names for its v2 (pack-grouped) file.
// Workshop packs fall back to "Workshop <id>" until the name cache catches up.
clipPlayHistory.setPackNameResolver((packId) => {
  const pack = clipLibrary.packs.find(p => p.id === packId);
  if (pack) {
    if (pack.displayName) return pack.displayName;
    if (pack.source === 'workshop') {
      return getWorkshopName(pack.id) || `Workshop ${pack.id.replace(/^ws:/, '')}`;
    }
    const colonIdx = pack.id.indexOf(':');
    return colonIdx > 0 ? pack.id.slice(colonIdx + 1) : pack.id;
  }
  if (packId.startsWith('ws:')) {
    return getWorkshopName(packId) || `Workshop ${packId.slice(3)}`;
  }
  const colonIdx = packId.indexOf(':');
  return colonIdx > 0 ? packId.slice(colonIdx + 1) : packId;
});
if (clipPlayHistory.flushIfUpgraded()) {
  diagLog('[clip-history] migrated play history to v2 (pack-grouped) format');
}

// Bulk fetch all workshop items from Steam API (runs in background)
async function fetchAllWorkshopItems() {
  const apiKey = process.env.STEAM_API_KEY;
  if (!apiKey) {
    console.log('[Workshop] No STEAM_API_KEY set, skipping bulk fetch');
    return;
  }

  const appId = 1495860;
  console.log('[Workshop] Fetching full workshop catalog...');

  let cursor = '*';
  let totalFetched = 0;
  let newEntries = 0;
  const creatorToPackIds = new Map();

  try {
    while (cursor) {
      const url = new URL('https://api.steampowered.com/IPublishedFileService/QueryFiles/v1/');
      url.searchParams.set('key', apiKey);
      url.searchParams.set('appid', appId);
      url.searchParams.set('query_type', '1');
      url.searchParams.set('cursor', cursor);
      url.searchParams.set('numperpage', '100');
      url.searchParams.set('return_details', 'true');

      const res = await fetch(url.toString());
      
      if (res.status === 429) {
        const retryAfter = res.headers.get('Retry-After');
        const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : 120000;
        console.log(`[Workshop] Rate limited, waiting ${waitMs / 1000}s...`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (!res.ok) {
        console.warn(`[Workshop] API returned HTTP ${res.status}, stopping bulk fetch`);
        break;
      }

      const data = await res.json();
      const response = data.response || {};
      const items = response.publishedfiledetails || [];
      cursor = response.next_cursor || '';

      for (const item of items) {
        const id = item.publishedfileid;
        const title = item.title;
        const creatorId = item.creator;
        if (id && title) {
          const existing = workshopNameCache.get(id);
          const existingCreator = (existing && typeof existing === 'object') ? existing.creator : null;
          if (!existing) newEntries++;
          workshopNameCache.set(id, { name: title, creator: existingCreator });
          if (creatorId && !existingCreator) {
            if (!creatorToPackIds.has(creatorId)) creatorToPackIds.set(creatorId, new Set());
            creatorToPackIds.get(creatorId).add(id);
          }
        }
      }

      totalFetched += items.length;
      console.log(`[Workshop] Fetched ${totalFetched} items so far (${newEntries} new)`);

      if (!cursor || items.length === 0) break;
      await new Promise(r => setTimeout(r, 1500));
    }

    // Resolve creator Steam IDs to display names
    if (creatorToPackIds.size > 0) {
      console.log(`[Workshop] Resolving ${creatorToPackIds.size} creator names...`);
      const steamIds = [...creatorToPackIds.keys()];
      for (let i = 0; i < steamIds.length; i += 100) {
        const batch = steamIds.slice(i, i + 100);
        try {
          const playersUrl = new URL('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/');
          playersUrl.searchParams.set('key', apiKey);
          playersUrl.searchParams.set('steamids', batch.join(','));
          const playersRes = await fetch(playersUrl.toString());
          if (playersRes.ok) {
            const playersData = await playersRes.json();
            const players = playersData.response?.players || [];
            for (const player of players) {
              const packIds = creatorToPackIds.get(player.steamid);
              if (packIds) {
                for (const packId of packIds) {
                  const entry = workshopNameCache.get(packId);
                  if (entry && typeof entry === 'object') {
                    entry.creator = player.personaname;
                    io.emit('workshop-name-updated', { id: packId, name: entry.name, creator: player.personaname });
                  }
                }
              }
            }
          }
          await new Promise(r => setTimeout(r, 1500));
        } catch (e) {
          console.warn(`[Workshop] Failed to resolve creator names: ${e.message}`);
        }
      }
    }

    saveWorkshopCache();
    console.log(`[Workshop] Bulk fetch complete: ${totalFetched} total, ${newEntries} new entries`);
  } catch (e) {
    console.warn(`[Workshop] Bulk fetch failed: ${e.message}`);
  }
}

// Active games
const games = new Map();
const gameTimers = new Map(); // roomCode -> { voteTimeout, dubTimeout }
const pendingTranscriptions = new Map(); // roomCode -> Promise[]
const pendingAudioProcessing = new Map(); // roomCode -> Promise[]
const reconnectTokens = new Map(); // token -> { playerId, roomCode }
const hostReconnectTokens = new Map(); // token -> { roomCode }
const kickedPlayerSockets = new Map(); // playerUuid -> socketId
const hostDisconnectTimers = new Map(); // roomCode -> timeout
const playerDisconnectTimers = new Map(); // playerId -> timeout
const socketConnectedAt = new Map(); // socketId -> Date.now() (diagnostics)
const publicGames = new Map(); // roomCode -> { roomCode, hostName, state, playerCount, createdAt }
// Per-room flow generation. Async start/compression flows capture it and bail
// after an await if a cancel/reset/new flow has superseded them. Values come
// from a global sequence so a deleted/recreated room code can never reuse a
// generation number and resurrect a stale flow.
let roomFlowSeq = 0;
const roomFlowGeneration = new Map(); // roomCode -> integer

function beginRoomFlow(roomCode) {
  const next = ++roomFlowSeq;
  roomFlowGeneration.set(roomCode, next);
  return next;
}

function currentRoomFlow(roomCode) {
  return roomFlowGeneration.get(roomCode) || 0;
}

function isRoomFlowCurrent(roomCode, generation) {
  return currentRoomFlow(roomCode) === generation;
}

// Resolve a client-supplied recording path and reject anything outside the
// recordings dir. Relative names resolve against RECORDINGS_DIR; absolute paths
// (what the upload endpoints return) must already live inside it.
function resolveRecordingPath(input) {
  if (typeof input !== 'string' || !input) return null;
  const resolved = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(config.RECORDINGS_DIR, input);
  const rel = path.relative(config.RECORDINGS_DIR, resolved);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return resolved;
}

function clearGameTimers(roomCode) {
  const timers = gameTimers.get(roomCode);
  if (timers) {
    if (timers.voteTimeout) clearTimeout(timers.voteTimeout);
    if (timers.dubTimeout) clearTimeout(timers.dubTimeout);
    if (timers.graceTimeout) clearTimeout(timers.graceTimeout);
    gameTimers.delete(roomCode);
  }
}

async function awaitTranscriptionsForGame(roomCode) {
  const promises = pendingTranscriptions.get(roomCode);
  if (promises && promises.length > 0) {
    pendingTranscriptions.delete(roomCode);
    const results = await Promise.allSettled(promises);
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') {
        console.error(`[transcribe] Promise rejected:`, results[i].reason);
      }
    }
  }
}

function runFfmpegPass(args) {
  return new Promise((resolve) => {
    const proc = spawn(config.FFMPEG_PATH, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => resolve({ code, stderr }));
    proc.on('error', (err) => resolve({ code: -1, stderr: err.message }));
  });
}

// Optional channel-layout downmix applied before both the measurement and encode passes
// so loudnorm measures the exact signal that gets delivered.
function withPreFilter(preFilter, chain) {
  return preFilter ? `${preFilter},${chain}` : chain;
}

// First pass of constant-gain normalization: apply the same pre-compressor the encode chain
// uses, then let loudnorm measure the signal (prints a JSON summary to stderr).
function measureLoudness(inputPath, targetLufs, preFilter = '') {
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const af = withPreFilter(preFilter, `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=false:print_format=json`);
  return (async () => {
    const { code, stderr } = await runFfmpegPass(['-i', inputPath, '-vn', '-sn', '-dn', '-af', af, '-f', 'null', nullDevice]);
    if (code !== 0) return null;
    const jsonMatch = stderr.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      const data = JSON.parse(jsonMatch[0]);
      const n = (v) => parseFloat(v);
      const measured = {
        // First-pass dynamic loudnorm reports input_* keys; linear passes use measured_*
        measured_I: n(data.measured_I ?? data.input_i),
        measured_LRA: n(data.measured_LRA ?? data.input_lra),
        measured_TP: n(data.measured_TP ?? data.input_tp),
        measured_thresh: n(data.measured_thresh ?? data.input_thresh),
        target_offset: n(data.target_offset),
      };
      if ([measured.measured_I, measured.measured_LRA, measured.measured_TP, measured.measured_thresh].some((v) => !Number.isFinite(v))) return null;
      return measured;
    } catch {
      return null;
    }
  })();
}

// Second-pass filter: loudnorm with linear=true and the measured values applies a CONSTANT
// gain (no time-varying ramp), so quiet clips can't climb past the target. Falls back to the
// old dynamic chain if measurement failed.
function buildConstantGainFilter(targetLufs, measured, preFilter = '') {
  let loudnorm = `loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=false`;
  if (measured) {
    const q = (v) => Number(Number(v).toFixed(3));
    loudnorm = `loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=true:measured_I=${q(measured.measured_I)}:measured_LRA=${q(measured.measured_LRA)}:measured_TP=${q(measured.measured_TP)}:measured_thresh=${q(measured.measured_thresh)}:offset=${q(measured.target_offset)}`;
  }
  return withPreFilter(preFilter, `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,${loudnorm},alimiter=limit=0.95:attack=5:release=50`);
}

// Measured two-pass constant-gain normalization shared by recordings, host clips, and the
// compressor so every normalized audio source uses the exact same chain.
async function normalizeAudio({ inputPath, outputPath, targetLufs, extraArgs = [], preFilter = '' }) {
  const measured = await measureLoudness(inputPath, targetLufs, preFilter);
  if (measured) {
    const { code } = await runFfmpegPass(['-i', inputPath, '-af', buildConstantGainFilter(targetLufs, measured, preFilter), ...extraArgs, '-y', outputPath]);
    if (code === 0 && fs.existsSync(outputPath)) return { success: true, measured };
  }
  // Fallback: single-pass dynamic chain (normalization still applies, just no constant gain)
  const { code } = await runFfmpegPass(['-i', inputPath, '-af', buildConstantGainFilter(targetLufs, null, preFilter), ...extraArgs, '-y', outputPath]);
  if (code === 0 && fs.existsSync(outputPath)) return { success: true, measured: null };
  return { success: false };
}

function processRecordingAudio(recordingPath, settings) {
  const targetLufs = settings?.audioTargetLufs ?? -20;
  const tmpPath = recordingPath + '.normalized.webm';
  const t0 = Date.now();
  diagLog(`[cpu] normalize-recording START ${path.basename(recordingPath)}`);
  return (async () => {
    const { success, measured } = await normalizeAudio({
      inputPath: recordingPath,
      outputPath: tmpPath,
      targetLufs,
      extraArgs: ['-ar', '48000', '-c:a', 'libopus', '-b:a', '128k'],
    });
    diagLog(`[cpu] normalize-recording DONE ${path.basename(recordingPath)} ${Date.now() - t0}ms`);
    if (success && fs.existsSync(tmpPath)) {
      try { fs.renameSync(tmpPath, recordingPath); } catch (e) { console.error(`[normalize] rename failed for ${recordingPath}: ${e.message}`); }
    } else {
      console.error(`[normalize] recording normalization failed for ${recordingPath}`);
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    diagLog(`[normalize] recording ${success ? (measured ? 'two-pass' : 'fallback') : 'FAILED'} (${targetLufs} LUFS): ${recordingPath}`);
  })();
}

async function resolveClipVideoUrl(clip, settings) {
  const base = `/api/clips/${encodeURIComponent(clip.id)}/video`;
  if (settings?.audioNormalizeEnabled === false) return base;

  // Compressed version applies audio normalization during video re-encode,
  // ensuring proper A/V sync (the separate normalizeHostClip path with -c:v copy
  // can introduce AAC encoder priming offset, causing audio to mute early).
  if (config.COMPRESSION_ENABLED && videoCompressor.isCachedAndValid(clip.id, clip.videoPath)) {
    return `${base}?quality=compressed`;
  }

  return base;
}

// Used only by normalizeFileInPlace (music/SFX loudness matching); speech (recordings, host
// clips, compressor) now goes through the shared measured two-pass normalizeAudio chain.
function buildLoudnessFilter(targetLufs) {
  return `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=false,alimiter=limit=0.95:attack=5:release=50`;
}

async function normalizeHostClip(clip, settings) {
  const targetLufs = settings?.audioTargetLufs ?? -20;
  const sanitized = clip.id.replace(/[/\\:*?"<>|]/g, '_');
  const outputPath = path.join(config.NORMALIZED_CACHE_DIR, `${sanitized}_l${targetLufs}.mp4`);
  const metaPath = path.join(config.NORMALIZED_CACHE_DIR, `${sanitized}_l${targetLufs}.meta.json`);

  try {
    if (fs.existsSync(metaPath) && fs.existsSync(outputPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      const currentMtime = fs.statSync(clip.videoPath).mtimeMs;
      if (meta.sourceMtime === currentMtime) {
        return { success: true, path: outputPath, cached: true };
      }
    }
  } catch {}

  try { fs.mkdirSync(config.NORMALIZED_CACHE_DIR, { recursive: true }); } catch {}

  const clipT0 = Date.now();
  diagLog(`[cpu] normalize-clip START ${clip.id}`);
  const { success, measured } = await normalizeAudio({
    inputPath: clip.videoPath,
    outputPath,
    targetLufs,
    // Downmix 5.1 sources (e.g. The Office packs) before loudnorm and AAC: keeping 6
    // channels at 64k starves each channel (~10k) and pushes true peak past 0 dBFS.
    // aformat's stereo|mono list downmixes >2ch to stereo while leaving mono alone.
    preFilter: 'aformat=channel_layouts=stereo|mono',
    extraArgs: ['-ar', '44100', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k'],
  });
  diagLog(`[cpu] normalize-clip DONE ${clip.id} ${Date.now() - clipT0}ms`);

  if (success && fs.existsSync(outputPath)) {
    try {
      fs.writeFileSync(metaPath, JSON.stringify({
        clipId: clip.id,
        sourcePath: clip.videoPath,
        sourceMtime: fs.statSync(clip.videoPath).mtimeMs,
        lufs: targetLufs,
        chain: measured ? 'two-pass' : 'dynamic-fallback',
        createdAt: new Date().toISOString(),
      }));
    } catch {}
    diagLog(`[normalize] clip ${measured ? 'two-pass' : 'fallback'} cache ${outputPath}`);
    return { success: true, path: outputPath, cached: false };
  }

  console.error(`[normalize] ffmpeg failed for ${clip.id}`);
  try { fs.unlinkSync(outputPath); } catch {}
  return { success: false };
}

function normalizeFileInPlace(filePath, targetLufs, tag, targetBitrateKbps) {
  return new Promise((resolve) => {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const outputName = base + '.mp3';
    const outputPath = path.join(dir, outputName);
    const tmpPath = path.join(dir, base + '.normalizing.mp3');
    const proc = spawn(config.FFMPEG_PATH, [
      '-y', '-i', filePath,
      '-vn',
      '-af', buildLoudnessFilter(targetLufs),
      '-ar', '44100',
      '-c:a', 'libmp3lame',
      '-b:a', `${targetBitrateKbps}k`,
      tmpPath,
    ], { windowsHide: true });

    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpPath)) {
        try {
          fs.renameSync(tmpPath, outputPath);
          if (path.basename(filePath) !== outputName) {
            try { fs.unlinkSync(filePath); } catch (e) {}
          }
          const stat = fs.statSync(outputPath);
          resolve({ success: true, size: stat.size, mtime: stat.mtimeMs, outputName });
          return;
        } catch (e) {
          console.error(`[${tag}] rename failed for ${outputPath}:`, e.message);
        }
      } else {
        console.error(`[${tag}] ffmpeg failed for ${filePath} (code ${code}):`, stderr.slice(-400));
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      resolve({ success: false });
    });

    proc.on('error', (err) => {
      console.error(`[${tag}] spawn error for ${filePath}:`, err.message);
      try { fs.unlinkSync(tmpPath); } catch {}
      resolve({ success: false });
    });
  });
}

function normalizeSfxFile(filePath, targetLufs) {
  return new Promise((resolve) => {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const outputName = base + '.mp3';
    const outputPath = path.join(dir, outputName);
    const tmpPath = path.join(dir, base + '.normalizing.mp3');
    const proc = spawn(config.FFMPEG_PATH, [
      '-y', '-i', filePath,
      '-vn',
      '-af', buildLoudnessFilter(targetLufs),
      '-ar', '44100',
      '-c:a', 'libmp3lame',
      '-b:a', '64k',
      tmpPath,
    ], { windowsHide: true });

    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpPath)) {
        try {
          fs.renameSync(tmpPath, outputPath);
          if (path.basename(filePath) !== outputName) {
            try { fs.unlinkSync(filePath); } catch (e) {}
          }
          resolve({ success: true, outputPath });
          return;
        } catch (e) {
          console.error('[normalizeSfxFile] rename failed for ' + outputPath + ':', e.message);
        }
      } else {
        console.error('[normalizeSfxFile] ffmpeg failed for ' + filePath + ' (code ' + code + '):', stderr.slice(-400));
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      resolve({ success: false, outputPath: filePath });
    });

    proc.on('error', (err) => {
      console.error('[normalizeSfxFile] spawn error for ' + filePath + ':', err.message);
      try { fs.unlinkSync(tmpPath); } catch {}
      resolve({ success: false, outputPath: filePath });
    });
  });
}

async function normalizeStockAudio({ dir, manifestFile, targetLufs, tag, targetBitrate }) {
  let manifest = { targetLufs: null, encodeVersion: null, files: {} };
  try {
    if (fs.existsSync(manifestFile)) {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
    }
  } catch {
    manifest = { targetLufs: null, encodeVersion: null, files: {} };
  }

  const expectedEncode = `mp3-${targetBitrate}k`;

  let files = [];
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    files = fs.readdirSync(dir);
  } catch (e) {
    console.warn(`[${tag}] Could not read directory:`, e.message);
    return;
  }

  const exts = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aac', '.webm', '.m4a', '.opus']);
  const toNormalize = [];
  for (const file of files) {
    if (file.includes('.normalizing')) continue;
    if (!exts.has(path.extname(file).toLowerCase())) continue;
    let stat;
    try {
      stat = fs.statSync(path.join(dir, file));
    } catch { continue; }
    if (!stat.isFile()) continue;
    const entry = manifest.files[file];
    if (!entry || entry.size !== stat.size || entry.mtime !== stat.mtimeMs || manifest.targetLufs !== targetLufs || manifest.encodeVersion !== expectedEncode) {
      toNormalize.push({ file, fullPath: path.join(dir, file) });
    }
  }

  if (toNormalize.length === 0) return;
  console.log(`[${tag}] Normalizing ${toNormalize.length} file(s) to ${targetLufs} LUFS (${expectedEncode})...`);
  let ok = 0;
  for (const item of toNormalize) {
    const result = await normalizeFileInPlace(item.fullPath, targetLufs, tag, targetBitrate);
    if (result.success) {
      manifest.files[result.outputName] = { size: result.size, mtime: result.mtime };
      if (result.outputName !== item.file) delete manifest.files[item.file];
      ok++;
    }
  }
  manifest.targetLufs = targetLufs;
  manifest.encodeVersion = expectedEncode;
  try {
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  } catch (e) {
    console.warn(`[${tag}] Could not write manifest:`, e.message);
  }
  console.log(`[${tag}] Done. Normalized ${ok}/${toNormalize.length}.`);
}

async function normalizeStockSoundEffects() {
  await normalizeStockAudio({
    dir: config.SOUND_EFFECTS_DIR,
    manifestFile: config.SFX_MANIFEST_FILE,
    targetLufs: config.SOUND_EFFECTS_TARGET_LUFS,
    targetBitrate: config.STOCK_AUDIO_TARGET_BITRATE,
    tag: 'sfx-normalize',
  });
}

async function normalizeStockMusic() {
  await normalizeStockAudio({
    dir: config.MUSIC_DIR,
    manifestFile: config.MUSIC_MANIFEST_FILE,
    targetLufs: config.MUSIC_TARGET_LUFS,
    targetBitrate: config.STOCK_AUDIO_TARGET_BITRATE,
    tag: 'music-normalize',
  });
}

async function normalizeStockAudioAssets() {
  try {
    await normalizeStockSoundEffects();
  } catch (e) {
    console.warn('[sfx-normalize] Startup normalization failed:', e.message);
  }
  try {
    await normalizeStockMusic();
  } catch (e) {
    console.warn('[music-normalize] Startup normalization failed:', e.message);
  }
}

async function awaitAudioProcessingForGame(roomCode) {
  const promises = pendingAudioProcessing.get(roomCode);
  if (promises && promises.length > 0) {
    pendingAudioProcessing.delete(roomCode);
    const results = await Promise.allSettled(promises);
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') {
        console.error(`[audio-normalize] Promise rejected:`, results[i].reason);
      }
    }
  }
}

function buildRecordingPayload(game) {
  const round = game.currentRoundData;
  if (!round) return { recordingUrls: {}, transcriptData: {}, subtitleSegments: {}, skippedPlayerIds: [] };
  const recordingUrls = {};
  const transcriptData = {};
  const subtitleSegments = {};
  const skippedPlayerIds = [];
  for (const a of round.assignments) {
    if (a.recordingPath) {
      recordingUrls[a.playerId] = `/recordings/${path.basename(a.recordingPath)}`;
    }
    transcriptData[a.playerId] = a.transcriptSegments || null;
    const clip = clipLibrary.getClipById(a.clipId);
    subtitleSegments[a.playerId] = clip ? getSubtitleSegments(clip) : [];
    if (a.skipped) skippedPlayerIds.push(a.playerId);
  }
  return { recordingUrls, transcriptData, subtitleSegments, skippedPlayerIds };
}

function buildPlaybackQueueData(game) {
  const round = game.currentRoundData;
  if (!round) return [];
  const normalizeEnabled = game.settings?.audioNormalizeEnabled !== false;
  const normalizeLufs = normalizeEnabled ? (game.settings?.audioTargetLufs ?? -20) : null;
  return round.playbackOrder.map(pid => {
    const a = round.assignments.find(x => x.playerId === pid);
    const clip = clipLibrary.getClipById(a?.clipId);
    const player = game.players.find(p => p.id === pid);
    const videoBase = a?.clipId ? `/api/clips/${encodeURIComponent(a.clipId)}/video` : '';
    return {
      playerId: pid,
      playerName: player?.name || 'Unknown',
      clipId: a?.clipId || '',
      clipName: clip?.name || a?.clipId || '',
      packName: clip ? (getClipPackName(clip)) : '',
      videoUrl: normalizeEnabled ? `${videoBase}?normalized=1&lufs=${normalizeLufs}` : videoBase,
      metaUrl: a?.clipId ? `/api/clips/${encodeURIComponent(a.clipId)}/meta` : '',
      recordingPath: a?.recordingPath ? `/recordings/${path.basename(a.recordingPath)}` : null,
      transcriptSegments: a?.transcriptSegments || null,
      subtitleSegments: getSubtitleSegments(clip),
      dubTimings: clip?.dubSegments.map(d => ({
        startMs: d.startMs,
        endMs: d.endMs,
        durationMs: d.durationMs,
      })) || [],
    };
  }).filter(item => !round.assignments.find(a => a.playerId === item.playerId)?.skipped);
}

function clearTokensForRoom(roomCode) {
  for (const [token, entry] of reconnectTokens) {
    if (entry.roomCode === roomCode) reconnectTokens.delete(token);
  }
}

function clearTokenForPlayer(playerId) {
  for (const [token, entry] of reconnectTokens) {
    if (entry.playerId === playerId) { reconnectTokens.delete(token); return; }
  }
}

// Drops every token bound to a membership. Used when a member is removed for
// good (left, kicked, or their disconnect grace period expired) so a stale
// token can't bind to a membership that no longer exists.
function clearTokensForMember(memberId) {
  for (const [token, entry] of reconnectTokens) {
    if (entry.playerId === memberId) reconnectTokens.delete(token);
  }
}

// Carries an audience member's recorded award SFX onto their new socket id so
// reconnecting doesn't let them re-record all three types.
function rekeyAudienceSfxProgress(roomCode, oldId, newId) {
  const progressMap = roomAudienceSfxProgress.get(roomCode);
  if (!progressMap || !progressMap.has(oldId)) return;
  progressMap.set(newId, progressMap.get(oldId));
  progressMap.delete(oldId);
}

function clearAudienceSfxProgress(roomCode, audienceId) {
  const progressMap = roomAudienceSfxProgress.get(roomCode);
  if (progressMap) progressMap.delete(audienceId);
}

// Full teardown of an audience membership: ballot, SFX progress, tokens, member.
// `round` is passed in rather than read from currentRoundData because the game
// may have advanced since the member went away. No-ops when the id no longer
// matches a live membership, so somebody who reconnected during the grace
// period keeps their seat, emoji and vote.
function reapAudienceMember(game, roomCode, memberId, round) {
  if (!game.audience.some(a => a.id === memberId)) return false;
  game.clearVote(memberId, round);
  clearAudienceSfxProgress(roomCode, memberId);
  clearTokensForMember(memberId);
  game.removeAudienceMember(memberId);
  return true;
}

// Replays whatever the audience member missed to a single socket. Shared by
// join-audience (mid-game join) and reconnect-audience (resume after a drop)
// so both land in the same place, including their vote if they already cast
// one — otherwise a reconnected voter sees a blank ballot and casts a second.
function sendAudiencePhaseData(socket, game, roomCode) {
  const round = game.currentRoundData;
  if (!round) return;

  if (game.state === STATES.VOTING) {
    const activeAssignments = round.assignments.filter(a => !a.skipped);
    const playbackOrder = round.playbackOrder ? round.playbackOrder.filter(pid => activeAssignments.some(a => a.playerId === pid)) : [];
    const myVote = round.votes.find(v => v.voterId === socket.id) || null;
    io.to(socket.id).emit('voting-open', {
      timer: game.settings.voteTimer,
      gameState: game.toPublic(),
      assignments: activeAssignments.map(a => {
        const p = game.players.find(x => x.id === a.playerId);
        return { playerId: a.playerId, playerName: p?.name || 'Unknown', clipId: a.clipId, transcriptText: a.transcriptSegments?.map(s => s.text).filter(Boolean).join(' ') || null };
      }),
      playbackOrder,
      myVote: myVote ? {
        bestPlayerId: myVote.bestPlayerId || null,
        bonusType: myVote.bonusType || null,
        bonusPlayerId: myVote.bonusPlayerId || null,
      } : null,
      voteSubmitted: round.voteSubmitted.has(socket.id),
    });
  } else if (game.state === STATES.RESULTS || game.state === STATES.GAME_OVER) {
    const results = round.results || game.calculateResults();
    io.to(socket.id).emit('round-results', { results, gameState: game.toPublic() });
  } else if (game.state === STATES.PLAYBACK) {
    io.to(socket.id).emit('playback-started', { gameState: game.toPublic() });
  } else if (game.state === STATES.DUB) {
    io.to(socket.id).emit('dub-phase', {
      timer: game.settings.recordTimer,
      gameState: game.toPublic(),
      waitingForHost: game.settings.sameVideoMode,
    });
    if (game.settings.audienceSfxEnabled) {
      const progress = getSfxProgress(roomCode, socket.id);
      io.to(socket.id).emit('audience-sfx-update', normalizeSfxProgress(progress));
    }
  }
}

// Replays the current phase to ONE socket that just (re)joined mid-game:
// reconnect-game and a uuid-gated adoption both need the same events a fresh
// participant would have received, minus everything they already have.
async function replayPhaseToSocket(socket, game, code) {
  const round = game.currentRoundData;
  if (!round) return;
  const playerAssignment = round.assignments.find(x => x.playerId === socket.id) || null;

  if (game.state === STATES.DUB) {
    if (playerAssignment && playerAssignment.submitted) {
      // Player already submitted — don't re-emit recording events
      io.to(socket.id).emit('recording-locked');
      io.to(socket.id).emit('playback-started', { gameState: game.toPublic() });
    } else if (playerAssignment) {
      if (game.settings.sameVideoMode) {
        const clip = clipLibrary.getClipById(playerAssignment.clipId);
        if (clip) {
          await clipLibrary.ensureClamped(clip);
          const hostVideoAssigned = hostVideoAssignedRounds.get(code) || new Set();
          const dubStarted = hostDubStartedRounds.get(code)?.has(game.currentRound) === true;
          if (hostVideoAssigned.has(game.currentRound)) {
            io.to(socket.id).emit('same-video-phase', {
              dubTimings: clip.dubSegments.map(d => ({
                startMs: d.startMs, endMs: d.endMs, durationMs: d.durationMs,
              })),
              subtitleSegments: getSubtitleSegments(clip),
              totalDubMs: clip.totalDubMs,
              round: game.currentRound,
              clipName: clip.name,
              packName: getClipPackName(clip),
              dubStarted,
            });
          }
        }
      } else {
        const clip = clipLibrary.getClipById(playerAssignment.clipId);
        if (clip) {
          await clipLibrary.ensureClamped(clip);
          const subtitleSegments = getSubtitleSegments(clip);
          io.to(socket.id).emit('clip-assigned', {
            round: game.currentRound,
            clipId: clip.id,
            name: clip.name,
            packName: getClipPackName(clip),
            subtitleSegments,
            dubTimings: clip.dubSegments.map(d => ({
              startMs: d.startMs, endMs: d.endMs, durationMs: d.durationMs,
            })),
            videoUrl: `/api/clips/${encodeURIComponent(clip.id)}/video`,
            srtUrl: `/api/clips/${encodeURIComponent(clip.id)}/srt`,
            metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
            totalDubMs: clip.totalDubMs,
          });
        }
      }
      io.to(socket.id).emit('dub-phase', {
        timer: game.settings.recordTimer,
        gameState: game.toPublic(),
        waitingForHost: game.settings.sameVideoMode ? !(hostDubStartedRounds.get(code)?.has(game.currentRound)) : false,
      });
    }
  } else if (game.state === STATES.VOTING) {
    const activeAssignments = round.assignments.filter(a => !a.skipped && game.players.some(p => p.id === a.playerId));
    const playbackOrder = round.playbackOrder ? round.playbackOrder.filter(pid => activeAssignments.some(a => a.playerId === pid)) : [];
    const myVote = round.votes.find(v => v.voterId === socket.id) || null;
    io.to(socket.id).emit('voting-open', {
      timer: game.settings.voteTimer,
      gameState: game.toPublic(),
      assignments: activeAssignments.map(a => {
        const p = game.players.find(x => x.id === a.playerId);
        return { playerId: a.playerId, playerName: p.name, clipId: a.clipId, transcriptText: a.transcriptSegments?.map(s => s.text).filter(Boolean).join(' ') || null };
      }),
      playbackOrder,
      myVote: myVote ? {
        bestPlayerId: myVote.bestPlayerId || null,
        bonusType: myVote.bonusType || null,
        bonusPlayerId: myVote.bonusPlayerId || null,
      } : null,
      voteSubmitted: round.voteSubmitted.has(socket.id),
    });
  } else if (game.state === STATES.PLAYBACK) {
    io.to(socket.id).emit('playback-started', { gameState: game.toPublic() });
  } else if (game.state === STATES.RESULTS || game.state === STATES.GAME_OVER) {
    const results = round.results || game.calculateResults();
    io.to(socket.id).emit('round-results', { results, gameState: game.toPublic() });
  }
}

// Seats are kept for DISCONNECT_GRACE_MS (defined next to the Socket.IO
// setup) before being reaped.

const GRACE_TIMER_SECONDS = 10;

function setupDubPhaseTimer(roomCode, game, overrideDuration) {
  clearGameTimers(roomCode);
  delete game._graceStartTime;
  game._phaseStartTime = Date.now();
  const duration = overrideDuration || game.settings.recordTimer;
  if (duration > 0) {
    const timers = gameTimers.get(roomCode) || {};
    timers.dubTimeout = setTimeout(() => {
      onDubTimerExpiry(roomCode);
    }, duration * 1000);
    gameTimers.set(roomCode, timers);
  }
}

function onDubTimerExpiry(roomCode) {
  const g = games.get(roomCode);
  if (!g || g.state !== STATES.DUB) return;
  const r = g.currentRoundData;
  if (!r) return;

  // Skip players who never started recording. Disconnected players are left
  // open so they can still record if they return before transition; anyone
  // still absent is skipped in transitionDubToPlayback.
  for (const a of r.assignments) {
    const player = g.players.find(p => p.id === a.playerId);
    if (!player) { g.skipRecording(a.playerId); continue; }
    if (!a.submitted && !a.recordingStarted && !a.recordingReady && player.connected) {
      g.skipRecording(a.playerId);
    }
  }

  // Emit submit-pending-recording to recording-ready players
  const readyIds = g.recordingReadyPlayers();
  if (readyIds.length > 0) {
    for (const pid of readyIds) {
      io.to(pid).emit('submit-pending-recording');
    }
  }

  // Check if all submitted now
  if (g.allRecordingsSubmitted()) {
    transitionDubToPlayback(roomCode);
    return;
  }

  // Set grace timer for recording-started and recording-ready players
  g._graceStartTime = Date.now();
  const timers = gameTimers.get(roomCode) || {};
  timers.graceTimeout = setTimeout(() => {
    const g2 = games.get(roomCode);
    if (!g2 || g2.state !== STATES.DUB) return;
    const r2 = g2.currentRoundData;
    if (!r2) return;
    delete g2._graceStartTime;
    // Skip any remaining unsubmitted players
    for (const a of r2.assignments) {
      if (!a.submitted) g2.skipRecording(a.playerId);
    }
    transitionDubToPlayback(roomCode);
    gameTimers.delete(roomCode);
  }, GRACE_TIMER_SECONDS * 1000);
  gameTimers.set(roomCode, timers);
}

function transitionDubToPlayback(roomCode) {
  const g = games.get(roomCode);
  if (!g || g.state !== STATES.DUB) return;
  clearGameTimers(roomCode);
  delete g._graceStartTime;

  // Skip any unsubmitted assignments for players who are no longer in the game
  // or disconnected, so their clip never plays without a recording this round
  const roundData = g.currentRoundData;
  if (roundData) {
    for (const a of roundData.assignments) {
      if (a.submitted) continue;
      const p = g.players.find(x => x.id === a.playerId);
      if (!p || !p.connected) g.skipRecording(a.playerId);
    }
  }

  g.setState(STATES.PLAYBACK);
  io.to(roomCode).emit('recording-locked');

  // Pre-generate thumbnails for this round's clips (fire-and-forget)
  const round = g.currentRoundData;
  if (round) {
    const seen = new Set();
    for (const a of round.assignments) {
      if (!seen.has(a.clipId)) {
        seen.add(a.clipId);
        clipLibrary.generateThumbnail(a.clipId, config.THUMBNAIL_CACHE_DIR);
      }
    }
  }

  Promise.all([
    awaitTranscriptionsForGame(roomCode),
    awaitAudioProcessingForGame(roomCode),
  ]).then(() => {
    const payload = buildRecordingPayload(g);
    io.to(g.hostId).emit('all-recordings-ready', {
      gameState: g.toPublic(),
      ...payload,
    });
  });
}

function getRoundFailures(roomCode, roundNum) {
  const all = roundCompressionFailures.get(roomCode);
  if (!all) return [];
  return all.filter(f => f.round === roundNum);
}

function checkAndEmitCompressionFailures(roomCode, game, roundNum) {
  const failures = getRoundFailures(roomCode, roundNum);
  if (failures.length === 0) return false;

  // Never emit during playback or voting — defer to results
  if (game.state === STATES.PLAYBACK || game.state === STATES.VOTING) return false;

  io.to(game.hostId).emit('compression:failed', {
    round: roundNum,
    failed: failures.map(f => ({ clipId: f.clipId, error: f.error })),
  });
  return true;
}

function collectAllRoundClips(roundAssignments) {
  const allRoundClips = [];
  const usedClipsThisGame = new Set();
  for (const assignments of roundAssignments) {
    const roundClips = [];
    for (const a of assignments) {
      const clip = clipLibrary.getClipById(a.clipId);
      if (!clip) continue;
      if (!usedClipsThisGame.has(a.clipId)) {
        usedClipsThisGame.add(a.clipId);
        roundClips.push(clip);
      }
    }
    allRoundClips.push(roundClips);
  }
  return allRoundClips;
}

function findReplacementClip(failedClipId, game) {
  const failedClip = clipLibrary.getClipById(failedClipId);
  if (!failedClip) return null;

  const avoidHistory = game.settings.avoidClipRepetition !== false;
  const available = c => !game.usedClipIds.has(c.id) && c.id !== failedClipId;

  // Prefer a never-played replacement; fall back to an already-played one so a
  // compression failure never silently skips a player just because the unplayed
  // pool is exhausted. game.usedClipIds is still never relaxed, so the
  // replacement can not be a clip already used earlier in this game.
  const tries = avoidHistory
    ? [
        () => clipLibrary.getClipsFromPacks([failedClip.packId]).filter(c => available(c) && !clipPlayHistory.has(c.id)),
        () => clipLibrary.clips.filter(c => available(c) && !clipPlayHistory.has(c.id)),
        () => clipLibrary.getClipsFromPacks([failedClip.packId]).filter(available),
        () => clipLibrary.clips.filter(available),
      ]
    : [
        () => clipLibrary.getClipsFromPacks([failedClip.packId]).filter(available),
        () => clipLibrary.clips.filter(available),
      ];

  for (const build of tries) {
    const pool = build();
    if (pool.length > 0) {
      return pool[Math.floor(Math.random() * pool.length)];
    }
  }

  return null;
}

const MAX_REPLACEMENT_ATTEMPTS = 3;

async function replaceFailedClips(roomCode, game, roundNum, failedResults, flow) {
  const round = game.rounds[roundNum - 1];
  if (!round) return failedResults;
  if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return failedResults;

  const allResults = [];

  for (const failed of failedResults) {
    if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return allResults;
    let lastError = failed.error;
    let replaced = false;

    // Find the assignment before any clip ID changes
    const assignment = round.assignments.find(a => a.clipId === failed.clipId);

    for (let attempt = 0; attempt < MAX_REPLACEMENT_ATTEMPTS; attempt++) {
      if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return allResults;
      const replacement = findReplacementClip(failed.clipId, game);
      if (!replacement) break;

      if (clipPlayHistory.has(replacement.id)) {
        console.log(`[COMPRESS] Recycled (already-played) replacement for ${failed.clipId} → ${replacement.id}`);
      }
      console.log(`[COMPRESS] Replacing ${failed.clipId} with ${replacement.id} (attempt ${attempt + 1})`);

      // Update game state: swap clip in assignment
      if (assignment) {
        game.usedClipIds.delete(assignment.clipId);
        assignment.clipId = replacement.id;
        game.usedClipIds.add(replacement.id);
        clipPlayHistory.addClipIds([replacement.id]);
      }

      // Clear old failure from tracking
      const failures = roundCompressionFailures.get(roomCode);
      if (failures) {
        const idx = failures.findIndex(f => f.clipId === failed.clipId && f.round === roundNum);
        if (idx !== -1) failures.splice(idx, 1);
      }

      // Compress the replacement
      try {
        const result = await videoCompressor.queueCompression(replacement, roundNum - 1);
        if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return allResults;
        if (result.success) {
          allResults.push(result);
          replaced = true;
          break;
        }
        lastError = result.error;
      } catch (err) {
        lastError = err.message;
      }
    }

    if (!replaced) {
      // Skip the player for this assignment
      if (assignment) {
        game.skipRecording(assignment.playerId);
      }
      allResults.push({ success: false, clipId: failed.clipId, error: lastError });
    }
  }

  return allResults;
}

async function emitClipAssigned(roomCode, game, flow) {
  const round = game.currentRoundData;
  if (!round) return;
  for (const a of round.assignments) {
    if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return;
    const clip = clipLibrary.getClipById(a.clipId);
    if (!clip) continue;
    await clipLibrary.ensureClamped(clip);
    if (flow !== undefined && !isRoomFlowCurrent(roomCode, flow)) return;
    const subtitleSegments = getSubtitleSegments(clip);
    io.to(a.playerId).emit('clip-assigned', {
      round: game.currentRound,
      clipId: clip.id,
      name: clip.name,
      packName: getClipPackName(clip),
      subtitleSegments,
      dubTimings: clip.dubSegments.map(d => ({
        startMs: d.startMs,
        endMs: d.endMs,
        durationMs: d.durationMs,
      })),
      videoUrl: `/api/clips/${encodeURIComponent(clip.id)}/video`,
      srtUrl: `/api/clips/${encodeURIComponent(clip.id)}/srt`,
      metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
      totalDubMs: clip.totalDubMs,
    });
  }
}

// ── API Routes ──────────────────────────────────────────────

app.get('/', (req, res) => {
  res.redirect('/player');
});

app.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

app.get('/api/music', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(scanMusicCatalog());
});

// Which whisper models are actually installed. The host dashboard offers only
// these, so a saved model setting can never point at a file that isn't there.
app.get('/api/transcribe-models', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const modelsDir = config.WHISPER_MODELS_DIR || null;
    res.json({
      modelsDir,
      // `null` (not `[]`) when no models dir is configured at all — e.g. plain
      // `node server.js`, where nothing applies the Electron settings. The client
      // then leaves the static option list alone instead of disabling a feature
      // it simply can't inspect.
      available: modelsDir ? listAvailableModels(modelsDir) : null,
      all: MODEL_PREFERENCE,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A game's public name doubles as its join key: players may type either the room
// code or the public name. Case-insensitive, trimmed, oldest listing wins on a
// collision (only reachable if two public games ever share a name).
function normalizePublicName(name) {
  return String(name || '').trim().toLowerCase();
}

function findPublicGameByName(name) {
  const needle = normalizePublicName(name);
  if (!needle) return null;
  let match = null;
  for (const entry of publicGames.values()) {
    if (normalizePublicName(entry.hostName) !== needle) continue;
    if (!match || entry.createdAt < match.createdAt) match = entry;
  }
  return match;
}

function isPublicNameTaken(name, exceptRoomCode) {
  const entry = findPublicGameByName(name);
  if (!entry) return false;
  if (exceptRoomCode instanceof Set) return !exceptRoomCode.has(entry.roomCode);
  return entry.roomCode !== exceptRoomCode;
}

app.get('/api/public-games', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const list = [];
  for (const [roomCode, entry] of publicGames) {
    const game = games.get(roomCode);
    if (!game) { publicGames.delete(roomCode); continue; }
    const isLobby = game.state === STATES.LOBBY;
    const connectedPlayers = game.players.filter(p => p.connected).length;
    const connectedAudience = game.audience.filter(a => a.connected).length;
    list.push({
      roomCode: entry.roomCode,
      hostName: entry.hostName,
      state: game.state,
      lobby: isLobby,
      playerCount: connectedPlayers,
      audienceCount: connectedAudience,
      createdAt: entry.createdAt,
    });
  }
  res.json(list);
});

app.get('/api/check-room', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const input = String(req.query.code || '').trim();
  // Room code first, then the public name as a join key.
  const direct = games.get(input.toUpperCase());
  const entry = direct ? publicGames.get(direct.roomCode) : findPublicGameByName(input);
  const game = direct || (entry ? games.get(entry.roomCode) : null);
  if (!game) return res.json({ valid: false, reason: "not_found" });

  // Future capacity check
  const maxPlayers = game.settings?.maxPlayers || 0; // 0 = unlimited
  const currentPlayers = game.players?.length || 0;
  if (maxPlayers > 0 && currentPlayers >= maxPlayers) {
    return res.json({ valid: false, reason: "full" });
  }

  res.json({
    valid: true,
    game: "dub",
    audience: true,
    roomCode: game.roomCode,
    gameName: entry?.hostName || null,
  });
});

// Host-only data (the persistent played-clip history). Registered on hostApp so
// it is unreachable through the tunnel — the host dashboard fetches it from the
// host origin, where hostProxy would otherwise forward it to the player origin.
hostApp.get('/api/clip-history', (req, res) => {
  res.json({ clips: clipPlayHistory.getAll(), updatedAt: Date.now() });
});

app.get('/api/clips/catalog', (req, res) => {
  const installedMap = new Map(clipLibrary.packs.map(p => [p.id, p]));
  const seenIds = new Set();
  const packs = [];

  // 1. Iterate workshop name cache
  for (const [id, entry] of workshopNameCache) {
    if (id === '_lastFetch') continue;
    const compoundId = `ws:${id}`;
    seenIds.add(compoundId);
    const name = typeof entry === 'string' ? entry : entry.name;
    const creator = typeof entry === 'object' ? (entry.creator || null) : null;
    const libPack = installedMap.get(compoundId);
    const workshopPath = config.WTD_WS_PATH;
    const folderExists = workshopPath && fs.existsSync(path.join(workshopPath, id));

    if (libPack && folderExists) {
      packs.push({
        id: compoundId, name: name || compoundId, creator, source: 'workshop', installed: true,
        clipCount: libPack.clips.length,
        previewUrl: libPack.previewPath ? `/api/packs/${encodeURIComponent(compoundId)}/preview` : null,
      });
    } else if (libPack && !folderExists) {
      clipLibrary.removePack(compoundId);
      packs.push({ id: compoundId, name: name || compoundId, creator, source: 'workshop', installed: false });
    } else if (!libPack && folderExists) {
      const packDir = path.join(workshopPath, id);
      let clipCount = 0;
      try { clipCount = fs.readdirSync(path.join(packDir, 'videoclips')).filter(f => f.toLowerCase().endsWith('.mp4')).length; } catch {}
      let previewUrl = null;
      for (const pn of ['preview.jpg', 'preview.png', 'thumbnail.jpg', 'thumbnail.png']) {
        if (fs.existsSync(path.join(packDir, pn))) { previewUrl = `/api/packs/${encodeURIComponent(compoundId)}/preview`; break; }
      }
      packs.push({ id: compoundId, name: name || compoundId, creator, source: 'workshop', installed: true, clipCount, previewUrl });
    } else {
      packs.push({ id: compoundId, name: name || compoundId, creator, source: 'workshop', installed: false });
    }
  }

  // 2. Scan workshop directory for packs not in name cache (new subscriptions)
  try {
    if (config.WTD_WS_PATH) {
      const dirs = fs.readdirSync(config.WTD_WS_PATH, { withFileTypes: true }).filter(d => d.isDirectory());
      for (const dir of dirs) {
        const compoundId = `ws:${dir.name}`;
        if (seenIds.has(compoundId)) continue;
        seenIds.add(compoundId);
        const libPack = installedMap.get(compoundId);
        const packDir = path.join(config.WTD_WS_PATH, dir.name);
        let clipCount = 0;
        let previewUrl = null;
        if (libPack) {
          clipCount = libPack.clips.length;
          previewUrl = libPack.previewPath ? `/api/packs/${encodeURIComponent(compoundId)}/preview` : null;
        } else {
          try { clipCount = fs.readdirSync(path.join(packDir, 'videoclips')).filter(f => f.toLowerCase().endsWith('.mp4')).length; } catch {}
          for (const pn of ['preview.jpg', 'preview.png', 'thumbnail.jpg', 'thumbnail.png']) {
            if (fs.existsSync(path.join(packDir, pn))) { previewUrl = `/api/packs/${encodeURIComponent(compoundId)}/preview`; break; }
          }
        }
        if (!getWorkshopName(dir.name) && /^\d+$/.test(dir.name)) queueMissingWorkshopNames();
        packs.push({ id: compoundId, name: dir.name, creator: null, source: 'workshop', installed: true, clipCount, previewUrl });
      }
    }
  } catch {}

  // 3. Add base game and custom packs from ClipLibrary
  for (const p of clipLibrary.packs) {
    if (seenIds.has(p.id)) continue;
    seenIds.add(p.id);
    packs.push({
      id: p.id,
      name: getPackName(p),
      creator: null,
      source: p.source || 'custom',
      installed: true,
      clipCount: p.clips.length,
      previewUrl: p.previewPath ? `/api/packs/${encodeURIComponent(p.id)}/preview` : null,
    });
  }

  packs.sort((a, b) => a.name.localeCompare(b.name));
  res.json(packs);
});

app.get('/api/pack-installed/:workshopId', (req, res) => {
  const rawId = req.params.workshopId;
  const numericId = rawId.startsWith('ws:') ? rawId.slice(3) : rawId;
  // No workshop folder configured (no Steam install / no path picked) means no
  // pack can be installed through Steam.
  if (!config.WTD_WS_PATH) return res.json({ installed: false, ready: false });
  const packDir = path.join(config.WTD_WS_PATH, numericId);
  const folderExists = fs.existsSync(packDir);
  let ready = false;
  if (folderExists) {
    const videoDir = path.join(packDir, 'videoclips');
    try {
      const files = fs.readdirSync(videoDir);
      ready = files.some(f => f.toLowerCase().endsWith('.mp4'));
    } catch {}
  }
  res.json({ installed: !!folderExists, ready });
});

app.get('/api/packs/:id/preview', async (req, res) => {
  const pack = clipLibrary.packs.find(p => p.id === decodeURIComponent(req.params.id));
  if (!pack || !pack.previewPath) return res.status(404).json({ error: 'Not found' });

  if (req.query.raw === '1') {
    res.set('Cache-Control', 'public, max-age=86400');
    return res.sendFile(pack.previewPath);
  }

  try {
    const sharp = require('sharp');
    const buffer = await sharp(pack.previewPath)
      .resize({ width: 640, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/webp');
    res.send(buffer);
  } catch {
    res.sendFile(pack.previewPath);
  }
});

// Background worker to fetch missing workshop names
let workshopFetchQueue = [];
let workshopWorkerRunning = false;

function queueMissingWorkshopNames() {
  for (const p of clipLibrary.packs) {
    if (p.source !== 'workshop') continue;
    const numericId = p.id.startsWith('ws:') ? p.id.slice(3) : p.id;
    if (!getWorkshopName(numericId) && /^\d+$/.test(numericId)) {
      workshopFetchQueue.push(p.id);
    }
  }
  if (!workshopWorkerRunning) {
    workshopWorkerRunning = true;
    runWorkshopWorker();
  }
}

async function runWorkshopWorker() {
  while (workshopFetchQueue.length > 0) {
    const workshopId = workshopFetchQueue.shift();
    const result = await fetchWorkshopName(workshopId);
    
    // Handle rate limiting - pause worker and re-queue
    if (result?.status === 'RATE_LIMITED') {
      workshopFetchQueue.unshift(workshopId);
      const waitMs = result.retryAfter || 120000;
      console.log(`[Steam] Rate limited, pausing worker for ${waitMs}ms`);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }
    
    // Broadcast update to all connected clients if name was resolved
    if (result && result !== workshopId) {
      io.emit('workshop-name-updated', { id: workshopId, name: result, creator: getWorkshopCreator(workshopId) });
    }
    await new Promise(r => setTimeout(r, 1000)); // polite delay
  }
  workshopWorkerRunning = false;
}

app.get('/api/clips', (req, res) => {
  const packIds = req.query.packs ? req.query.packs.split(',') : null;
  const minDub = parseInt(req.query.minDub, 10) || config.DUB_MIN_DURATION_MS;
  const clips = clipLibrary.getFilteredClips(packIds, minDub);

  res.json(clips.map(c => ({
    id: c.id,
    name: c.name,
    packId: c.packId,
    durationMs: c.durationMs,
    totalDubMs: c.totalDubMs,
    dubCount: c.dubCount,
    hasDub: c.hasDub,
    thumbnailUrl: `/api/clips/${encodeURIComponent(c.id)}/thumbnail`,
    videoUrl: `/api/clips/${encodeURIComponent(c.id)}/video`,
    srtUrl: `/api/clips/${encodeURIComponent(c.id)}/srt`,
    metaUrl: `/api/clips/${encodeURIComponent(c.id)}/meta`,
    dubTimings: c.dubSegments.map(d => ({
      startMs: d.startMs,
      endMs: d.endMs,
      durationMs: d.durationMs,
    })),
  })));
});

app.post('/api/clips/rescan', rateLimit('rescan', 5), async (req, res) => {
  const libInfo = await clipLibrary.scan();
  clipLibrary.clampDubTimings()
    .then(() => clipLibrary.savePackIndex())
    .catch(err => console.error('[CLIPLIB] clampDubTimings failed:', err));
  console.log(`[Rescan] ${libInfo.totalPacks} packs, ${libInfo.totalClips} clips`);
  res.json({ success: true, ...libInfo });
});

app.get('/api/clips/:id/video', async (req, res) => {
  const clip = clipLibrary.getClipById(decodeURIComponent(req.params.id));
  if (!clip) return res.status(404).json({ error: 'Clip not found' });

  const quality = req.query.quality;

  if (quality === 'compressed' && config.COMPRESSION_ENABLED) {
    const cached = videoCompressor.getCachedInfo(clip.id, clip.videoPath);

    if (cached) {
      if (cached.status === 'not-beneficial') {
        res.setHeader('X-Compression', 'original-not-beneficial');
        return res.sendFile(clip.videoPath);
      }
      if (cached.compressedSize < cached.originalSize) {
        if (fs.existsSync(cached.path)) {
          res.setHeader('X-Compression', 'compressed');
          res.setHeader('X-Original-Size', cached.originalSize);
          res.setHeader('X-Compressed-Size', cached.compressedSize);
          return res.sendFile(cached.path);
        }
      }
    }

    // No valid cache — trigger async compression (dedup'd internally)
    videoCompressor.recompress(clip).catch(err => {
      console.warn(`[COMPRESS] Re-compression triggered from video endpoint failed for ${clip.id}:`, err.message);
    });

    res.setHeader('X-Compression', 'not-ready');
    res.setHeader('Retry-After', '3');
    return res.status(202).json({ error: 'Compressed version not ready, retry after 3 seconds' });
  }

  if (req.query.normalized === '1') {
    const lufs = parseFloat(req.query.lufs) || -20;
    const sanitized = clip.id.replace(/[/\\:*?"<>|]/g, '_');
    const normalizedPath = path.join(config.NORMALIZED_CACHE_DIR, `${sanitized}_l${lufs}.mp4`);
    const metaPath = path.join(config.NORMALIZED_CACHE_DIR, `${sanitized}_l${lufs}.meta.json`);
    if (fs.existsSync(metaPath) && fs.existsSync(normalizedPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        if (meta.sourceMtime === fs.statSync(clip.videoPath).mtimeMs) {
          res.setHeader('X-Normalization', 'normalized');
          return res.sendFile(normalizedPath);
        }
      } catch {}
    }
    try {
      const result = await normalizeHostClip(clip, { audioTargetLufs: lufs });
      if (result.success && fs.existsSync(normalizedPath)) {
        res.setHeader('X-Normalization', 'normalized');
        return res.sendFile(normalizedPath);
      }
    } catch (e) {
      console.error(`[normalize] Lazy normalization error for ${clip.id}:`, e.message);
    }
    console.warn(`[normalize] Lazy normalization failed for ${clip.id}, serving original`);
    res.setHeader('X-Normalization', 'fallback');
    return res.sendFile(clip.videoPath);
  }

  res.setHeader('X-Compression', 'original');
  res.sendFile(clip.videoPath);
});

app.get('/api/clips/:id/thumbnail', async (req, res) => {
  const clip = clipLibrary.getClipById(decodeURIComponent(req.params.id));
  if (!clip) return res.status(404).json({ error: 'Not found' });

  if (!clip.thumbnailPath) {
    const generated = await clipLibrary.generateThumbnail(clip.id, config.THUMBNAIL_CACHE_DIR);
    if (!generated) return res.status(404).json({ error: 'Not found' });
  }

  if (req.query.raw === '1') {
    res.set('Cache-Control', 'public, max-age=86400');
    return res.sendFile(clip.thumbnailPath);
  }

  try {
    const sharp = require('sharp');
    const buffer = await sharp(clip.thumbnailPath)
      .resize({ width: 640, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/webp');
    res.send(buffer);
  } catch {
    res.sendFile(clip.thumbnailPath);
  }
});

app.get('/api/clips/:id/srt', (req, res) => {
  const clip = clipLibrary.getClipById(decodeURIComponent(req.params.id));
  if (!clip) return res.status(404).json({ error: 'Clip not found' });
  const content = fs.readFileSync(clip.srtPath, 'utf-8');
  res.type('text/plain').send(content);
});

app.get('/api/clips/:id/meta', (req, res) => {
  const clip = clipLibrary.getClipById(decodeURIComponent(req.params.id));
  if (!clip) return res.status(404).json({ error: 'Clip not found' });
  const { meta } = videoCompressor._getCachePaths(clip.id);
  if (!fs.existsSync(meta)) return res.status(404).json({ error: 'Meta not found' });
  const metaData = JSON.parse(fs.readFileSync(meta, 'utf-8'));
  res.json(metaData);
});

// Audio recording upload
const upload = multer({
  dest: config.RECORDINGS_DIR,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['audio/webm', 'audio/wav', 'audio/mp4', 'audio/ogg', 'video/webm'];
    if (allowed.includes(file.mimetype)) return cb(null, true);
    cb(new Error('Invalid file type'));
  },
});

// An upload can arrive with junk in front of its container header. Older clients kept
// ONE shared chunk list for every MediaRecorder, so the final chunk of a stopped take
// (delivered asynchronously, and carrying no header) could land at the front of the
// next take's blob. ffmpeg probes by content at byte 0, so such a file is unreadable:
// the upload used to be rejected and the whole dub was lost. Cutting the leading bytes
// back to the real header recovers the audio. The cut file is ffprobe-verified before
// it is accepted, so a wrong offset can never be handed to ffmpeg, and an upload with
// no header anywhere is rejected up front instead of being stored broken (which used
// to surface much later, as a silent normalization failure that broke playback/export).
const CONTAINER_HEADER_SCAN_BYTES = 64 * 1024;
const CONTAINER_HEADER_MAGICS = [
  [0x1a, 0x45, 0xdf, 0xa3], // EBML — WebM / Matroska
  [0x4f, 0x67, 0x67, 0x53], // OggS
  [0x52, 0x49, 0x46, 0x46], // RIFF — WAV
];

function findContainerHeaderOffset(buf) {
  const limit = Math.min(buf.length - 4, CONTAINER_HEADER_SCAN_BYTES);
  for (let i = 0; i <= limit; i++) {
    if (CONTAINER_HEADER_MAGICS.some((m) => m.every((b, k) => buf[i + k] === b))) return i;
    // ISO-BMFF (MP4/M4A): 4-byte box size, then the 'ftyp' type
    if (buf[i + 4] === 0x66 && buf[i + 5] === 0x74 && buf[i + 6] === 0x79 && buf[i + 7] === 0x70) return i;
  }
  return -1;
}

function probeHasAudioStream(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(videoCompressor._getFFprobePath(), [
      '-v', 'error',
      '-show_entries', 'stream=codec_type',
      '-of', 'csv=p=0',
      filePath,
    ], { windowsHide: true });
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.on('close', (code) => resolve(code === 0 && stdout.includes('audio')));
    proc.on('error', () => resolve(false));
  });
}

// Which file should be handed to ffmpeg, and whether it had to be repaired:
//   { inputPath, headerOffset, usable }
// inputPath differs from the uploaded path only when a cut was needed; callers own
// unlinking it. headerOffset is -1 when no container header could be found at all.
async function prepareUploadedAudio(filePath) {
  const size = fs.statSync(filePath).size;
  const head = Buffer.alloc(Math.min(CONTAINER_HEADER_SCAN_BYTES, size));
  const headFd = fs.openSync(filePath, 'r');
  try { fs.readSync(headFd, head, 0, head.length, 0); } finally { fs.closeSync(headFd); }

  const offset = findContainerHeaderOffset(head);
  if (offset === 0) return { inputPath: filePath, headerOffset: 0, usable: true };
  if (offset < 0) return { inputPath: filePath, headerOffset: -1, usable: false };

  const recoveredPath = filePath + '.recovered.webm';
  try {
    const tail = Buffer.alloc(size - offset);
    const tailFd = fs.openSync(filePath, 'r');
    try { fs.readSync(tailFd, tail, 0, tail.length, offset); } finally { fs.closeSync(tailFd); }
    fs.writeFileSync(recoveredPath, tail);
  } catch (e) {
    diagError('[upload] failed to cut recovered container header: ' + e.message);
    return { inputPath: filePath, headerOffset: -1, usable: false };
  }

  if (!(await probeHasAudioStream(recoveredPath))) {
    try { fs.unlinkSync(recoveredPath); } catch {}
    return { inputPath: filePath, headerOffset: -1, usable: false };
  }
  diagLog(`[upload] recovered recording by dropping ${offset} leading byte(s): ${path.basename(filePath)}`);
  return { inputPath: recoveredPath, headerOffset: offset, usable: true };
}

function preserveFailedUpload(filePath, stderr) {
  try { fs.copyFileSync(filePath, filePath + '.failed'); } catch (e) { diagError('[upload-recording] failed to preserve input copy: ' + e.message); }
  if (stderr === undefined) return;
  try { fs.writeFileSync(filePath + '.failed.stderr.txt', stderr); } catch (e) { diagError('[upload-recording] failed to write stderr sidecar: ' + e.message); }
}

app.post('/api/upload-recording', rateLimit('upload-recording', 8), upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const oldPath = req.file.path;
  const trimOffsetMs = parseFloat(req.body.trimOffsetMs) || 0;
  const dubMs = parseFloat(req.body.dubMs) || 5000;

  const prepared = await prepareUploadedAudio(oldPath);
  const inputPath = prepared.inputPath;
  const dropInput = () => { if (inputPath !== oldPath) { try { fs.unlinkSync(inputPath); } catch {} } };

  if (!prepared.usable) {
    preserveFailedUpload(oldPath);
    diagError(`[upload-recording] unreadable recording discarded file=${req.file.filename} size=${req.file.size} mime=${req.file.mimetype} (no container header)`);
    try { fs.unlinkSync(oldPath); } catch {}
    return res.status(400).json({ error: 'Recording was not readable audio' });
  }

  if (trimOffsetMs > 0) {
    diagLog(`[upload-recording] trim input file=${req.file.filename} size=${req.file.size} mime=${req.file.mimetype} trimOffsetMs=${trimOffsetMs} dubMs=${dubMs}`);
    const tmpPath = oldPath + '.trimmed.webm';
    const proc = spawn(config.FFMPEG_PATH, [
      '-i', inputPath,
      '-af', `atrim=start=${trimOffsetMs / 1000}:duration=${dubMs / 1000},asetpts=PTS-STARTPTS`,
      '-c:a', 'libopus', '-b:a', '128k',
      '-y', tmpPath,
    ], { windowsHide: true });

    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(oldPath); } catch {}
        dropInput();
        const newPath = oldPath + '.webm';
        try { fs.renameSync(tmpPath, newPath); } catch {}
        res.json({ path: newPath, filename: req.file.filename + '.webm' });
      } else {
        preserveFailedUpload(oldPath, stderr);
        diagError(`[upload-recording] trim FAILED code=${code} file=${req.file.filename} size=${req.file.size} stderr=${stderr.slice(-800)}`);
        try { fs.unlinkSync(oldPath); } catch {}
        dropInput();
        try { fs.unlinkSync(tmpPath); } catch {}
        res.status(500).json({ error: 'Failed to trim recording' });
      }
    });
    proc.on('error', (err) => {
      preserveFailedUpload(oldPath);
      try { fs.unlinkSync(oldPath); } catch {}
      dropInput();
      try { fs.unlinkSync(tmpPath); } catch {}
      diagError('[upload-recording] Failed to spawn ffmpeg for trim: ' + err.message);
      res.status(500).json({ error: 'Failed to start ffmpeg for trimming' });
    });
  } else {
    const newPath = oldPath + '.webm';
    try {
      fs.renameSync(inputPath, newPath);
    } catch (e) {
      dropInput();
      preserveFailedUpload(oldPath);
      try { fs.unlinkSync(oldPath); } catch {}
      diagError('[upload-recording] failed to save recording: ' + e.message);
      return res.status(500).json({ error: 'Failed to save recording' });
    }
    if (inputPath !== oldPath) { try { fs.unlinkSync(oldPath); } catch {} }
    res.json({ path: newPath, filename: req.file.filename + '.webm' });
  }
});

app.post('/api/upload-audience-sfx', rateLimit('upload-audience-sfx', 8), upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const oldPath = req.file.path;
  const prepared = await prepareUploadedAudio(oldPath);
  if (!prepared.usable) {
    preserveFailedUpload(oldPath);
    diagError(`[upload-audience-sfx] unreadable recording discarded file=${req.file.filename} size=${req.file.size} mime=${req.file.mimetype} (no container header)`);
    try { fs.unlinkSync(oldPath); } catch {}
    return res.status(400).json({ error: 'Recording was not readable audio' });
  }
  const newPath = oldPath + '.webm';
  try {
    fs.renameSync(prepared.inputPath, newPath);
  } catch (e) {
    if (prepared.inputPath !== oldPath) { try { fs.unlinkSync(prepared.inputPath); } catch {} }
    return res.status(500).json({ error: 'Failed to save recording' });
  }
  if (prepared.inputPath !== oldPath) { try { fs.unlinkSync(oldPath); } catch {} }
  const norm = await normalizeSfxFile(newPath, config.SOUND_EFFECTS_TARGET_LUFS);
  const storedPath = norm.success ? norm.outputPath : newPath;
  res.json({ path: storedPath, filename: path.basename(storedPath) });
});

app.post('/api/export-submission', rateLimit('export-submission', 60), (req, res) => {
  const { clipId, recordingFilename, dubTimings, playerName, playbackVolume, recordingVolume, applyGameBoost } = req.body || {};
  if (!clipId || !recordingFilename || !dubTimings || !dubTimings.length) {
    return res.status(400).json({ error: 'Missing clipId, recordingFilename, or dubTimings' });
  }

  const clip = clipLibrary.getClipById(clipId);
  if (!clip) return res.status(404).json({ error: 'Clip not found' });

  const recordingPath = resolveRecordingPath(recordingFilename);
  if (!recordingPath) return res.status(400).json({ error: 'Invalid recording filename' });
  if (!fs.existsSync(recordingPath)) return res.status(404).json({ error: 'Recording file not found' });
  if (!fs.existsSync(clip.videoPath)) return res.status(404).json({ error: 'Clip video file not found' });

  const timings = dubTimings.map(d => ({
    startMs: parseFloat(d.startMs) || 0,
    endMs: parseFloat(d.endMs) || 0,
    durationMs: parseFloat(d.durationMs) || 0,
  }));

  const safeClipName = (clip.name || clip.id).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 60);
  const safePlayer = (playerName || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
  // Exports are keyed by clip+player only — not room or round — so the same
  // player dubbing the same clip in a later game would silently overwrite the
  // earlier export. Clip reuse makes that common rather than rare, so uniquify
  // with a _n suffix instead. Safe from races: a collision needs the same clip
  // AND the same player, which the within-game no-repeat rule forbids.
  const baseName = `${safeClipName}_${safePlayer}`;
  let outputName = `${baseName}.mp4`;
  let suffix = 1;
  while (fs.existsSync(path.join(config.EXPORTS_DIR, outputName))) {
    outputName = `${baseName}_${suffix++}.mp4`;
  }
  const outputPath = path.join(config.EXPORTS_DIR, outputName);

  const volumeExpr = timings.map(d => `between(t,${d.startMs / 1000},${d.endMs / 1000})`).join('+');
  const filterParts = [];

  let clipStream = `[0:a]volume=0:enable='${volumeExpr}'`;

  if (playbackVolume != null && playbackVolume !== 1) {
    clipStream += `,volume=${playbackVolume}`;
  }
  clipStream += '[muted]';
  filterParts.push(clipStream);

  let recSrc = '[1:a]';
  if (recordingVolume != null && recordingVolume !== 1) {
    filterParts.push(`[1:a]volume=${recordingVolume}[recVol]`);
    recSrc = '[recVol]';
  }

  if (timings.length === 1) {
    const d = timings[0];
    filterParts.push(`${recSrc}atrim=0:${d.durationMs / 1000},adelay=${d.startMs}|${d.startMs}[s0]`);
    const mix = '[muted][s0]amix=inputs=2:duration=first:normalize=0';
    filterParts.push(applyGameBoost ? `${mix},volume=2.0[out]` : `${mix}[out]`);
  } else {
    const labels = timings.map((_, i) => `r${i}`);
    filterParts.push(`${recSrc}asplit=${timings.length}${labels.map(l => `[${l}]`).join('')}`);
    let cumOffset = 0;
    timings.forEach((d, i) => {
      const endSec = (cumOffset + d.durationMs) / 1000;
      filterParts.push(`[r${i}]atrim=${cumOffset / 1000}:${endSec},adelay=${d.startMs}|${d.startMs}[s${i}]`);
      cumOffset += d.durationMs;
    });
    const mixInputs = ['[muted]', ...labels.map((_, i) => `[s${i}]`)];
    const mix = `${mixInputs.join('')}amix=inputs=${timings.length + 1}:duration=first:normalize=0`;
    filterParts.push(applyGameBoost ? `${mix},volume=2.0[out]` : `${mix}[out]`);
  }

  const filterComplex = filterParts.join(';');
  const args = [
    '-y', '-i', clip.videoPath, '-i', recordingPath,
    '-filter_complex', filterComplex,
    '-map', '0:v', '-c:v', 'copy',
    '-map', '[out]', '-c:a', 'aac', '-b:a', '192k',
    outputPath,
  ];

  if (activeExportCount >= MAX_CONCURRENT_EXPORTS) {
    return res.status(429).json({ error: 'Too many exports in progress — try again in a moment.' });
  }
  activeExportCount++;
  let exportReleased = false;
  const releaseExport = () => {
    if (exportReleased) return;
    exportReleased = true;
    activeExportCount = Math.max(0, activeExportCount - 1);
  };

  const ffmpeg = spawn(config.FFMPEG_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  ffmpeg.stderr.on('data', d => { stderr += d.toString(); });

  ffmpeg.on('close', code => {
    releaseExport();
    if (code !== 0) {
      console.error(`[export] ffmpeg failed (${code}):`, stderr.slice(-500));
      return res.status(500).json({ error: 'ffmpeg export failed', details: stderr.slice(-300) });
    }
    console.log(`[export] Saved: ${outputPath}`);
    res.json({ success: true, filename: outputName });
  });

  ffmpeg.on('error', err => {
    releaseExport();
    console.error('[export] Failed to spawn ffmpeg:', err.message);
    res.status(500).json({ error: 'Failed to start ffmpeg', details: err.message });
  });
});

// ── Socket.io ───────────────────────────────────────────────

function applyHostSettings(game, settings) {
  if (!settings || typeof settings !== 'object') return false;
  const applied = game.updateSettings(settings);
  if (settings.compressionMaxConcurrent !== undefined || settings.compressionPreset !== undefined || settings.compressionRetryPreset !== undefined || settings.compressionEnabled !== undefined || settings.deleteCacheOnShutdown !== undefined || settings.audioNormalizeEnabled !== undefined || settings.audioTargetLufs !== undefined) {
    videoCompressor.setOptions({
      maxConcurrent: settings.compressionMaxConcurrent,
      defaultPreset: settings.compressionPreset,
      retryPreset: settings.compressionRetryPreset,
      enabled: settings.compressionEnabled,
      deleteCacheOnShutdown: settings.deleteCacheOnShutdown,
      audioNormalizeEnabled: settings.audioNormalizeEnabled,
      audioTargetLufs: settings.audioTargetLufs,
    });
  }
  if (settings.publicHostName !== undefined) {
    const hostName = (settings.publicHostName || '').trim();
    if (hostName && game.state === STATES.LOBBY) {
      if (publicGames.has(game.roomCode)) {
        publicGames.get(game.roomCode).hostName = hostName;
      } else {
        publicGames.set(game.roomCode, { roomCode: game.roomCode, hostName, createdAt: Date.now() });
      }
    } else {
      publicGames.delete(game.roomCode);
    }
  }
  return applied;
}

function liveTallyTotals(game) {
  const round = game.currentRoundData;
  let total = game.players.filter(p => p.connected).length;
  if (game.settings.waitForAudienceVotes) total += game.audience.filter(a => a.connected).length;
  return { votesIn: round ? round.votes.length : 0, total };
}

// Full current tally, sent when the host switches the live tally back on mid-vote.
// The incremental vote-delta path only covers votes cast from that point on, so the
// host would otherwise undercount and miss badges for votes it already received.
function broadcastLiveTallySnapshot(roomCode, game) {
  if (!game.settings.liveTally || game.state !== STATES.VOTING) return false;
  const round = game.currentRoundData;
  if (!round) return false;
  const { votesIn, total } = liveTallyTotals(game);
  const votes = round.votes.map(v => {
    const voter = game.players.find(p => p.id === v.voterId) || game.audience.find(a => a.id === v.voterId);
    return { ...v, voterName: voter?.name || 'Unknown' };
  });
  io.to(roomCode).emit('vote-tally', { votesIn, total, votes });
  return true;
}

io.on('connection', (socket) => {
  console.log(`Socket connected: ${socket.id}`);
  socketConnectedAt.set(socket.id, Date.now());

  socket.on('keepalive', () => {
    socket.emit('keepalive-ack');
  });

  // Restore players/audience on transport reconnect (same socket ID)
  for (const [roomCode, game] of games) {
    const player = game.players.find(p => p.id === socket.id);
    if (player && !player.connected) {
      const timer = playerDisconnectTimers.get(socket.id);
      if (timer) { clearTimeout(timer); playerDisconnectTimers.delete(socket.id); }
      player.connected = true;
      socket.join(roomCode);
      io.to(roomCode).emit('player-reconnected', { playerId: socket.id, oldPlayerId: socket.id, gameState: game.toPublic() });
      break;
    }
    const audience = game.audience.find(a => a.id === socket.id);
    if (audience && !audience.connected) {
      const timer = playerDisconnectTimers.get(socket.id);
      if (timer) { clearTimeout(timer); playerDisconnectTimers.delete(socket.id); }
      audience.connected = true;
      socket.join(roomCode);
      io.to(roomCode).emit('lobby-update', game.toPublic());
      break;
    }
  }

  // Host dashboard preflight for the public-name field. The public name is also a
  // join key, so it has to be unique across listed games.
  socket.on('check-public-name', ({ name, roomCode } = {}, callback) => {
    const normalized = String(name || '').trim();
    const taken = isPublicNameTaken(normalized, roomCode);
    callback?.({ available: !taken, name: normalized });
  });

  socket.on('create-game', ({ settings, secret } = {}, callback) => {
    // Host secret required to create a new game (prevents remote players from
    // forging game creation via the console). Sent as a sibling of `settings`,
    // never inside it, because settings are broadcast to the room.
    if (secret !== HOST_SECRET) return callback?.({ error: 'Unauthorized' });

    // Checked before the teardown loop below so a rejected create leaves the
    // host's existing game alone. The host's own rooms are exempt: re-creating a
    // game under the name it already lists is fine (its entry goes away below).
    const ownRoomCodes = new Set();
    for (const [code, g] of games) {
      if (g.hostId === socket.id) ownRoomCodes.add(code);
    }
    const requestedPublicName = String(settings?.publicHostName || '').trim();
    if (requestedPublicName && isPublicNameTaken(requestedPublicName, ownRoomCodes)) {
      callback?.({ error: 'That public name is already in use' });
      return;
    }
    for (const [oldRoomCode, oldGame] of games) {
      if (oldGame.hostId === socket.id) {
        clearGameTimers(oldRoomCode);
        clearTokensForRoom(oldRoomCode);
        delete oldGame._pendingPauseRequest;
        roundCompressionPromises.delete(oldRoomCode);
        roundCompressionFailures.delete(oldRoomCode);
        hostVideoAssignedRounds.delete(oldRoomCode);
        hostDubStartedRounds.delete(oldRoomCode);
        cleanupAudienceSfx(oldRoomCode);
        publicGames.delete(oldRoomCode);
        const ht = hostDisconnectTimers.get(oldRoomCode);
        if (ht) { clearTimeout(ht); hostDisconnectTimers.delete(oldRoomCode); }
        io.to(oldRoomCode).emit('game-ended');
        games.delete(oldRoomCode);
        roomFlowGeneration.delete(oldRoomCode);
      }
    }

    const roomCode = generateRoomCode();
    const game = new GameState(roomCode, settings, customEmojiMap);
    game.hostId = socket.id;
    games.set(roomCode, game);

    // Notify tunnel daemon that this game is now active
    setActiveGame().catch(() => {});

    if (settings?.publicHostName?.trim()) {
      publicGames.set(roomCode, {
        roomCode,
        hostName: settings.publicHostName.trim(),
        createdAt: Date.now(),
      });
    }

    if (settings?.compressionPreset !== undefined || settings?.compressionRetryPreset !== undefined || settings?.compressionMaxConcurrent !== undefined || settings?.compressionEnabled !== undefined || settings?.audioNormalizeEnabled !== undefined || settings?.audioTargetLufs !== undefined) {
      videoCompressor.setOptions({
        defaultPreset: settings.compressionPreset,
        retryPreset: settings.compressionRetryPreset,
        maxConcurrent: settings.compressionMaxConcurrent,
        enabled: settings.compressionEnabled,
        audioNormalizeEnabled: settings.audioNormalizeEnabled,
        audioTargetLufs: settings.audioTargetLufs,
      });
    }

    socket.join(roomCode);
    const hostToken = crypto.randomUUID();
    hostReconnectTokens.set(hostToken, { roomCode });
    console.log(`Game created: ${roomCode} by ${socket.id}`);
    const historyPayload = { clipPlayHistory: clipPlayHistory.getAll() };
    const emojiPayload = { customEmojiMap };
    callback?.({ roomCode, hostToken, gameState: game.toPublic(), ...historyPayload, ...emojiPayload });
    socket.emit('game-created', { roomCode, gameState: game.toPublic(), ...historyPayload, ...emojiPayload });
  });

  // Host-only: drop every clip of one pack from the persistent play history and
  // from any active room's in-session used set, allowing that pack to be replayed.
  socket.on('clear-pack-history', ({ packId, secret } = {}, callback) => {
    if (secret !== HOST_SECRET) return callback?.({ error: 'Unauthorized' });
    if (!packId || typeof packId !== 'string') return callback?.({ error: 'Invalid pack' });

    const removedIds = clipPlayHistory.removePack(packId);
    for (const [, game] of games) {
      for (const id of removedIds) game.usedClipIds.delete(id);
    }

    diagLog(`[clip-history] cleared ${removedIds.length} played clip${removedIds.length === 1 ? '' : 's'} for pack ${packId}`);
    callback?.({
      success: true,
      removed: removedIds.length,
      clipPlayHistory: clipPlayHistory.getAll(),
    });
  });

  socket.on('join-game', async ({ roomCode, playerName, emoji, playerUuid: existingUuid }, callback) => {
    const code = roomCode?.toUpperCase();
    const game = games.get(code);
    if (!game) {
      diagLog(`[join] join-game FAIL reason=room-not-found room=${code || '?'} socket=${socket.id}`);
      return callback?.({ error: 'Room not found' });
    }
    if (game.hostId === socket.id) return callback?.({ error: 'Host cannot join as player' });
    if (existingUuid && game._kickedPlayers.some(k => k.playerUuid === existingUuid)) return callback?.({ error: 'You were kicked from this game' });
    const trimmedName = (playerName || '').trim();
    if (!trimmedName || !/^[a-zA-Z0-9 ]+$/.test(trimmedName)) return callback?.({ error: 'Name can only contain letters, numbers, and spaces' });

    // Uuid-gated adoption: re-claim OUR OWN disconnected seat (lost token,
    // cleared storage) instead of dead-ending on "name taken" — or, mid-game,
    // on "Game already started". The uuid proof is what keeps this from being
    // a hijack vector: a stranger knowing the name can never adopt.
    const adopt = game.findAdoptableMember(trimmedName, existingUuid);
    if (adopt) {
      const oldId = adopt.id;
      diagLog(`[net] adopt-player room=${code} name="${trimmedName}" old=${oldId} new=${socket.id} state=${game.state}`);
      const pt = playerDisconnectTimers.get(oldId);
      if (pt) { clearTimeout(pt); playerDisconnectTimers.delete(oldId); }
      const oldSocket = io.sockets.sockets.get(oldId);
      if (oldSocket) oldSocket.emit('session-taken-over');
      game.reconnectPlayer(oldId, socket.id);
      // Any token pointing at the dead id dies; the fresh one below wins.
      for (const [t, e] of reconnectTokens) {
        if (e.roomCode === code && e.playerId === oldId) reconnectTokens.delete(t);
      }
      socket.join(code);
      const token = crypto.randomUUID();
      reconnectTokens.set(token, { playerId: socket.id, roomCode: code });
      const emojiPayload = { customEmojiMap: game.customEmojiMap };
      const round = game.currentRoundData;
      const assignment = round ? round.assignments.find(x => x.playerId === socket.id) : null;
      callback?.({ success: true, playerId: socket.id, playerUuid: adopt.playerUuid, gameState: game.toPublic(), token, adopted: true, alreadySubmitted: assignment?.submitted || false, ...emojiPayload });
      socket.emit('joined-game', { playerId: socket.id, gameState: game.toPublic(), ...emojiPayload });
      io.to(code).emit('player-reconnected', { playerId: socket.id, oldPlayerId: oldId, gameState: game.toPublic() });
      if (game.state === STATES.LOBBY) {
        io.to(code).emit('lobby-update', game.toPublic());
      } else {
        await replayPhaseToSocket(socket, game, code);
      }
      return;
    }

    if (game.state !== STATES.LOBBY) {
      diagLog(`[join] join-game FAIL reason=game-started room=${code} socket=${socket.id}`);
      return callback?.({ error: 'Game already started' });
    }
    if (game.players.some(p => p.name.toLowerCase() === trimmedName.toLowerCase())) {
      diagLog(`[join] join-game FAIL reason=name-taken room=${code} name="${trimmedName}" socket=${socket.id}`);
      return callback?.({ error: 'That name is already taken' });
    }
    if (game.audience.some(a => a.name.toLowerCase() === trimmedName.toLowerCase())) {
      diagLog(`[join] join-game FAIL reason=name-taken-audience room=${code} name="${trimmedName}" socket=${socket.id}`);
      return callback?.({ error: 'That name is already taken by an audience member' });
    }

    const player = game.addPlayer(socket.id, trimmedName, emoji);
    if (!player) return callback?.({ error: 'Unable to join' });
    diagLog(`[join] join-game OK room=${code} name="${trimmedName}" socket=${socket.id}`);

    socket.join(code);
    const token = crypto.randomUUID();
    reconnectTokens.set(token, { playerId: socket.id, roomCode: code });
    const emojiPayload = { customEmojiMap: game.customEmojiMap };
    callback?.({ success: true, playerId: socket.id, playerUuid: player.playerUuid, gameState: game.toPublic(), token, ...emojiPayload });
    socket.emit('joined-game', { playerId: socket.id, gameState: game.toPublic(), ...emojiPayload });
    io.to(code).emit('lobby-update', game.toPublic());
  });

  socket.on('join-audience', ({ roomCode, audienceName, emoji, playerUuid: existingUuid }, callback) => {
    const code = roomCode?.toUpperCase();
    const game = games.get(code);
    if (!game) return callback?.({ error: 'Room not found' });
    if (game.hostId === socket.id) return callback?.({ error: 'Host cannot join as audience' });
    if (existingUuid && game._kickedPlayers.some(k => k.playerUuid === existingUuid)) return callback?.({ error: 'You were kicked from this game' });
    if (!existingUuid && game._kickedPlayers.some(k => k.name.toLowerCase() === (audienceName || '').trim().toLowerCase())) return callback?.({ error: 'You were kicked from this game' });
    const trimmedAudienceName = (audienceName || '').trim();
    if (!trimmedAudienceName || !/^[a-zA-Z0-9 ]+$/.test(trimmedAudienceName)) return callback?.({ error: 'Name can only contain letters, numbers, and spaces' });

    // Same uuid-gated adoption as join-game (see there). Audience uuids are
    // only ever shown to their owner, so this cannot be spoofed either.
    const adopt = game.findAdoptableMember(trimmedAudienceName, existingUuid, { audience: true });
    if (adopt) {
      const oldId = adopt.id;
      diagLog(`[net] adopt-audience room=${code} name="${trimmedAudienceName}" old=${oldId} new=${socket.id} state=${game.state}`);
      const pt = playerDisconnectTimers.get(oldId);
      if (pt) { clearTimeout(pt); playerDisconnectTimers.delete(oldId); }
      const oldSocket = io.sockets.sockets.get(oldId);
      if (oldSocket) oldSocket.emit('session-taken-over');
      game.reconnectAudienceMember(oldId, socket.id);
      rekeyAudienceSfxProgress(code, oldId, socket.id);
      for (const [t, e] of reconnectTokens) {
        if (e.roomCode === code && e.playerId === oldId) reconnectTokens.delete(t);
      }
      socket.join(code);
      const token = crypto.randomUUID();
      reconnectTokens.set(token, { playerId: socket.id, roomCode: code, isAudience: true });
      const emojiPayload = { customEmojiMap: game.customEmojiMap };
      callback?.({ success: true, playerId: socket.id, playerUuid: adopt.playerUuid, gameState: game.toPublic(), isAudience: true, token, adopted: true, ...emojiPayload });
      socket.emit('joined-game', { playerId: socket.id, gameState: game.toPublic(), isAudience: true, ...emojiPayload });
      io.to(code).emit('lobby-update', game.toPublic());
      sendAudiencePhaseData(socket, game, code);
      return;
    }

    if (game.players.some(p => p.name.toLowerCase() === trimmedAudienceName.toLowerCase())) {
      diagLog(`[join] join-audience FAIL reason=name-taken-player room=${code} name="${trimmedAudienceName}" socket=${socket.id}`);
      return callback?.({ error: 'That name is already taken by a player' });
    }
    if (game.audience.some(a => a.name.toLowerCase() === trimmedAudienceName.toLowerCase())) {
      diagLog(`[join] join-audience FAIL reason=name-taken room=${code} name="${trimmedAudienceName}" socket=${socket.id}`);
      return callback?.({ error: 'That name is already taken' });
    }

    const member = game.addAudienceMember(socket.id, trimmedAudienceName, emoji);
    if (!member) return callback?.({ error: 'Unable to join (room full)' });
    diagLog(`[join] join-audience OK room=${code} name="${trimmedAudienceName}" socket=${socket.id}`);

    socket.join(code);
    // Audience members get their own reconnect token so a drop (or a refresh)
    // can resume the same membership instead of dead-ending on "name taken".
    const token = crypto.randomUUID();
    reconnectTokens.set(token, { playerId: socket.id, roomCode: code, isAudience: true });
    const emojiPayload = { customEmojiMap: game.customEmojiMap };
    callback?.({ success: true, playerId: socket.id, playerUuid: member.playerUuid, gameState: game.toPublic(), isAudience: true, token, ...emojiPayload });
    socket.emit('joined-game', { playerId: socket.id, gameState: game.toPublic(), isAudience: true, ...emojiPayload });
    io.to(code).emit('lobby-update', game.toPublic());

    sendAudiencePhaseData(socket, game, code);
  });

  socket.on('claim-emoji', ({ roomCode, emoji }) => {
    const game = games.get(roomCode);
    if (!game || game.state !== STATES.LOBBY) return;
    if (game.claimEmoji(socket.id, emoji)) {
      io.to(roomCode).emit('lobby-update', game.toPublic());
    }
  });

  socket.on('leave-audience', ({ roomCode }, callback) => {
    const code = roomCode?.toUpperCase();
    const game = games.get(code);
    if (!game) return callback?.({ error: 'Room not found' });
    const member = game.audience.find(a => a.id === socket.id);
    if (!member) return callback?.({ error: 'Not an audience member' });

    const timer = playerDisconnectTimers.get(socket.id);
    if (timer) { clearTimeout(timer); playerDisconnectTimers.delete(socket.id); }

    reapAudienceMember(game, code, socket.id, game.currentRoundData);
    socket.leave(code);
    io.to(code).emit('lobby-update', game.toPublic());
    callback?.({ success: true });
  });

  socket.on('reconnect-audience', ({ roomCode, token }, callback) => {
    const code = roomCode?.toUpperCase();
    const entry = reconnectTokens.get(token);
    if (!entry || !entry.isAudience || entry.roomCode !== code) {
      diagLog(`[resume] reconnect-audience FAIL reason=invalid-token room=${code || '?'} socket=${socket.id}`);
      return callback?.({ error: 'Invalid token' });
    }

    const game = games.get(code);
    if (!game) {
      diagLog(`[resume] reconnect-audience FAIL reason=game-not-found room=${code} socket=${socket.id}`);
      return callback?.({ error: 'Game not found' });
    }

    const oldMemberId = entry.playerId;
    const member = game.audience.find(a => a.id === oldMemberId);
    if (!member) {
      // Membership was reaped after the grace period — nothing to resume.
      reconnectTokens.delete(token);
      diagLog(`[resume] reconnect-audience FAIL reason=reaped room=${code} socket=${socket.id}`);
      return callback?.({ error: 'Audience session expired' });
    }
    if (game._kickedPlayers.some(k => k.playerUuid === member.playerUuid)) {
      reconnectTokens.delete(token);
      diagLog(`[resume] reconnect-audience FAIL reason=kicked room=${code} socket=${socket.id}`);
      return callback?.({ error: 'You were kicked from this game' });
    }
    diagLog(`[resume] reconnect-audience OK room=${code} name="${member.name}" old=${oldMemberId} new=${socket.id}`);
    if (oldMemberId === socket.id) {
      // Already on the right socket (connection-state recovery) — just resync,
      // no take-over dance, or we'd evict ourselves.
      callback?.({
        success: true,
        playerId: socket.id,
        playerUuid: member.playerUuid,
        gameState: game.toPublic(),
        isAudience: true,
        token,
        name: member.name,
        customEmojiMap: game.customEmojiMap,
      });
      return;
    }

    const pt = playerDisconnectTimers.get(oldMemberId);
    if (pt) { clearTimeout(pt); playerDisconnectTimers.delete(oldMemberId); }

    if (member.connected) {
      // Someone else is already on this membership (second tab) — hand over.
      const oldSocket = io.sockets.sockets.get(oldMemberId);
      if (oldSocket) oldSocket.emit('session-taken-over');
    }

    // Move the membership (and its pending vote) onto the new socket id.
    game.reconnectAudienceMember(oldMemberId, socket.id);
    rekeyAudienceSfxProgress(code, oldMemberId, socket.id);

    // Rotate the token so exactly one is ever live per membership, which keeps
    // "delete this member's token" unambiguous when they're finally reaped.
    reconnectTokens.delete(token);
    const newToken = crypto.randomUUID();
    reconnectTokens.set(newToken, { playerId: socket.id, roomCode: code, isAudience: true });

    socket.join(code);
    io.to(code).emit('lobby-update', game.toPublic());

    callback?.({
      success: true,
      playerId: socket.id,
      playerUuid: member.playerUuid,
      gameState: game.toPublic(),
      isAudience: true,
      token: newToken,
      name: member.name,
      customEmojiMap: game.customEmojiMap,
    });

    sendAudiencePhaseData(socket, game, code);
  });

  socket.on('reconnect-game', async ({ roomCode, token }, callback) => {
    const code = roomCode?.toUpperCase();
    const entry = reconnectTokens.get(token);
    if (!entry || entry.isAudience || entry.roomCode !== code) {
      diagLog(`[resume] reconnect-game FAIL reason=invalid-token room=${code || '?'} socket=${socket.id}`);
      return callback?.({ error: 'Invalid token' });
    }

    const game = games.get(code);
    if (!game) {
      diagLog(`[resume] reconnect-game FAIL reason=game-not-found room=${code} socket=${socket.id}`);
      return callback?.({ error: 'Game not found' });
    }

    const oldPlayerId = entry.playerId;
    const pt = playerDisconnectTimers.get(oldPlayerId);
    if (pt) { clearTimeout(pt); playerDisconnectTimers.delete(oldPlayerId); }
    if (oldPlayerId === socket.id) {
      // Already on the right socket — just return current state
      diagLog(`[resume] reconnect-game OK(same-socket) room=${code} socket=${socket.id}`);
      return callback?.({ success: true, playerId: socket.id, gameState: game.toPublic(), customEmojiMap: game.customEmojiMap });
    }

    const player = game.players.find(p => p.id === oldPlayerId);
    if (!player) {
      diagLog(`[resume] reconnect-game FAIL reason=player-not-found room=${code} old=${oldPlayerId} socket=${socket.id}`);
      return callback?.({ error: 'Player not found' });
    }
    if (game._kickedPlayers.some(k => k.playerUuid === player.playerUuid)) {
      reconnectTokens.delete(token);
      diagLog(`[resume] reconnect-game FAIL reason=kicked room=${code} socket=${socket.id}`);
      return callback?.({ error: 'You were kicked from this game' });
    }
    diagLog(`[resume] reconnect-game OK room=${code} name="${player.name}" old=${oldPlayerId} new=${socket.id}`);
    if (player.connected) {
      game.setConnected(oldPlayerId, false);
      const oldSocket = io.sockets.sockets.get(oldPlayerId);
      if (oldSocket) oldSocket.emit('session-taken-over');
    }

    // Update player ID in game state to new socket ID
    game.reconnectPlayer(oldPlayerId, socket.id);
    // Update the token entry
    entry.playerId = socket.id;

    // Leave old socket room, join new one
    // (old socket may already be disconnected — that's fine)
    socket.join(code);

    // Re-send current phase data to the reconnected player
    const round = game.currentRoundData;
    const playerAssignment = round ? round.assignments.find(x => x.playerId === socket.id) : null;

    callback?.({
      success: true,
      playerId: socket.id,
      gameState: game.toPublic(),
      alreadySubmitted: playerAssignment?.submitted || false,
      customEmojiMap: game.customEmojiMap,
    });
    io.to(code).emit('player-reconnected', { playerId: socket.id, oldPlayerId, gameState: game.toPublic() });

    await replayPhaseToSocket(socket, game, code);
  });

  socket.on('reconnect-host', ({ roomCode, token }, callback) => {
    const code = roomCode?.toUpperCase();
    const entry = hostReconnectTokens.get(token);
    if (!entry || entry.roomCode !== code) return callback?.({ error: 'Invalid token' });

    const game = games.get(code);
    if (!game) return callback?.({ error: 'Game not found' });

    // Cancel host disconnect grace period
    const timer = hostDisconnectTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      hostDisconnectTimers.delete(code);
    }

    game.hostId = socket.id;
    socket.join(code);

    const gs = game.toPublic();

    if (game.state === STATES.DUB) {
      // DUB phase: send timer, pause state, and submission statuses
      let remaining = 0;
      if (game._phaseStartTime && game.settings.recordTimer > 0) {
        remaining = Math.max(0, game.settings.recordTimer - Math.floor((Date.now() - game._phaseStartTime) / 1000));
      } else {
        remaining = game.settings.recordTimer;
      }
      if (game._paused && game._pausedRemaining) remaining = game._pausedRemaining;
      callback?.({
        success: true,
        gameState: gs,
        phase: 'dub',
        remaining,
        paused: game._paused || false,
        waitingForHost: game.settings.sameVideoMode ? !(hostDubStartedRounds.get(code)?.has(game.currentRound)) : false,
        customEmojiMap: game.customEmojiMap,
      });
    } else if (game.state === STATES.PLAYBACK || game.state === STATES.VOTING) {
      // PLAYBACK/VOTING: send full playback queue so host can resume
      const queueData = buildPlaybackQueueData(game);
      const response = {
        success: true,
        gameState: gs,
        phase: game.state,
        playbackQueue: queueData,
        paused: game._paused || false,
        customEmojiMap: game.customEmojiMap,
      };
      if (game.state === STATES.VOTING) {
        const round = game.currentRoundData;
        const activeAssignments = round.assignments.filter(a => !a.skipped);
        response.assignments = activeAssignments.map(a => {
          const p = game.players.find(x => x.id === a.playerId);
          return {
            playerId: a.playerId,
            playerName: p?.name || 'Unknown',
            clipId: a.clipId,
            transcriptText: a.transcriptSegments?.map(s => s.text).filter(Boolean).join(' ') || null,
          };
        });
        response.voteTimer = game.settings.voteTimer;
        let voteRemaining = 0;
        if (game._phaseStartTime && game.settings.voteTimer > 0) {
          voteRemaining = Math.max(0, game.settings.voteTimer - Math.floor((Date.now() - game._phaseStartTime) / 1000));
        }
        if (game._paused && game._pausedRemaining) voteRemaining = game._pausedRemaining;
        response.voteRemaining = voteRemaining;
        response.votesIn = round.votes.length;
        const totalVoters = game.players.filter(p => p.connected).length + game.audience.filter(a => a.connected).length;
        response.totalVoters = totalVoters;
        response.submittedCount = round.voteSubmitted.size;
        response.isVotingPlayback = true;
      }
      callback?.(response);
    } else if (game.state === STATES.RESULTS || game.state === STATES.GAME_OVER) {
      const round = game.currentRoundData;
      const results = round && (round.results || game.calculateResults());
      callback?.({
        success: true,
        gameState: gs,
        phase: game.state,
        results,
        votingSkipped: game.state === STATES.GAME_OVER && !game.votingEverEnabled,
        customEmojiMap: game.customEmojiMap,
      });
    } else if (game.state === STATES.AWARDS) {
      const awards = game.calculateAwards();
      callback?.({
        success: true,
        gameState: gs,
        phase: 'awards',
        awards,
        soundEffects: getAwardSoundEffects(code),
        customEmojiMap: game.customEmojiMap,
      });
    } else {
      callback?.({ success: true, gameState: gs, customEmojiMap: game.customEmojiMap });
    }
    io.to(code).emit('lobby-update', gs);
  });

  // New handler: Host triggers dub phase in same-video mode
  socket.on('start-dub-phase', async ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id || !game.settings.sameVideoMode) return;
    const flow = currentRoomFlow(roomCode);

    const round = game.currentRoundData;
    if (!round) return;
    const clip = clipLibrary.getClipById(round.assignments[0].clipId);
    if (!clip) return;
    await clipLibrary.ensureClamped(clip);
    if (!isRoomFlowCurrent(roomCode, flow)) return;

    io.to(roomCode).emit('same-video-phase', {
      dubTimings: clip.dubSegments.map(d => ({
        startMs: d.startMs,
        endMs: d.endMs,
        durationMs: d.durationMs,
      })),
      subtitleSegments: getSubtitleSegments(clip),
      totalDubMs: clip.totalDubMs,
      round: game.currentRound,
      clipName: clip.name,
      packName: getClipPackName(clip),
      dubStarted: true,
    });

    emitDubPhaseToRoom(roomCode, game);

    const dubStarted = hostDubStartedRounds.get(roomCode) || new Set();
    dubStarted.add(game.currentRound);
    hostDubStartedRounds.set(roomCode, dubStarted);

    setupDubPhaseTimer(roomCode, game);
  });

  // New handler: Player requests same-video-phase data (for reconnect / resync).
  // Authoritative "clock in": returns the current same-video state, and if the
  // host has already started the dub phase for this round, also re-emits the
  // dub-phase to this socket so a single request fully converges a stuck client.
  socket.on('request-same-video-phase', async ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || !game.settings.sameVideoMode) return;

    const round = game.currentRoundData;
    if (!round) return;
    const clip = clipLibrary.getClipById(round.assignments[0].clipId);
    if (!clip) return;
    await clipLibrary.ensureClamped(clip);

    const dubStarted = hostDubStartedRounds.get(roomCode)?.has(game.currentRound) === true;
    console.log(`[same-video] request-same-video-phase room=${roomCode} socket=${socket.id} round=${game.currentRound} dubStarted=${dubStarted}`);

    io.to(socket.id).emit('same-video-phase', {
      dubTimings: clip.dubSegments.map(d => ({
        startMs: d.startMs,
        endMs: d.endMs,
        durationMs: d.durationMs,
      })),
      subtitleSegments: getSubtitleSegments(clip),
      totalDubMs: clip.totalDubMs,
      round: game.currentRound,
      clipName: clip.name,
      packName: getClipPackName(clip),
      dubStarted,
    });

    // If the host already started recording for this round, re-send the
    // dub-phase signal too (idempotent on the client). This recovers clients
    // that missed the original dub-phase event or whose request/response raced.
    if (dubStarted && game.state === STATES.DUB) {
      const assignment = round.assignments.find(x => x.playerId === socket.id);
      if (assignment && !assignment.submitted) {
        io.to(socket.id).emit('dub-phase', {
          timer: game.settings.recordTimer,
          gameState: game.toPublic(),
          waitingForHost: false,
        });
      }
    }
  });

  socket.on('update-settings', ({ roomCode, settings }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    if (settings.publicHostName !== undefined) {
      const name = String(settings.publicHostName || '').trim();
      if (name && isPublicNameTaken(name, roomCode)) {
        return callback?.({ error: 'That public name is already in use' });
      }
    }
    const wasLiveTally = game.settings.liveTally;
    applyHostSettings(game, settings);
    if (!wasLiveTally && game.settings.liveTally) broadcastLiveTallySnapshot(roomCode, game);
    io.to(roomCode).emit('settings-updated', { settings: game.settings });
    callback?.({ success: true });
  });

  socket.on('start-game', async ({ roomCode, assignments, allAssignments }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    const flow = beginRoomFlow(roomCode);

    // Normalize to array of arrays (new format)
    const roundList = allAssignments || (assignments ? [assignments] : null);
    if (!roundList || !Array.isArray(roundList) || roundList.length === 0) {
      return callback?.({ error: 'No assignments provided' });
    }

    // Validate no clip appears in multiple assignments
    const allClipIds = roundList.flat().map(a => a.clipId);
    const historyEnabled = game.settings.avoidClipRepetition !== false;
    // The host prefers never-played clips but flags a recycled pick with
    // `replay: true` rather than failing when the unplayed pool is exhausted.
    // Those assignments bypass the history check (they are still deduped
    // against each other by the within-request check above, so a clip can never
    // repeat inside one game). game.usedClipIds is always a subset of
    // clipPlayHistory, so excluding the flagged ids covers both sets.
    const replayIds = new Set(roundList.flat().filter(a => a.replay).map(a => a.clipId));
    const dupPayload = {
      error: 'duplicate_clip',
      usedClipIds: Array.from(game.usedClipIds),
      clipPlayHistory: clipPlayHistory.getAll(),
    };
    if (allClipIds.length !== new Set(allClipIds).size) {
      return callback?.(dupPayload);
    }

    // Check against usedClipIds (for new-game-same-players scenario) and the
    // persistent play history (when clip repetition avoidance is enabled).
    if (historyEnabled) {
      const dupes = allClipIds.filter(id => !replayIds.has(id) && (game.usedClipIds.has(id) || clipPlayHistory.has(id)));
      if (dupes.length > 0) {
        return callback?.(dupPayload);
      }
    }

    if (replayIds.size > 0) {
      diagLog(`[clips] game ${roomCode}: ${replayIds.size} recycled clip(s) accepted (unplayed pool exhausted)`);
    }

    if (game.state !== STATES.LOBBY) {
      return callback?.({ error: 'Game already in progress' });
    }
    const connectedCount = game.players.filter(p => p.connected).length;
    if (connectedCount < config.MIN_PLAYERS) {
      return callback?.({ error: `Need at least ${config.MIN_PLAYERS} connected player${config.MIN_PLAYERS === 1 ? '' : 's'}` });
    }

    if (!game.startGame(roundList)) {
      return callback?.({ error: 'Player list changed — try again' });
    }

    if (publicGames.has(roomCode)) {
      publicGames.get(roomCode).state = 'in-progress';
    }

    // Add all clip IDs to usedClipIds (session) and the persistent history —
    // tracking continues even when repetition avoidance is turned off.
    for (const id of allClipIds) {
      game.usedClipIds.add(id);
    }
    clipPlayHistory.addClipIds(allClipIds);

    // Ensure dub timings are clamped against actual video duration before any
    // client receives them (lazy probe, cached + persisted for next time).
    const uniqueClipIds = [...new Set(allClipIds)];
    await Promise.all(uniqueClipIds.map(id => {
      const clip = clipLibrary.getClipById(id);
      return clip ? clipLibrary.ensureClamped(clip) : Promise.resolve();
    }));
    if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

    // Pre-generate thumbnails for all clips across all rounds (fire-and-forget)
    for (const clipId of uniqueClipIds) {
      clipLibrary.generateThumbnail(clipId, config.THUMBNAIL_CACHE_DIR);
    }

    const allRoundClips = collectAllRoundClips(roundList);
    const allClipsTotal = allRoundClips.reduce((sum, clips) => sum + clips.length, 0);

    // Track host video assigned rounds for same-video mode
    if (game.settings.sameVideoMode) {
      hostVideoAssignedRounds.set(roomCode, new Set());
    }

    if (game.settings.sameVideoMode) {
      // Same-video mode: skip compression entirely, emit host-video-assigned to host only
      const round = game.currentRoundData;
      const clip = clipLibrary.getClipById(round.assignments[0].clipId);
      if (clip) {
        const hostVideoAssigned = hostVideoAssignedRounds.get(roomCode) || new Set();
        hostVideoAssigned.add(game.currentRound);
        hostVideoAssignedRounds.set(roomCode, hostVideoAssigned);

        const videoUrl = await resolveClipVideoUrl(clip, game.settings);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

        io.to(game.hostId).emit('host-video-assigned', {
          clipId: clip.id,
          name: clip.name,
          packName: getClipPackName(clip),
          videoUrl,
          srtUrl: `/api/clips/${encodeURIComponent(clip.id)}/srt`,
          metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
          dubTimings: clip.dubSegments.map(d => ({
            startMs: d.startMs,
            endMs: d.endMs,
            durationMs: d.durationMs,
          })),
          totalDubMs: clip.totalDubMs,
          subtitleSegments: getSubtitleSegments(clip),
          round: game.currentRound,
          replayCount: game.settings.videoReplayCount || 2,
        });
      }
      // Players wait for host to trigger dub phase
      emitDubPhaseToRoom(roomCode, game, { waitingForHost: true });
    } else {
      // Normal mode: compression + per-player clip-assigned
      if (config.COMPRESSION_ENABLED && allClipsTotal > 0) {
        const round1ClipCount = allRoundClips[0]?.length || 0;
        io.to(game.hostId).emit('compression:started', { round: 1, total: round1ClipCount });

        // Start compression for ALL clips across ALL rounds (priority = round index)
        const roundDoneCounts = new Array(allRoundClips.length).fill(0);
        const roundTotals = allRoundClips.map(rc => rc.length);
        const roundPromises = allRoundClips.map((roundClips, rIdx) =>
          roundClips.map(clip =>
            videoCompressor.queueCompression(clip, rIdx).then(result => {
              if (!isRoomFlowCurrent(roomCode, flow)) return result;
              roundDoneCounts[rIdx]++;
              const roundNum = rIdx + 1;

              // Only emit progress for round 1 (the modal tracks round 1)
              if (rIdx === 0) {
                const pct = Math.round((roundDoneCounts[rIdx] / roundTotals[rIdx]) * 100);
                io.to(game.hostId).emit('compression:progress', {
                  done: roundDoneCounts[rIdx],
                  total: roundTotals[rIdx],
                  progress: pct,
                  round: roundNum,
                });
              }

              if (result.success) {
                io.to(game.hostId).emit('compression:done', {
                  clipId: result.clipId,
                  ratio: result.ratio,
                  compressedSize: result.compressedSize,
                  round: roundNum,
                });
              } else {
                if (!roundCompressionFailures.has(roomCode)) {
                  roundCompressionFailures.set(roomCode, []);
                }
                roundCompressionFailures.get(roomCode).push({
                  round: roundNum,
                  clipId: result.clipId,
                  error: result.error,
                });
              }
              return result;
            })
          )
        );

        // Store future rounds' promises for use in next-round
        if (roundPromises.length > 1) {
          roundCompressionPromises.set(roomCode, roundPromises.slice(1));
        }

        // Wait only for round 1
        let round1Results = await Promise.all(roundPromises[0]);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
        let round1Failed = round1Results.filter(r => !r.success);

        // Replace failed round 1 clips
        if (round1Failed.length > 0) {
          const replacements = await replaceFailedClips(roomCode, game, 1, round1Failed, flow);
          if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
          round1Results = [...round1Results.filter(r => r.success), ...replacements];
          round1Failed = round1Results.filter(r => !r.success);
        }

        if (round1Failed.length > 0) {
          io.to(game.hostId).emit('compression:failed', {
            round: 1,
            failed: round1Failed.map(f => ({ clipId: f.clipId, error: f.error })),
          });
          return callback?.({ error: 'compression_failed', failedClips: round1Failed.map(f => f.clipId) });
        }

        io.to(game.hostId).emit('compression:complete', { round: 1 });
      } else if (allRoundClips.length > 0) {
        // Compression disabled — just emit complete
        io.to(game.hostId).emit('compression:complete', { round: 1 });
      }

      // Normal mode: emit per-player clip-assigned
      await emitClipAssigned(roomCode, game, flow);
      if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

      emitDubPhaseToRoom(roomCode, game);
    }

    if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

    // Return shuffled playback orders so the host can match queue order
    const playbackOrders = game.rounds.map(r => r.playbackOrder);

    callback?.({ success: true, playbackOrders });

    if (!game.settings.sameVideoMode) {
      setupDubPhaseTimer(roomCode, game);
    }
  });

  socket.on('submit-recording', async ({ roomCode, recordingPath }, callback) => {
    const game = games.get(roomCode);
    if (!game) return callback?.({ error: 'Game not found' });

    if (game.state !== STATES.DUB && game.state !== STATES.PLAYBACK) {
      return callback?.({ error: 'Recording phase is over' });
    }

    const resolvedRecordingPath = resolveRecordingPath(recordingPath);
    if (!resolvedRecordingPath) {
      return callback?.({ error: 'Invalid recording path' });
    }

    if (game.submitRecording(socket.id, resolvedRecordingPath)) {
      // Start transcription if enabled
      if (game.settings.transcribeEnabled) {
        const transcribePromise = transcribe(resolvedRecordingPath, game.settings.transcribeModel, game.settings.transcribeUseCuda)
          .then(segments => {
            const round = game.currentRoundData;
            if (round) {
              const assignment = round.assignments.find(a => a.playerId === socket.id);
              if (assignment) assignment.transcriptSegments = segments;
            }
            return segments;
          });
        if (!pendingTranscriptions.has(roomCode)) pendingTranscriptions.set(roomCode, []);
        pendingTranscriptions.get(roomCode).push(transcribePromise);
      }

      // Start audio normalization if enabled
      if (game.settings.audioNormalizeEnabled !== false) {
        const audioPromise = processRecordingAudio(resolvedRecordingPath, game.settings);
        if (!pendingAudioProcessing.has(roomCode)) pendingAudioProcessing.set(roomCode, []);
        pendingAudioProcessing.get(roomCode).push(audioPromise);
      }

      io.to(roomCode).emit('recording-submitted', { playerId: socket.id });
      callback?.({ success: true });

      if (game.state === STATES.DUB && !game._paused && game.allRecordingsSubmitted()) {
        transitionDubToPlayback(roomCode);
      }
    } else {
      callback?.({ error: 'Already submitted or player not found' });
    }
  });

  socket.on('recording-started', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game) return;
    game.startRecording(socket.id);
  });

  socket.on('recording-completed', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game) return;
    if (!game.completeRecording(socket.id)) return;

    // If grace period is active, immediately tell this player to submit
    const timers = gameTimers.get(roomCode);
    if (timers && timers.graceTimeout) {
      io.to(socket.id).emit('submit-pending-recording');
    }
  });

  socket.on('submit-audience-sfx', async ({ roomCode, recordingPath, type }, callback) => {
    const game = games.get(roomCode);
    if (!game) return callback?.({ error: 'Game not found' });
    if (game.state !== STATES.DUB) return callback?.({ error: 'Not in dub phase' });
    if (!game.settings.audienceSfxEnabled) return callback?.({ error: 'Audience SFX disabled' });

    const member = game.audience.find(a => a.id === socket.id);
    if (!member) return callback?.({ error: 'Not an audience member' });
    if (!AWARD_TYPES.includes(type)) return callback?.({ error: 'Invalid award type' });

    // Validate the path stays inside recordings/ before probing it.
    const absPath = resolveRecordingPath(recordingPath);
    if (!absPath) return callback?.({ error: 'Invalid recording path' });
    if (!fs.existsSync(absPath)) return callback?.({ error: 'File not found' });

    let isSilent = false;
    try {
      isSilent = await new Promise((resolve) => {
        const proc = spawn(config.FFMPEG_PATH, [
          '-i', absPath, '-af', 'volumedetect', '-f', 'null', '-'
        ]);
        let stderr = '';
        proc.stderr.on('data', d => { stderr += d.toString(); });
        proc.on('close', () => {
          const match = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
          if (!match) return resolve(false);
          resolve(parseFloat(match[1]) < -40);
        });
        proc.on('error', () => resolve(false));
      });
    } catch (e) {
      isSilent = false;
    }

    if (isSilent) {
      try { fs.unlinkSync(absPath); } catch (e) {}
      return callback?.({ success: true, rejected: true });
    }

    // Update progress — remove old URL if re-recording
    const progress = getSfxProgress(roomCode, socket.id);
    if (progress[type]) {
      const urls = roomAudienceSfx.get(roomCode);
      if (urls && urls[type]) {
        const idx = urls[type].indexOf(progress[type]);
        if (idx !== -1) urls[type].splice(idx, 1);
      }
    }

    progress[type] = absPath;
    if (!roomAudienceSfx.has(roomCode)) roomAudienceSfx.set(roomCode, { wtf: [], eww: [], love: [] });
    roomAudienceSfx.get(roomCode)[type].push(absPath);

    callback?.({ success: true });
  });

  socket.on('skip-player-recording', async ({ roomCode, playerId }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    game.skipRecording(playerId);
    io.to(roomCode).emit('player-recording-skipped', { playerId });

    if (!game._paused && game.allRecordingsSubmitted()) {
      transitionDubToPlayback(roomCode);
    }
  });

  socket.on('start-playback', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    game.setState(STATES.PLAYBACK);
    io.to(roomCode).emit('playback-started', { gameState: game.toPublic() });
  });

  socket.on('end-playback', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    if (game._paused) return;

    const connectedPlayers = game.players.filter(p => p.connected);
    const skipVoting = connectedPlayers.length < 3;

    if (skipVoting) {
      // Skip voting, go straight to results
      clearGameTimers(roomCode);
      const results = game.calculateResults();
      game.setState(STATES.RESULTS);
      io.to(roomCode).emit('round-results', { results, gameState: game.toPublic(), votingSkipped: true });
    } else {
      game.votingEverEnabled = true;
      game.setState(STATES.VOTING);
      const round = game.currentRoundData;
      const activeAssignments = round.assignments.filter(a => !a.skipped && game.players.some(p => p.id === a.playerId));
      const playbackOrder = round.playbackOrder ? round.playbackOrder.filter(pid => activeAssignments.some(a => a.playerId === pid)) : [];
      io.to(roomCode).emit('voting-open', {
        timer: game.settings.voteTimer,
        gameState: game.toPublic(),
        assignments: activeAssignments.map(a => {
          const player = game.players.find(p => p.id === a.playerId);
          return {
            playerId: a.playerId,
            playerName: player.name,
            clipId: a.clipId,
            transcriptText: a.transcriptSegments?.map(s => s.text).filter(Boolean).join(' ') || null,
          };
        }),
        playbackOrder,
      });

      // Server-side vote timeout — auto-advance to results (only if voteTimer > 0)
      clearGameTimers(roomCode);
      game._phaseStartTime = Date.now();
      const timers = gameTimers.get(roomCode) || {};
      if (game.settings.voteTimer > 0) {
        timers.voteTimeout = setTimeout(() => {
          const g = games.get(roomCode);
          if (!g || g.state !== STATES.VOTING) return;
          const results = g.calculateResults();
          g.setState(STATES.RESULTS);
          io.to(roomCode).emit('round-results', { results, gameState: g.toPublic() });
        }, game.settings.voteTimer * 1000);
      }
      gameTimers.set(roomCode, timers);
    }
  });

  socket.on('vote-update', ({ roomCode, bestPlayerId, bonusType, bonusPlayerId }, callback) => {
    const game = games.get(roomCode);
    if (!game) return callback?.({ error: 'Game not found' });

    if (game.updateVote(socket.id, { bestPlayerId, bonusType, bonusPlayerId })) {
      callback?.({ success: true });

      // Broadcast live tally if enabled (delta only — single vote)
      if (game.settings.liveTally) {
        const v = game.currentRoundData?.votes.find(vv => vv.voterId === socket.id);
        const voter = game.players.find(p => p.id === socket.id) || game.audience.find(a => a.id === socket.id);
        const { votesIn, total } = liveTallyTotals(game);
        io.to(roomCode).emit('vote-delta', {
          votesIn,
          total,
          vote: {
            voterId: socket.id,
            voterName: voter?.name || 'Unknown',
            bestPlayerId: v?.bestPlayerId || null,
            bonusType: v?.bonusType || null,
            bonusPlayerId: v?.bonusPlayerId || null,
          },
        });
      }
    } else {
      callback?.({ error: 'Invalid vote' });
    }
  });

  socket.on('end-voting', ({ roomCode }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    // Ending the phase is an explicit host action, so it must always work. It
    // also clears any lingering pause — including the silent one Replay Clips
    // uses to freeze the timer while the host re-watches the dubs. Without this,
    // Replay Clips → End Voting silently did nothing (end-voting was rejected
    // while `_paused`) and the round could not be ended from that screen.
    game._paused = false;
    delete game._pausedRemaining;
    delete game._pausedPhase;

    clearGameTimers(roomCode);
    const results = game.calculateResults();
    game.setState(STATES.RESULTS);
    io.to(roomCode).emit('round-results', { results, gameState: game.toPublic() });

    // Phase-aware: show compression failures for next round during RESULTS (safe)
    if (game.currentRound < game.totalRounds) {
      checkAndEmitCompressionFailures(roomCode, game, game.currentRound + 1);
    }

    callback?.({ success: true });
  });

  socket.on('vote-submit', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.state !== STATES.VOTING) return;

    game.submitVote(socket.id);

    const round = game.currentRoundData;
    const player = game.players.find(p => p.id === socket.id);
    const audienceMember = game.audience.find(a => a.id === socket.id);
    const voterName = player?.name || audienceMember?.name || 'Unknown';
    let connectedCount = game.players.filter(p => p.connected).length;
    if (game.settings.waitForAudienceVotes) connectedCount += game.audience.filter(a => a.connected).length;
    let submittedCount = 0;
    for (const vid of round.voteSubmitted) {
      if (game.players.some(p => p.id === vid) || (game.settings.waitForAudienceVotes && game.audience.some(a => a.id === vid))) {
        submittedCount++;
      }
    }
    io.to(roomCode).emit('vote-submitted', {
      voterId: socket.id,
      voterName,
      submittedCount,
      totalCount: connectedCount,
    });

    if (!game._paused && game.allVotesSubmitted()) {
      clearGameTimers(roomCode);
      const results = game.calculateResults();
      game.setState(STATES.RESULTS);
      io.to(roomCode).emit('round-results', { results, gameState: game.toPublic() });

      if (game.currentRound < game.totalRounds) {
        checkAndEmitCompressionFailures(roomCode, game, game.currentRound + 1);
      }
    }
  });

  socket.on('next-round', async ({ roomCode }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    if (game._paused) return callback?.({ error: 'Game is paused' });
    const flow = currentRoomFlow(roomCode);

    if (game.currentRound >= game.totalRounds) {
      if (!game.votingEverEnabled) {
        game.setState(STATES.GAME_OVER);
        io.to(roomCode).emit('game-over', { gameState: game.toPublic(), votingSkipped: true, winnerSong: pickRandomWinnerSong() });
        return callback?.({ success: true, gameOver: true });
      }
      const awards = game.calculateAwards();
      game.setState(STATES.AWARDS);
      io.to(roomCode).emit('game-awards', { awards, soundEffects: getAwardSoundEffects(roomCode), gameState: game.toPublic() });
      return callback?.({ success: true, awards: true });
    }

    if (!game.advanceToNextRound()) {
      return callback?.({ error: 'Cannot advance' });
    }

    // Pre-generate thumbnails for this round's clips (fire-and-forget)
    {
      const round = game.currentRoundData;
      if (round) {
        const seen = new Set();
        for (const a of round.assignments) {
          if (!seen.has(a.clipId)) {
            seen.add(a.clipId);
            clipLibrary.generateThumbnail(a.clipId, config.THUMBNAIL_CACHE_DIR);
          }
        }
      }
    }

    if (game.settings.sameVideoMode) {
      // Same-video mode: skip compression, emit host-video-assigned to host only
      const round = game.currentRoundData;
      const clip = clipLibrary.getClipById(round.assignments[0].clipId);
      if (clip) {
        const hostVideoAssigned = hostVideoAssignedRounds.get(roomCode) || new Set();
        hostVideoAssigned.add(game.currentRound);
        hostVideoAssignedRounds.set(roomCode, hostVideoAssigned);

        const videoUrl = await resolveClipVideoUrl(clip, game.settings);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

        io.to(game.hostId).emit('host-video-assigned', {
          clipId: clip.id,
          name: clip.name,
          packName: getClipPackName(clip),
          videoUrl,
          srtUrl: `/api/clips/${encodeURIComponent(clip.id)}/srt`,
          metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
          dubTimings: clip.dubSegments.map(d => ({
            startMs: d.startMs,
            endMs: d.endMs,
            durationMs: d.durationMs,
          })),
          totalDubMs: clip.totalDubMs,
          subtitleSegments: getSubtitleSegments(clip),
          round: game.currentRound,
          replayCount: game.settings.videoReplayCount || 2,
        });
      }
      // Players wait for host to trigger dub phase
      emitDubPhaseToRoom(roomCode, game, { waitingForHost: true });
      if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
      callback?.({ success: true });
    } else {
      // Normal mode: wait for pre-started compression for this round (if any)
      const storedPromises = roundCompressionPromises.get(roomCode);
      const roundIndex = game.currentRound - 2; // 0-based index in stored array (round 2 = [0])
      if (storedPromises && storedPromises[roundIndex]) {
        const results = await Promise.all(storedPromises[roundIndex]);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
        const failed = results.filter(r => !r.success);
        if (failed.length > 0) {
          const replacements = await replaceFailedClips(roomCode, game, game.currentRound, failed, flow);
          if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
          const stillFailed = replacements.filter(r => !r.success);
          if (stillFailed.length > 0) {
            io.to(game.hostId).emit('compression:failed', {
              round: game.currentRound,
              failed: stillFailed.map(f => ({ clipId: f.clipId, error: f.error })),
            });
            return callback?.({ error: 'compression_failed', failedClips: stillFailed.map(f => f.clipId) });
          }
        }
      }

      await emitClipAssigned(roomCode, game, flow);
      if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

      emitDubPhaseToRoom(roomCode, game);
      callback?.({ success: true });

      setupDubPhaseTimer(roomCode, game);
    }
  });

  socket.on('request-player-names', ({ roomCode }, callback) => {
    const game = games.get(roomCode);
    if (!game) return callback?.({});
    const names = {};
    for (const p of game.players) {
      names[p.id] = p.name;
    }
    callback?.(names);
  });

  socket.on('end-game', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    clearGameTimers(roomCode);
    clearTokensForRoom(roomCode);
    delete game._pendingPauseRequest;
    roundCompressionPromises.delete(roomCode);
    roundCompressionFailures.delete(roomCode);
    hostVideoAssignedRounds.delete(roomCode);
    hostDubStartedRounds.delete(roomCode);
    cleanupAudienceSfx(roomCode);
    publicGames.delete(roomCode);
    const ht = hostDisconnectTimers.get(roomCode);
    if (ht) { clearTimeout(ht); hostDisconnectTimers.delete(roomCode); }
    io.to(roomCode).emit('game-ended');
    games.delete(roomCode);
    roomFlowGeneration.delete(roomCode);
  });

  socket.on('end-awards', ({ roomCode }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    clearGameTimers(roomCode);
    game.setState(STATES.GAME_OVER);
    io.to(roomCode).emit('game-over', { gameState: game.toPublic(), votingSkipped: false, winnerSong: pickRandomWinnerSong() });
    callback?.({ success: true });
  });

  socket.on('kick-player', ({ roomCode, targetId }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    const player = game.players.find(p => p.id === targetId);
    if (!player) {
      // Check if target is an audience member
      const audienceMember = game.audience.find(a => a.id === targetId);
      if (audienceMember) {
        game.addKickedPlayer(audienceMember.playerUuid, audienceMember.name);
        kickedPlayerSockets.set(audienceMember.playerUuid, targetId);
        io.to(targetId).emit('kicked');
        reapAudienceMember(game, roomCode, targetId, game.currentRoundData);
        io.to(roomCode).emit('lobby-update', game.toPublic());
      }
      return;
    }

    clearTokenForPlayer(targetId);
    kickedPlayerSockets.set(player.playerUuid, targetId);

    if (game.state === STATES.LOBBY) {
      // Existing lobby behavior
      game.addKickedPlayer(player.playerUuid, player.name);
      io.to(targetId).emit('kicked');
      game.kickPlayer(targetId);
      io.to(roomCode).emit('lobby-update', game.toPublic());
    } else {
      // In-game kick
      game.kickDuringGame(targetId);
      io.to(targetId).emit('kicked');
      io.to(roomCode).emit('player-kicked', { playerId: targetId, gameState: game.toPublic() });

      // Check if game can advance after removal
      if (!game._paused && game.state === STATES.DUB && game.allRecordingsSubmitted()) {
        transitionDubToPlayback(roomCode);
      } else if (!game._paused && game.state === STATES.VOTING && game.allVotesSubmitted()) {
        clearGameTimers(roomCode);
        const results = game.calculateResults();
        game.setState(STATES.RESULTS);
        io.to(roomCode).emit('round-results', { results, gameState: game.toPublic() });
        if (game.currentRound < game.totalRounds) {
          checkAndEmitCompressionFailures(roomCode, game, game.currentRound + 1);
        }
      }
    }
  });

  socket.on('amnesty-kick', ({ roomCode, playerUuid }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    game.removeKickedPlayer(playerUuid);
    const sockId = kickedPlayerSockets.get(playerUuid);
    if (sockId) {
      io.to(sockId).emit('kicked-revoked');
      kickedPlayerSockets.delete(playerUuid);
    }
    io.to(roomCode).emit('lobby-update', game.toPublic());
  });

  socket.on('get-game-state', ({ roomCode }, callback) => {
    const game = games.get(roomCode?.toUpperCase());
    callback(game ? { exists: true, gameState: game.toPublic() } : { exists: false });
  });

  // Pausing only makes sense while a timed phase is running. Accept it during
  // DUB / PLAYBACK / VOTING and reject it anywhere else (LOBBY, RESULTS, AWARDS,
  // GAME_OVER), so a stray Space press or a stale client can never leave
  // `_paused` set with no timer to resume — which would then block every
  // transition guard on the next phase/game.
  const PAUSABLE_STATES = new Set([STATES.DUB, STATES.PLAYBACK, STATES.VOTING]);

  socket.on('pause-game', ({ roomCode, silent }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    if (!PAUSABLE_STATES.has(game.state)) return;
    // Silent pause belongs exclusively to the voting-phase Replay Clips flow:
    // it freezes the timer without a pause overlay so the host can re-watch dubs.
    // Allowing it during DUB would silently freeze the recording clock.
    if (silent && game.state !== STATES.VOTING) return;

    clearGameTimers(roomCode);
    game._paused = true;

    let remaining = 0;
    let phase = '';
    if (game.state === STATES.DUB && game._graceStartTime) {
      const elapsed = (Date.now() - game._graceStartTime) / 1000;
      remaining = Math.max(0, GRACE_TIMER_SECONDS - elapsed);
      phase = 'grace';
    } else if (game.state === STATES.DUB && game._phaseStartTime && game.settings.recordTimer > 0) {
      const elapsed = (Date.now() - game._phaseStartTime) / 1000;
      remaining = Math.max(0, game.settings.recordTimer - elapsed);
      phase = 'dub';
    } else if (game.state === STATES.VOTING && game._phaseStartTime) {
      const elapsed = (Date.now() - game._phaseStartTime) / 1000;
      remaining = Math.max(0, game.settings.voteTimer - elapsed);
      phase = 'voting';
    }
    game._pausedRemaining = remaining;
    game._pausedPhase = phase;

    if (!silent) {
      io.to(roomCode).emit('game-paused', { state: game.state, remaining: Math.ceil(remaining), gameState: game.toPublic() });
    }
  });

  socket.on('resume-game', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;

    game._paused = false;
    const remaining = game._pausedRemaining || 0;
    const phase = game._pausedPhase || '';
    delete game._pausedRemaining;
    delete game._pausedPhase;
    game._phaseStartTime = Date.now();

    if (game.state === STATES.DUB && game.allRecordingsSubmitted()) {
      clearGameTimers(roomCode);
      delete game._graceStartTime;
      transitionDubToPlayback(roomCode);
      io.to(roomCode).emit('game-resumed', { state: game.state, timer: 0 });
      return;
    }
    if (game.state === STATES.VOTING && game.allVotesSubmitted()) {
      clearGameTimers(roomCode);
      const results = game.calculateResults();
      game.setState(STATES.RESULTS);
      io.to(roomCode).emit('round-results', { results, gameState: game.toPublic() });
      io.to(roomCode).emit('game-resumed', { state: game.state, timer: 0 });
      return;
    }

    if (remaining > 0) {
      if (phase === 'grace') {
        const timers = gameTimers.get(roomCode) || {};
        timers.graceTimeout = setTimeout(() => {
          const g = games.get(roomCode);
          if (!g || g.state !== STATES.DUB) return;
          const r2 = g.currentRoundData;
          if (!r2) return;
          delete g._graceStartTime;
          for (const a of r2.assignments) {
            if (!a.submitted) g.skipRecording(a.playerId);
          }
          transitionDubToPlayback(roomCode);
          gameTimers.delete(roomCode);
        }, remaining * 1000);
        gameTimers.set(roomCode, timers);
      } else if (phase === 'dub' || game.state === STATES.DUB) {
        const timers = gameTimers.get(roomCode) || {};
        timers.dubTimeout = setTimeout(() => {
          onDubTimerExpiry(roomCode);
        }, remaining * 1000);
        gameTimers.set(roomCode, timers);
      } else if (phase === 'voting' || game.state === STATES.VOTING) {
        const timers = gameTimers.get(roomCode) || {};
        timers.voteTimeout = setTimeout(() => {
          const g = games.get(roomCode);
          if (!g || g.state !== STATES.VOTING) return;
          const results = g.calculateResults();
          g.setState(STATES.RESULTS);
          io.to(roomCode).emit('round-results', { results, gameState: g.toPublic() });
        }, remaining * 1000);
        gameTimers.set(roomCode, timers);
      }
    }

    io.to(roomCode).emit('game-resumed', { state: game.state, timer: Math.ceil(remaining) });
  });

  socket.on('request-pause', ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game) return;
    if (game._paused) return;
    if (game._pauseRequestDenied.has(socket.id)) return;
    if (game._pendingPauseRequest) return;

    game._pendingPauseRequest = socket.id;
    const player = game.players.find(p => p.id === socket.id);
    io.to(game.hostId).emit('pause-requested', {
      playerId: socket.id,
      playerName: player?.name || 'Unknown',
    });
  });

  socket.on('reject-pause', ({ roomCode, playerId }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;

    game._pauseRequestDenied.add(playerId);
    delete game._pendingPauseRequest;
    io.to(playerId).emit('pause-request-denied');
  });

  socket.on('new-game-same-players', async ({ roomCode, assignments, allAssignments, settings }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });
    const flow = beginRoomFlow(roomCode);

    clearGameTimers(roomCode);
    const oldUsedClipIds = new Set(game.usedClipIds);
    game.resetForNewGame();
    game.usedClipIds = oldUsedClipIds;
    if (applyHostSettings(game, settings)) {
      io.to(roomCode).emit('settings-updated', { settings: game.settings });
    }

    // Normalize to array of arrays
    const roundList = allAssignments || (assignments ? [assignments] : null);
    if (!roundList || !Array.isArray(roundList) || roundList.length === 0) {
      return callback?.({ error: 'No assignments provided' });
    }

    const allClipIds = roundList.flat().map(a => a.clipId);
    const historyEnabled = game.settings.avoidClipRepetition !== false;
    // See the matching note in start-game: assignments flagged `replay` are
    // deliberate recycled picks and bypass the history check only.
    const replayIds = new Set(roundList.flat().filter(a => a.replay).map(a => a.clipId));
    const dupPayload = {
      error: 'duplicate_clip',
      usedClipIds: Array.from(game.usedClipIds),
      clipPlayHistory: clipPlayHistory.getAll(),
    };
    if (allClipIds.length !== new Set(allClipIds).size) {
      return callback?.(dupPayload);
    }

    if (historyEnabled) {
      const dupes = allClipIds.filter(id => !replayIds.has(id) && (game.usedClipIds.has(id) || clipPlayHistory.has(id)));
      if (dupes.length > 0) {
        return callback?.(dupPayload);
      }
    }

    if (replayIds.size > 0) {
      diagLog(`[clips] game ${roomCode}: ${replayIds.size} recycled clip(s) accepted (unplayed pool exhausted)`);
    }

    if (game.state !== STATES.LOBBY) {
      return callback?.({ error: 'Game already in progress' });
    }
    const connectedCount = game.players.filter(p => p.connected).length;
    if (connectedCount < config.MIN_PLAYERS) {
      return callback?.({ error: `Need at least ${config.MIN_PLAYERS} connected player${config.MIN_PLAYERS === 1 ? '' : 's'}` });
    }

    if (!game.startGame(roundList)) {
      return callback?.({ error: 'Player list changed — try again' });
    }

    for (const id of allClipIds) {
      game.usedClipIds.add(id);
    }
    clipPlayHistory.addClipIds(allClipIds);

    // Ensure dub timings are clamped before any client receives them.
    await Promise.all([...new Set(allClipIds)].map(id => {
      const clip = clipLibrary.getClipById(id);
      return clip ? clipLibrary.ensureClamped(clip) : Promise.resolve();
    }));
    if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

    // Track host video assigned rounds for same-video mode
    if (game.settings.sameVideoMode) {
      hostVideoAssignedRounds.set(roomCode, new Set());
    }

    const allRoundClips = collectAllRoundClips(roundList);
    const allClipsTotal = allRoundClips.reduce((sum, clips) => sum + clips.length, 0);

    if (game.settings.sameVideoMode) {
      // Same-video mode: skip compression entirely, emit host-video-assigned to host only
      const round = game.currentRoundData;
      const clip = clipLibrary.getClipById(round.assignments[0].clipId);
      if (clip) {
        await clipLibrary.ensureClamped(clip);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
        const hostVideoAssigned = hostVideoAssignedRounds.get(roomCode) || new Set();
        hostVideoAssigned.add(game.currentRound);
        hostVideoAssignedRounds.set(roomCode, hostVideoAssigned);

        const videoUrl = await resolveClipVideoUrl(clip, game.settings);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

        io.to(game.hostId).emit('host-video-assigned', {
          clipId: clip.id,
          name: clip.name,
          packName: getClipPackName(clip),
          videoUrl,
          srtUrl: `/api/clips/${encodeURIComponent(clip.id)}/srt`,
          metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
          dubTimings: clip.dubSegments.map(d => ({
            startMs: d.startMs,
            endMs: d.endMs,
            durationMs: d.durationMs,
          })),
          totalDubMs: clip.totalDubMs,
          subtitleSegments: getSubtitleSegments(clip),
          round: game.currentRound,
          replayCount: game.settings.videoReplayCount || 2,
        });
      }
      // Players wait for host to trigger dub phase
      emitDubPhaseToRoom(roomCode, game, { waitingForHost: true });
    } else {
      // Normal mode: compression + per-player clip-assigned
      if (config.COMPRESSION_ENABLED && allClipsTotal > 0) {
        const round1ClipCount = allRoundClips[0]?.length || 0;
        io.to(game.hostId).emit('compression:started', { round: 1, total: round1ClipCount });

        const roundDoneCounts = new Array(allRoundClips.length).fill(0);
        const roundTotals = allRoundClips.map(rc => rc.length);
        const roundPromises = allRoundClips.map((roundClips, rIdx) =>
          roundClips.map(clip =>
            videoCompressor.queueCompression(clip, rIdx).then(result => {
              if (!isRoomFlowCurrent(roomCode, flow)) return result;
              roundDoneCounts[rIdx]++;
              const roundNum = rIdx + 1;

              if (rIdx === 0) {
                const pct = Math.round((roundDoneCounts[rIdx] / roundTotals[rIdx]) * 100);
                io.to(game.hostId).emit('compression:progress', {
                  done: roundDoneCounts[rIdx],
                  total: roundTotals[rIdx],
                  progress: pct,
                  round: roundNum,
                });
              }

              if (result.success) {
                io.to(game.hostId).emit('compression:done', {
                  clipId: result.clipId,
                  ratio: result.ratio,
                  compressedSize: result.compressedSize,
                  round: roundNum,
                });
              } else {
                if (!roundCompressionFailures.has(roomCode)) {
                  roundCompressionFailures.set(roomCode, []);
                }
                roundCompressionFailures.get(roomCode).push({
                  round: roundNum,
                  clipId: result.clipId,
                  error: result.error,
                });
              }
              return result;
            })
          )
        );

        if (roundPromises.length > 1) {
          roundCompressionPromises.set(roomCode, roundPromises.slice(1));
        }

        let round1Results = await Promise.all(roundPromises[0]);
        if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
        let round1Failed = round1Results.filter(r => !r.success);

        if (round1Failed.length > 0) {
          const replacements = await replaceFailedClips(roomCode, game, 1, round1Failed, flow);
          if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });
          round1Results = [...round1Results.filter(r => r.success), ...replacements];
          round1Failed = round1Results.filter(r => !r.success);
        }

        if (round1Failed.length > 0) {
          io.to(game.hostId).emit('compression:failed', {
            round: 1,
            failed: round1Failed.map(f => ({ clipId: f.clipId, error: f.error })),
          });
          return callback?.({ error: 'compression_failed', failedClips: round1Failed.map(f => f.clipId) });
        }

        io.to(game.hostId).emit('compression:complete', { round: 1 });
      }

      const playbackOrders = game.rounds.map(r => r.playbackOrder);
      await emitClipAssigned(roomCode, game, flow);
      if (!isRoomFlowCurrent(roomCode, flow)) return callback?.({ error: 'cancelled' });

      emitDubPhaseToRoom(roomCode, game);
      callback?.({ success: true, playbackOrders, customEmojiMap: game.customEmojiMap });

      setupDubPhaseTimer(roomCode, game);
    }
  });

  socket.on('back-to-lobby', ({ roomCode }, callback) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return callback?.({ error: 'Unauthorized' });

    // Supersede any in-flight start/next-round flow and stop its compression.
    // cancelAll() is process-wide (pre-existing behaviour), so this also clears
    // jobs from other rooms — acceptable while a single host runs one game.
    beginRoomFlow(roomCode);
    videoCompressor.cancelAll();

    clearGameTimers(roomCode);
    delete game._pendingPauseRequest;
    roundCompressionPromises.delete(roomCode);
    roundCompressionFailures.delete(roomCode);
    hostVideoAssignedRounds.delete(roomCode);
    hostDubStartedRounds.delete(roomCode);
    cleanupAudienceSfx(roomCode);
    const ht = hostDisconnectTimers.get(roomCode);
    if (ht) { clearTimeout(ht); hostDisconnectTimers.delete(roomCode); }

    game.resetForLobby();

    io.to(roomCode).emit('back-to-lobby', { gameState: game.toPublic() });
    callback?.({ success: true });
  });

  socket.on('shutdown-server', async ({ secret } = {}) => {
    if (secret !== HOST_SECRET) return;
    await notifyShutdown();

    // Clean up all recording files (keep `.failed` diagnostic evidence)
    try {
      const files = fs.readdirSync(config.RECORDINGS_DIR);
      let removed = 0;
      for (const file of files) {
        if (file.includes('.failed')) continue;
        const filePath = path.join(config.RECORDINGS_DIR, file);
        fs.unlinkSync(filePath);
        removed++;
      }
      console.log(`Cleaned up ${removed} recording files`);
    } catch (e) {
      console.warn('Failed to clean recordings:', e.message);
    }

    videoCompressor.cleanupCache();

    // Clear normalized (host playback) cache when deleteCacheOnShutdown is enabled
    if (videoCompressor.deleteCacheOnShutdown) {
      try {
        const files = fs.readdirSync(config.NORMALIZED_CACHE_DIR);
        let deleted = 0;
        for (const file of files) {
          if (file.endsWith('.mp4') || file.endsWith('.meta.json')) {
            fs.unlinkSync(path.join(config.NORMALIZED_CACHE_DIR, file));
            deleted++;
          }
        }
        console.log(`[normalize] Cleaned up ${deleted} cached normalized files`);
      } catch (e) {
        console.warn('[normalize] Cache cleanup failed:', e.message);
      }
    }

    await cleanupAndExit();
  });

  socket.on('compression:cancel', ({ roomCode }) => {
    const g = roomCode ? games.get(roomCode) : null;
    if (!g || g.hostId !== socket.id) return;

    // Cancel is a hard reset: supersede every in-flight flow first so their
    // post-await checks bail instead of re-emitting stale compression events.
    beginRoomFlow(roomCode);
    videoCompressor.cancelAll();

    g.resetForLobby();
    clearGameTimers(roomCode);
    // Reconnect tokens are deliberately kept: resetForLobby() retains the
    // player and audience memberships (and their names) on their existing
    // socket ids, so the tokens are still valid. Clearing them here left
    // everyone unable to reconnect and permanently holding their name.
    roundCompressionPromises.delete(roomCode);
    roundCompressionFailures.delete(roomCode);
    hostVideoAssignedRounds.delete(roomCode);
    hostDubStartedRounds.delete(roomCode);
    pendingTranscriptions.delete(roomCode);
    pendingAudioProcessing.delete(roomCode);
    io.to(roomCode).emit('back-to-lobby', { gameState: g.toPublic() });
    io.to(socket.id).emit('compression:cancelled');
  });

  socket.on('compression:retry', async ({ roomCode }) => {
    const game = games.get(roomCode);
    if (!game || game.hostId !== socket.id) return;
    const flow = currentRoomFlow(roomCode);

    const round = game.currentRoundData;
    if (!round) return;

    const clipsToRetry = [];
    for (const a of round.assignments) {
      const clip = clipLibrary.getClipById(a.clipId);
      if (!clip) continue;
      const cached = videoCompressor.getCachedInfo(clip.id, clip.videoPath);
      if (!cached) {
        clipsToRetry.push(clip);
      }
    }

    if (clipsToRetry.length === 0) return;

    io.to(game.hostId).emit('compression:started', { round: game.currentRound, total: clipsToRetry.length });

    const onProgress = (clipId, progress, done, total) => {
      if (!isRoomFlowCurrent(roomCode, flow)) return;
      if (clipId) {
        io.to(game.hostId).emit('compression:progress', { clipId, progress });
      }
      io.to(game.hostId).emit('compression:progress', { done, total, round: game.currentRound });
    };

    const result = await videoCompressor.compressBatch(clipsToRetry, onProgress);
    if (!isRoomFlowCurrent(roomCode, flow)) return;

    if (!result.success && result.failed.length > 0) {
      // Try replacing failed clips
      const failedAsResults = result.failed.map(f => ({ success: false, clipId: f.clipId, error: f.error }));
      const replacements = await replaceFailedClips(roomCode, game, game.currentRound, failedAsResults, flow);
      if (!isRoomFlowCurrent(roomCode, flow)) return;
      const stillFailed = replacements.filter(r => !r.success);

      if (stillFailed.length > 0) {
        io.to(game.hostId).emit('compression:failed', { round: game.currentRound, failed: stillFailed.map(f => ({ clipId: f.clipId, error: f.error })) });
        return;
      }

      // Emit done for successful replacements
      for (const r of replacements) {
        if (r.success) {
          io.to(game.hostId).emit('compression:done', { clipId: r.clipId, ratio: r.ratio, compressedSize: r.compressedSize });
        }
      }
    } else if (!result.success) {
      io.to(game.hostId).emit('compression:failed', { round: game.currentRound, failed: result.failed });
      return;
    }

    for (const r of result.results) {
      io.to(game.hostId).emit('compression:done', { clipId: r.clipId, ratio: r.ratio, compressedSize: r.compressedSize });
      // Clear from failure tracking
      const failures = roundCompressionFailures.get(roomCode);
      if (failures) {
        roundCompressionFailures.set(roomCode, failures.filter(f => f.clipId !== r.clipId));
      }
    }

    io.to(game.hostId).emit('compression:complete', { round: game.currentRound });

    // Continue the game flow: emit clip-assigned + dub-phase
    // Game state is already in DUB with round data populated from the initial start/advance
    await emitClipAssigned(roomCode, game, flow);
    if (!isRoomFlowCurrent(roomCode, flow)) return;

    emitDubPhaseToRoom(roomCode, game);

    setupDubPhaseTimer(roomCode, game);
  });

  socket.on('compression:decode-error', ({ roomCode, clipId }) => {
    const clip = clipLibrary.getClipById(clipId);
    if (!clip) return;
    const game = games.get(roomCode);
    if (!game) return;

    // Only a participant may report a decode error, and only for a clip that is
    // actually part of this game. Otherwise a remote client could force arbitrary
    // re-compression work on the host.
    const isParticipant = game.players.some(p => p.id === socket.id) ||
      (game.audience || []).some(a => a.id === socket.id);
    if (!isParticipant) return;
    const clipInGame = game.rounds.some(r => (r.assignments || []).some(a => a.clipId === clipId));
    if (!clipInGame) return;

    const cached = videoCompressor.getCachedInfo(clipId, clip.videoPath);
    if (cached && cached.status === 'not-beneficial') {
      console.log(`[COMPRESS] Skipping re-compression for ${clipId}: already not beneficial`);
      return;
    }

    console.log(`[COMPRESS] Client reported decode error for ${clipId}, triggering re-compression`);
    videoCompressor.recompress(clip).catch(err => {
      console.warn(`[COMPRESS] Re-compression from decode error failed for ${clipId}:`, err.message);
    });
  });

socket.on('reset-server', ({ secret } = {}) => {
    if (secret !== HOST_SECRET) return;
    for (const [rc] of games) {
      clearGameTimers(rc);
      clearTokensForRoom(rc);
      io.to(rc).emit('game-ended');
    }
    games.clear();
    videoCompressor.cancelAll();
    roomFlowGeneration.clear();
    roundCompressionPromises.clear();
    roundCompressionFailures.clear();
    hostVideoAssignedRounds.clear();
    hostDubStartedRounds.clear();
    for (const [, ht] of hostDisconnectTimers) clearTimeout(ht);
    hostDisconnectTimers.clear();
    for (const [, pt] of playerDisconnectTimers) clearTimeout(pt);
    playerDisconnectTimers.clear();
    kickedPlayerSockets.clear();
  });

  socket.on('disconnect', (reason) => {
    const connectedAt = socketConnectedAt.get(socket.id);
    const age = connectedAt ? Math.round((Date.now() - connectedAt) / 1000) : -1;
    socketConnectedAt.delete(socket.id);

    // Clean up kicked socket tracking
    for (const [uuid, sockId] of kickedPlayerSockets) {
      if (sockId === socket.id) kickedPlayerSockets.delete(uuid);
    }
    let logged = false;
    for (const [roomCode, game] of games) {
      if (game.hostId === socket.id) {
        diagLog(`[net] disconnect role=host room=${roomCode} reason=${reason} age=${age}s state=${game.state}`);
        logged = true;
        io.to(roomCode).emit('host-disconnected');
        const timer = setTimeout(() => {
          const g = games.get(roomCode);
          if (g && g.hostId === socket.id) {
            clearGameTimers(roomCode);
            clearTokensForRoom(roomCode);
            roundCompressionPromises.delete(roomCode);
            roundCompressionFailures.delete(roomCode);
            cleanupAudienceSfx(roomCode);
            games.delete(roomCode);
            roomFlowGeneration.delete(roomCode);
            console.log(`Game ${roomCode} ended (host disconnected & timed out)`);
          }
          hostDisconnectTimers.delete(roomCode);
        }, 60000);
        hostDisconnectTimers.set(roomCode, timer);
        break;
      }
      const player = game.players.find(p => p.id === socket.id);
      if (player) {
        diagLog(`[net] disconnect role=player room=${roomCode} name="${player.name}" reason=${reason} age=${age}s state=${game.state}`);
        logged = true;
        game.setConnected(socket.id, false);
        if (game._pendingPauseRequest === socket.id) {
          delete game._pendingPauseRequest;
        }
        const existingTimer = playerDisconnectTimers.get(socket.id);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          const g = games.get(roomCode);
          if (g) {
            io.to(roomCode).emit('player-disconnected', { playerId: socket.id, gameState: g.toPublic() });
          }
          playerDisconnectTimers.delete(socket.id);
        }, DISCONNECT_GRACE_MS);
        playerDisconnectTimers.set(socket.id, timer);
        break;
      }
      const audienceMember = game.audience.find(a => a.id === socket.id);
      if (audienceMember) {
        diagLog(`[net] disconnect role=audience room=${roomCode} name="${audienceMember.name}" reason=${reason} age=${age}s state=${game.state}`);
        logged = true;
        game.setAudienceConnected(socket.id, false);
        const existingTimer = playerDisconnectTimers.get(socket.id);
        if (existingTimer) clearTimeout(existingTimer);
        // Capture the round now: the game may advance during the grace period,
        // and the ballot to withdraw is the one from when they dropped.
        const roundAtDisconnect = game.currentRoundData;
        const timer = setTimeout(() => {
          const g = games.get(roomCode);
          // No-ops if they reconnected during the grace period.
          if (g && reapAudienceMember(g, roomCode, socket.id, roundAtDisconnect)) {
            io.to(roomCode).emit('lobby-update', g.toPublic());
          }
          playerDisconnectTimers.delete(socket.id);
        }, DISCONNECT_GRACE_MS);
        playerDisconnectTimers.set(socket.id, timer);
        break;
      }
    }
    if (!logged) {
      diagLog(`[net] disconnect role=none reason=${reason} age=${age}s`);
    }
  });
});

// ── Utility ─────────────────────────────────────────────────

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < config.ROOM_CODE_LENGTH; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
  } while (games.has(code));
  return code;
}

function getSubtitleSegments(clip) {
  try {
    const segments = parseSrt(clip.srtPath);
    return segments.map(s => ({
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs: s.durationMs,
      text: s.text,
      isDub: s.isDub,
      script: s.script,
    }));
  } catch {
    return [];
  }
}

// Tell every connected client the server is going away. engine.io flushes
// outbound packets on a later tick, so a bare emit() followed by immediate
// teardown (closing the http server, process.exit) can
// drop the packet — remote players then sit at the reconnect screen instead of
// landing on the login shell. Always await this before any shutdown step.
async function notifyShutdown() {
  try { io.emit('server-shutdown'); } catch {}
  await new Promise(resolve => setTimeout(resolve, 500));
}
function closeServers() {
  return new Promise(resolve => {
    server.close(() => {
      hostServer.close(resolve);
    });
    setTimeout(resolve, 4000);
  });
}

async function cleanupAndExit() {
  console.log('Cleaning up before shutdown...');

  // Notify connected clients so they can drop back to the login shell — this
  // drains before the server are killed below (see notifyShutdown).
  await notifyShutdown();

  for (const [roomCode] of games) {
    clearGameTimers(roomCode);
  }
  games.clear();
  roomFlowGeneration.clear();

  videoCompressor.cancelAll();
  roundCompressionPromises.clear();
  roundCompressionFailures.clear();
  for (const [, ht] of hostDisconnectTimers) clearTimeout(ht);
  hostDisconnectTimers.clear();
  for (const [, pt] of playerDisconnectTimers) clearTimeout(pt);
  playerDisconnectTimers.clear();

  console.log('Closing servers...');
  clipLibrary.flushDurationCache();
  clipLibrary.savePackIndex();
  await closeServers();

  process.exit(0);
}

process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);

// Persist any in-progress probe/clamp results on hard exit (e.g. window close).
process.on('exit', () => {
  try {
    clipLibrary.flushDurationCache();
    clipLibrary.savePackIndex();
  } catch {}
});

// ── Host proxy ─────────────────────────────────────────────

const hostProxy = createProxyMiddleware({
  target: `http://localhost:${options.port || config.PORT}`,
  changeOrigin: true,
  ws: true,
  pathFilter: ['/api', '/socket.io', '/lib', '/recordings', '/sound-effects', '/music'],
});

hostApp.get('/', (req, res) => res.redirect('/host'));
hostApp.use(hostProxy);

hostServer.on('upgrade', hostProxy.upgrade);

// ── Start ───────────────────────────────────────────────────

// Fetch full workshop catalog before accepting connections
fetchAllWorkshopItems().catch(e => {
  console.warn('[Workshop] Background fetch error:', e.message);
});

// Normalize stock award sound effects and music in the background (in place,
// manifest-tracked) so the servers can start listening immediately.
normalizeStockAudioAssets();

const listenPort = options.port || config.PORT;
const listenHostPort = options.hostPort || config.HOST_PORT;

server.on('error', (err) => {
  diagError(`[FATAL] Player server failed on port ${listenPort}: ${err.message} (code=${err.code})`);
  if (err.code === 'EADDRINUSE') {
    diagError(`[FATAL] Port ${listenPort} is already in use. Close the conflicting process or change the port, then restart.`);
  }
});
hostServer.on('error', (err) => {
  diagError(`[FATAL] Host server failed on port ${listenHostPort}: ${err.message} (code=${err.code})`);
  if (err.code === 'EADDRINUSE') {
    diagError(`[FATAL] Port ${listenHostPort} is already in use. Close the conflicting process or change the port, then restart.`);
  }
});

await new Promise(resolve => {
  server.listen(listenPort, () => {
    emitProgress('listen', 90, 'Server ready', null);
    console.log(`\n  🎬 Whacky Dub Server`);
    console.log(`  ─────────────────────`);
    console.log(`  Players:  ${useHttps ? 'https' : 'http'}://localhost:${listenPort}/player`);
    console.log(`  Host:     http://localhost:${listenHostPort}/host`);
    console.log(`  Clips:    ${libInfo.totalClips} across ${libInfo.totalPacks} packs\n`);
    diagLog(`[boot] Listening. Player: ${useHttps ? 'https' : 'http'}://localhost:${listenPort}/player`);
    diagLog(`[boot] Listening. Host: http://localhost:${listenHostPort}/host`);
    resolve();
  });
});

await new Promise(resolve => {
  // Host dashboard is local-only: binding to loopback means /api/host-secret can
  // never be fetched by another device on the LAN, which is what makes the
  // per-boot host secret an actual boundary. Players still reach port 3000.
  hostServer.listen(listenHostPort, '127.0.0.1', resolve);
});

// Register with tunnel daemon (always, including local mode)
await registerWithTunnelDaemon();

// Set this game as active
await setActiveGame();

emitProgress('ready', 100, 'Ready', null);
return { server, hostServer, io, clipLibrary, videoCompressor, config, notifyShutdown };

} // end startServer

module.exports = { startServer };

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
