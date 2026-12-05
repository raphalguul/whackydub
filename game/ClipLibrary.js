const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseSrt } = require('./SrtParser');

const THUMBNAIL_EXTS = ['.jpg', '.png', '.jpeg'];
const PREVIEW_NAMES = ['preview.jpg', 'preview.png', 'thumbnail.jpg', 'thumbnail.png'];
const DURATION_CACHE_FILENAME = 'clip-durations.json';
const PACK_INDEX_FILENAME = 'pack-index.json';
const SOURCE_PREFIX = { 'workshop': 'ws', 'base-game': 'base', 'custom': 'custom' };

class ClipLibrary {
  constructor(sources, cacheDir, ffmpegPath = 'ffmpeg') {
    this.sources = Array.isArray(sources) ? sources : [{ type: 'workshop', path: sources }];
    this.cacheDir = cacheDir;
    this.ffmpegPath = ffmpegPath;
    this.packs = [];
    this.clips = [];
    this._durationCache = null;
    this._durationCachePath = cacheDir ? path.join(cacheDir, DURATION_CACHE_FILENAME) : null;
    this._packIndexPath = cacheDir ? path.join(cacheDir, PACK_INDEX_FILENAME) : null;
    this._thumbPromises = new Map();
    this._packIndexLoaded = false;
    this._durationSaveTimer = null;
    this._ensurePromises = new Map();
    this._ffprobePath = null;
  }

  _loadDurationCache() {
    if (!this._durationCachePath) return {};

    let cached = {};
    try {
      const data = fs.readFileSync(this._durationCachePath, 'utf-8');
      cached = JSON.parse(data);
    } catch {
      cached = {};
    }

    const migrated = {};
    let migratedCount = 0;
    for (const [key, val] of Object.entries(cached)) {
      const slashIdx = key.indexOf('/');
      if (slashIdx > 0 && !key.includes(':') && /^\d+/.test(key.substring(0, slashIdx))) {
        const newKey = `ws:${key}`;
        migrated[newKey] = val;
        migratedCount++;
      } else {
        migrated[key] = val;
      }
    }
    this._durationCache = migrated;

    if (migratedCount > 0) {
      console.log(`[CLIPLIB] Migrated ${migratedCount} duration cache entries to ws: prefix`);
      this._saveDurationCache();
    }
    return this._durationCache;
  }

  _saveDurationCache() {
    if (!this._durationCachePath || !this._durationCache) return;
    try {
      const dir = path.dirname(this._durationCachePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this._durationCachePath, JSON.stringify(this._durationCache, null, 2));
    } catch (e) {
      console.error(`[CLIPLIB] Failed to save duration cache: ${e.message}`);
    }
  }

  _scheduleDurationCacheSave() {
    if (this._durationSaveTimer) return;
    this._durationSaveTimer = setTimeout(() => {
      this._durationSaveTimer = null;
      this._saveDurationCache();
    }, 1000);
  }

  flushDurationCache() {
    if (this._durationSaveTimer) {
      clearTimeout(this._durationSaveTimer);
      this._durationSaveTimer = null;
    }
    if (this._durationCache) this._saveDurationCache();
  }

  savePackIndex() {
    if (this.packs.length === 0) return;
    this._savePackIndex(this.packs);
  }

  _getFileMtimeMs(filePath) {
    try {
      const stat = fs.statSync(filePath);
      return stat.mtimeMs;
    } catch {
      return null;
    }
  }

  _isPackParent(dirPath) {
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const dirNames = new Set(entries.filter(e => e.isDirectory()).map(e => e.name.toLowerCase()));
      return dirNames.has('videoclips') && dirNames.has('subtitles');
    } catch {
      return false;
    }
  }

  // ── Pack Index Cache ─────────────────────────────────────

  _loadPackIndex() {
    if (!this._packIndexPath) return null;
    try {
      const data = fs.readFileSync(this._packIndexPath, 'utf-8');
      const index = JSON.parse(data);
      if (!index || !Array.isArray(index.sources) || !Array.isArray(index.packs) || index.packs.length === 0) return null;
      return index;
    } catch {
      return null;
    }
  }

  _savePackIndex(packsOverride) {
    if (!this._packIndexPath) return;
    try {
      const dir = path.dirname(this._packIndexPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const packs = packsOverride || this.packs;
      const sourceEntries = [];
      for (const source of this.sources) {
        if (!source.path) continue;
        sourceEntries.push({ type: source.type, path: source.path, mtimeMs: this._getFileMtimeMs(source.path) });
      }
      const packEntries = packs.map(p => ({
        id: p.id,
        source: p.source,
        displayName: p.displayName || null,
        clipCount: p.clips.length,
        path: p.path,
        previewFile: p.previewPath ? path.basename(p.previewPath) : null,
        videoDirMtime: this._getFileMtimeMs(path.join(p.path, 'videoclips')),
        subtitleDirMtime: this._getFileMtimeMs(path.join(p.path, 'subtitles')),
        clips: p.clips.map(c => ({
          id: c.id,
          name: c.name,
          videoPath: c.videoPath,
          srtPath: c.srtPath,
          thumbnailPath: c.thumbnailPath || null,
          dubSegments: c.dubSegments,
          totalDubMs: c.totalDubMs,
          durationMs: c.durationMs,
          dubCount: c.dubCount,
          hasDub: c.hasDub,
        })),
      }));
      const index = { sources: sourceEntries, packs: packEntries };
      const tmpPath = this._packIndexPath + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(index, null, 2));
      fs.renameSync(tmpPath, this._packIndexPath);
    } catch (e) {
      console.error(`[CLIPLIB] Failed to save pack index: ${e.message}`);
    }
  }

  // ── Scan ─────────────────────────────────────────────────

  /**
   * Synchronously restore packs from the pack-index cache. Fast (no SRT
   * parsing, no per-pack mtime checks beyond the cached source mtime), so the
   * server can serve cached data immediately while a full scan refreshes it
   * in the background.
   * @returns {number} Number of packs restored (0 if no usable cache)
   */
  tryRestoreCache() {
    const cachedIndex = this._loadPackIndex();
    if (!cachedIndex || !Array.isArray(cachedIndex.packs) || cachedIndex.packs.length === 0) return 0;

    const cacheBySource = new Map();
    for (const s of cachedIndex.sources || []) cacheBySource.set(`${s.type}|${s.path}`, s);
    const cacheByPackId = new Map();
    for (const p of cachedIndex.packs || []) cacheByPackId.set(p.id, p);

    const restored = [];
    const clipBuffer = [];
    let count = 0;

    for (const source of this.sources) {
      if (!source.path) continue;
      const cachedSource = cacheBySource.get(`${source.type}|${source.path}`);
      const sourceMtime = this._getFileMtimeMs(source.path);
      if (!cachedSource || sourceMtime === null || cachedSource.mtimeMs !== sourceMtime) continue;

      const prefix = SOURCE_PREFIX[source.type] || source.type;
      let packDirs = [];
      if (this._isPackParent(source.path)) {
        packDirs = [{ name: path.basename(source.path), fullPath: source.path }];
      } else {
        try {
          packDirs = fs.readdirSync(source.path, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => ({ name: d.name, fullPath: path.join(source.path, d.name) }));
        } catch { continue; }
      }

      for (const { name, fullPath } of packDirs) {
        const compoundId = `${prefix}:${name}`;
        if (restored.some(p => p.id === compoundId)) continue;
        const displayName = source.type === 'base-game' ? 'What the Dub Base Game' : null;
        const pack = this._tryRestorePack(cacheByPackId.get(compoundId), compoundId, fullPath, source.type, displayName);
        if (pack) {
          restored.push(pack);
          clipBuffer.push(...pack.clips);
          count++;
        }
      }
    }

    if (count > 0) {
      this.packs = restored;
      this.clips = clipBuffer;
      this._packIndexLoaded = true;
      console.log(`[CLIPLIB] Restored ${count} packs from cache (serving immediately)`);
    }
    return count;
  }

  /**
   * Build the clip library. Restores packs from the pack-index cache when
   * source mtimes match, otherwise re-scans the pack directories and parses
   * SRT files. Yields to the event loop periodically and reports progress so
   * the loading UI can show live feedback. Results are swapped in atomically
   * so callers never observe a half-built library.
   * @param {{ onProgress?: (p: { phase: string, current: number, total: number, detail: string|null }) => void }} [opts]
   * @returns {Promise<{ totalPacks: number, totalClips: number }>}
   */
  async scan({ onProgress } = {}) {
    const newPacks = [];
    const newClips = [];

    const report = (current, total, detail) => {
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'scan', current, total, detail });
      }
    };

    const cachedIndex = this._loadPackIndex();
    const cacheBySource = new Map();
    const cacheByPackId = new Map();
    if (cachedIndex) {
      for (const s of cachedIndex.sources || []) cacheBySource.set(`${s.type}|${s.path}`, s);
      for (const p of cachedIndex.packs || []) cacheByPackId.set(p.id, p);
    }
    let restoredPacks = 0;

    // Discover all pack directories up front so progress can report totals.
    const discoveredPacks = [];
    for (const source of this.sources) {
      if (!source.path) {
        if (source.type === 'base-game') {
          console.warn('[CLIPLIB] Base game path not configured — use Setup Wizard to detect it');
        }
        continue;
      }

      try {
        if (!fs.existsSync(source.path)) {
          console.warn(`[CLIPLIB] Source path does not exist (${source.type}): ${source.path}`);
          continue;
        }
      } catch (e) {
        console.warn(`[CLIPLIB] Cannot access source path (${source.type}): ${source.path} — ${e.message}`);
        continue;
      }

      const prefix = SOURCE_PREFIX[source.type] || source.type;

      let packDirs = [];
      if (this._isPackParent(source.path)) {
        packDirs = [{ name: path.basename(source.path), fullPath: source.path }];
      } else {
        try {
          packDirs = fs.readdirSync(source.path, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => ({ name: d.name, fullPath: path.join(source.path, d.name) }));
        } catch (e) {
          console.error(`[CLIPLIB] Cannot read source path (${source.type}): ${source.path}`);
          continue;
        }
      }

      for (const pd of packDirs) {
        if (!this._isPackParent(pd.fullPath)) continue;
        discoveredPacks.push({ name: pd.name, fullPath: pd.fullPath, prefix, source });
      }
    }

    const totalPacks = discoveredPacks.length;
    report(0, totalPacks, `Found ${totalPacks} packs`);

    const seenPackIds = new Set();
    for (let i = 0; i < discoveredPacks.length; i++) {
      const { name, fullPath, prefix, source } = discoveredPacks[i];
      const compoundId = `${prefix}:${name}`;
      if (seenPackIds.has(compoundId)) continue;
      seenPackIds.add(compoundId);

      const displayName = source.type === 'base-game' ? 'What the Dub Base Game' : null;

      const cachedSource = cacheBySource.get(`${source.type}|${source.path}`);
      const sourceMtime = this._getFileMtimeMs(source.path);
      const cacheUsable = cachedSource && sourceMtime !== null && cachedSource.mtimeMs === sourceMtime;

      let pack = null;
      if (cacheUsable) {
        pack = this._tryRestorePack(cacheByPackId.get(compoundId), compoundId, fullPath, source.type, displayName);
        if (pack) restoredPacks++;
      }
      if (!pack) {
        pack = this._scanPack(compoundId, fullPath, source.type, displayName);
      }
      if (pack) {
        newPacks.push(pack);
        newClips.push(...pack.clips);
      }

      report(
        i + 1,
        totalPacks,
        pack
          ? `Pack ${i + 1}/${totalPacks}: ${pack.displayName || name} (${pack.clips.length} clips)`
          : `Pack ${i + 1}/${totalPacks}: ${name} (no clips)`
      );

      // Yield to the event loop so the splash screen can paint and the app
      // stays responsive during a cold first-run scan.
      if (i % 10 === 9) {
        await new Promise(r => setImmediate(r));
      }
    }

    // Atomic swap — callers never see a half-built library.
    this.packs = newPacks;
    this.clips = newClips;

    if (restoredPacks > 0) {
      this._packIndexLoaded = true;
      console.log(`[CLIPLIB] Restored ${restoredPacks}/${this.packs.length} packs from pack index cache`);
    }

    this._savePackIndex(this.packs);
    console.log(`[CLIPLIB] Scan complete: ${this.packs.length} packs, ${this.clips.length} clips`);

    return {
      totalPacks: this.packs.length,
      totalClips: this.clips.length,
    };
  }

  _tryRestorePack(cached, packId, packPath, sourceType, displayName) {
    if (!cached || !Array.isArray(cached.clips) || cached.clips.length === 0) return null;
    if (cached.source !== sourceType) return null;

    const videoDir = path.join(packPath, 'videoclips');
    const subtitleDir = path.join(packPath, 'subtitles');
    try {
      if (!fs.existsSync(videoDir) || !fs.existsSync(subtitleDir)) return null;
      // Adding/removing/replacing clip files updates the folder mtime, so
      // matching both dir mtimes is enough to trust the cached metadata.
      if (this._getFileMtimeMs(videoDir) !== cached.videoDirMtime) return null;
      if (this._getFileMtimeMs(subtitleDir) !== cached.subtitleDirMtime) return null;
    } catch {
      return null;
    }

    const clips = [];
    for (const c of cached.clips) {
      if (!c || typeof c !== 'object') return null;
      if (!Array.isArray(c.dubSegments)) return null;
      clips.push({
        id: c.id,
        packId,
        name: c.name,
        videoPath: c.videoPath,
        srtPath: c.srtPath,
        thumbnailPath: c.thumbnailPath && fs.existsSync(c.thumbnailPath) ? c.thumbnailPath : null,
        dubSegments: c.dubSegments,
        totalDubMs: c.totalDubMs,
        durationMs: c.durationMs,
        dubCount: c.dubCount,
        hasDub: c.hasDub,
      });
    }

    if (clips.length === 0) return null;

    let previewPath = null;
    if (cached.previewFile) {
      const pp = path.join(packPath, cached.previewFile);
      if (fs.existsSync(pp)) previewPath = pp;
    }

    return { id: packId, path: packPath, source: sourceType, displayName, clips, previewPath };
  }

  removePack(packId) {
    this.packs = this.packs.filter(p => p.id !== packId);
    this.clips = this.clips.filter(c => c.packId !== packId);
  }

  _scanPack(packId, packPath, sourceType, displayName) {
    const videoDir = path.join(packPath, 'videoclips');
    const subtitleDir = path.join(packPath, 'subtitles');
    const thumbnailDir = path.join(packPath, 'thumbnails');

    if (!fs.existsSync(videoDir) || !fs.existsSync(subtitleDir)) return null;

    let mp4Files;
    try {
      mp4Files = fs.readdirSync(videoDir).filter(f => f.toLowerCase().endsWith('.mp4'));
    } catch {
      return null;
    }

    const clips = [];
    for (const mp4 of mp4Files) {
      const baseName = mp4.slice(0, -4);
      const srtFile = baseName + '.srt';
      const srtPath = path.join(subtitleDir, srtFile);

      if (!fs.existsSync(srtPath)) continue;

      let thumbnailPath = null;
      for (const ext of THUMBNAIL_EXTS) {
        const tp = path.join(thumbnailDir, baseName + ext);
        if (fs.existsSync(tp)) {
          thumbnailPath = tp;
          break;
        }
      }

      let segments = [];
      try {
        segments = parseSrt(srtPath);
      } catch (e) {
        console.warn(`Failed to parse SRT: ${srtPath}`);
        continue;
      }

      const dubSegments = segments.filter(s => s.isDub);
      const totalDubMs = dubSegments.reduce((sum, s) => sum + s.durationMs, 0);
      const durationMs = segments.reduce((max, s) => s.endMs > max ? s.endMs : max, 0);

      clips.push({
        id: `${packId}/${baseName}`,
        packId,
        name: baseName,
        videoPath: path.join(videoDir, mp4),
        srtPath,
        thumbnailPath,
        dubSegments,
        totalDubMs,
        durationMs,
        dubCount: dubSegments.length,
        hasDub: dubSegments.length > 0,
      });
    }

    if (clips.length === 0) return null;

    let previewPath = null;
    for (const name of PREVIEW_NAMES) {
      const pp = path.join(packPath, name);
      if (fs.existsSync(pp)) {
        previewPath = pp;
        break;
      }
    }

    return {
      id: packId,
      path: packPath,
      source: sourceType || 'workshop',
      displayName: displayName || null,
      clips,
      previewPath,
    };
  }

  getClipById(id) {
    return this.clips.find(c => c.id === id) || null;
  }

  async clampDubTimings(concurrency = 4) {
    const toProcess = this.clips.filter(c => c.hasDub);
    if (toProcess.length === 0) return;

    const cache = this._loadDurationCache();
    let cachedHits = 0;
    const needProbe = [];

    for (const clip of toProcess) {
      const entry = cache[clip.id];
      if (entry) {
        const currentMtime = this._getFileMtimeMs(clip.videoPath);
        if (currentMtime !== null && entry.mtimeMs === currentMtime && entry.videoPath === clip.videoPath) {
          this._applyClamping(clip, entry.videoDurationMs);
          cachedHits++;
          continue;
        }
      }
      needProbe.push(clip);
    }

    if (cachedHits > 0) {
      console.log(`[CLIPLIB] Duration cache: ${cachedHits} hits, ${needProbe.length} need ffprobe`);
    }

    if (needProbe.length === 0) {
      console.log(`[CLIPLIB] All ${toProcess.length} clip durations resolved from cache.`);
      return;
    }

    console.log(`[CLIPLIB] Probing ${needProbe.length} videos (concurrency=${concurrency})...`);
    let done = 0;
    const queue = [...needProbe];
    const report = () => {
      done++;
      if (done % 100 === 0 || done === needProbe.length) {
        console.log(`[CLIPLIB] Probed ${done}/${needProbe.length} clips`);
      }
    };
    const workers = Array.from({ length: concurrency }, () => this._clampWorker(queue, report, cache));
    await Promise.all(workers);
    this._saveDurationCache();
    console.log(`[CLIPLIB] Done. Clamped dub timings for ${toProcess.length} clips.`);
  }

  _applyClamping(clip, videoDurationMs) {
    if (videoDurationMs === null) {
      clip._clampAttempted = true;
      return;
    }
    for (const seg of clip.dubSegments) {
      if (seg.endMs > videoDurationMs) {
        seg.endMs = videoDurationMs;
        seg.durationMs = Math.max(0, seg.endMs - seg.startMs);
      }
    }
    clip.totalDubMs = clip.dubSegments.reduce((sum, s) => sum + s.durationMs, 0);
    clip.durationMs = Math.min(clip.durationMs, videoDurationMs);
    clip._clamped = true;
  }

  async ensureClamped(clip) {
    if (!clip || !clip.hasDub || clip._clamped || clip._clampAttempted) return clip;

    if (this._ensurePromises.has(clip.id)) {
      return this._ensurePromises.get(clip.id);
    }

    const promise = (async () => {
      const cache = this._loadDurationCache();
      const entry = cache[clip.id];
      if (entry) {
        const currentMtime = this._getFileMtimeMs(clip.videoPath);
        if (currentMtime !== null && entry.mtimeMs === currentMtime && entry.videoPath === clip.videoPath) {
          this._applyClamping(clip, entry.videoDurationMs);
          return clip;
        }
      }
      const videoDurationMs = await this._getVideoDurationMsAsync(clip.videoPath);
      if (videoDurationMs !== null) {
        this._applyClamping(clip, videoDurationMs);
        const mtimeMs = this._getFileMtimeMs(clip.videoPath);
        if (mtimeMs !== null) {
          cache[clip.id] = { videoDurationMs, mtimeMs, videoPath: clip.videoPath };
          this._scheduleDurationCacheSave();
        }
      } else {
        clip._clampAttempted = true;
      }
      return clip;
    })();

    this._ensurePromises.set(clip.id, promise);
    const cleanup = () => this._ensurePromises.delete(clip.id);
    promise.then(cleanup, cleanup);
    return promise;
  }

  _getFFprobePath() {
    if (this._ffprobePath) return this._ffprobePath;
    const ffmpeg = this.ffmpegPath || 'ffmpeg';
    if (ffmpeg !== 'ffmpeg' && /ffmpeg/i.test(path.basename(ffmpeg))) {
      const candidate = path.join(
        path.dirname(ffmpeg),
        path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe')
      );
      if (fs.existsSync(candidate)) {
        this._ffprobePath = candidate;
        return candidate;
      }
    }
    this._ffprobePath = 'ffprobe';
    return this._ffprobePath;
  }

  _getVideoDurationMsAsync(videoPath) {
    return new Promise((resolve) => {
      const proc = spawn(this._getFFprobePath(), [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ], { windowsHide: true });

      const timer = setTimeout(() => {
        proc.kill();
        resolve(null);
      }, 10000);

      let stdout = '';
      proc.stdout.on('data', (d) => { stdout += d; });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) { resolve(null); return; }
        const durSec = parseFloat(stdout.trim());
        resolve(isNaN(durSec) ? null : Math.round(durSec * 1000));
      });
      proc.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }

  async _clampWorker(queue, report, cache) {
    while (queue.length > 0) {
      const clip = queue.shift();
      if (!clip) break;
      const videoDurationMs = await this._getVideoDurationMsAsync(clip.videoPath);
      if (videoDurationMs !== null) {
        this._applyClamping(clip, videoDurationMs);
        const mtimeMs = this._getFileMtimeMs(clip.videoPath);
        if (mtimeMs !== null) {
          cache[clip.id] = { videoDurationMs, mtimeMs, videoPath: clip.videoPath };
          this._scheduleDurationCacheSave();
        }
      }
      report();
    }
  }

  generateThumbnail(id, cacheDir) {
    const clip = this.getClipById(id);
    if (!clip) return null;

    const safePackId = clip.packId.replace(/[\\/:*?"<>|]/g, '_');
    const thumbDir = path.join(cacheDir, safePackId);
    const thumbPath = path.join(thumbDir, clip.name + '.jpg');

    if (fs.existsSync(thumbPath)) {
      clip.thumbnailPath = thumbPath;
      return Promise.resolve(thumbPath);
    }

    if (this._thumbPromises.has(id)) {
      return this._thumbPromises.get(id);
    }

    const promise = this._doGenerateThumbnail(id, cacheDir, clip, thumbDir, thumbPath);
    this._thumbPromises.set(id, promise);
    const cleanup = () => this._thumbPromises.delete(id);
    promise.then(cleanup, cleanup);
    return promise;
  }

  async _doGenerateThumbnail(id, cacheDir, clip, thumbDir, thumbPath) {
    if (!fs.existsSync(thumbDir)) {
      fs.mkdirSync(thumbDir, { recursive: true });
    }

    let seekSec = 2;
    if (clip.dubSegments.length > 0) {
      seekSec = Math.max(0, clip.dubSegments[0].startMs / 1000);
    }

    const trySeek = (seek) => new Promise((resolve) => {
      const proc = spawn(this.ffmpegPath, [
        '-y',
        '-ss', String(seek),
        '-i', clip.videoPath,
        '-vframes', '1',
        '-q:v', '2',
        thumbPath,
      ], { windowsHide: true });

      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += d; });

      proc.on('close', (code) => {
        if (code !== 0 || !fs.existsSync(thumbPath)) {
          resolve({ ok: false, code, stderr });
        } else {
          resolve({ ok: true });
        }
      });

      proc.on('error', (err) => {
        resolve({ ok: false, code: -1, stderr: err.message });
      });
    });

    let result = await trySeek(seekSec);
    if (!result.ok && seekSec !== 0) {
      console.warn(`[THUMBNAIL] Retrying ${id} with seek=0 (code ${result.code})`);
      result = await trySeek(0);
    }

    if (!result.ok) {
      console.warn(`[THUMBNAIL] Failed for ${id} (code ${result.code}): ${result.stderr.slice(-300)}`);
      return null;
    }

    clip.thumbnailPath = thumbPath;
    return thumbPath;
  }

  getClipsFromPacks(packIds) {
    const set = new Set(packIds);
    return this.clips.filter(c => set.has(c.packId));
  }

  getFilteredClips(packIds, minDubMs) {
    let filtered = packIds && packIds.length > 0
      ? this.getClipsFromPacks(packIds)
      : [...this.clips];
    filtered = filtered.filter(c => c.hasDub);
    if (minDubMs > 0) {
      filtered = filtered.filter(c => c.totalDubMs >= minDubMs);
    }
    return filtered;
  }
}

module.exports = ClipLibrary;