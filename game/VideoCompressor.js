const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

class VideoCompressor {
  constructor(options = {}) {
    this.cacheDir = options.cacheDir || path.join(process.cwd(), 'cache', 'compressed');
    this.maxConcurrent = options.maxConcurrent || 2;
    this.ffmpegPath = options.ffmpegPath || 'ffmpeg';
    this._ffprobePath = null;
    this.defaultPreset = options.defaultPreset || 'fast';
    this.timeoutMs = options.timeoutMs || 300000;
    this.retryPreset = options.retryPreset || 'veryfast';
    this.enabled = options.enabled !== false;
        this.deleteCacheOnShutdown = !!options.deleteCacheOnShutdown;
    this.audioNormalizeEnabled = options.audioNormalizeEnabled !== false;
    this.audioTargetLufs = options.audioTargetLufs ?? -20;

    this.queue = [];
    this.running = 0;
    this.jobs = new Map();
    this.onProgressCallback = null;
    this._pendingRecompression = new Set();
    this._pendingQueue = [];
    this._draining = false;
    // Bumped by cancelAll(). Every queued/running job captures the generation
    // it started under and aborts (instead of retrying) once it changes.
    this._generation = 0;

    this._ensureCacheDir();
  }

  _ensureCacheDir() {
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  _sanitizeClipId(clipId) {
    return clipId.replace(/[/\\:*?"<>|]/g, '_');
  }

  _getCachePaths(clipId) {
    const sanitized = this._sanitizeClipId(clipId);
    return {
      video: path.join(this.cacheDir, `${sanitized}.mp4`),
      meta: path.join(this.cacheDir, `${sanitized}.meta.json`),
    };
  }

  _getSourceMtime(sourcePath) {
    try {
      return fs.statSync(sourcePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  isCachedAndValid(clipId, sourcePath) {
    if (!this.enabled) return false;

    const { video, meta } = this._getCachePaths(clipId);
    if (!fs.existsSync(meta)) return false;

    try {
      const metaData = JSON.parse(fs.readFileSync(meta, 'utf-8'));

      if (metaData.status === 'not-beneficial') {
        return true;
      }

      if (!fs.existsSync(video)) return false;

      const currentMtime = this._getSourceMtime(sourcePath);

      if (metaData.sourceMtime !== currentMtime) {
        console.log(`[COMPRESS] Cache invalid: source mtime changed for ${clipId}`);
        return false;
      }

      if (metaData.compressedSize >= metaData.originalSize) {
        console.log(`[COMPRESS] Cache invalid: compressed not smaller for ${clipId}`);
        return false;
      }

      return true;
    } catch (e) {
      console.warn(`[COMPRESS] Cache meta read failed for ${clipId}:`, e.message);
      return false;
    }
  }

  getCachedInfo(clipId, sourcePath) {
    const { video, meta } = this._getCachePaths(clipId);
    if (!fs.existsSync(meta)) return null;

    try {
      const metaData = JSON.parse(fs.readFileSync(meta, 'utf-8'));

      if (sourcePath) {
        try {
          const currentSize = fs.statSync(sourcePath).size;
          if (currentSize !== metaData.originalSize) {
            console.log(`[COMPRESS] Cache invalid: source size changed for ${clipId} (was ${metaData.originalSize}, now ${currentSize})`);
            this._cleanupOutput(video, meta);
            return null;
          }
        } catch {
          this._cleanupOutput(video, meta);
          return null;
        }
      }

      if (metaData.status === 'not-beneficial') {
        return {
          path: null,
          compressedSize: metaData.compressedSize,
          originalSize: metaData.originalSize,
          ratio: metaData.ratio,
          status: 'not-beneficial',
        };
      }

      if (!fs.existsSync(video)) return null;

      return {
        path: video,
        compressedSize: metaData.compressedSize,
        originalSize: metaData.originalSize,
        ratio: metaData.ratio,
        status: 'done',
      };
    } catch {
      return null;
    }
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

  _validateOutput(outputPath) {
    return new Promise((resolve) => {
      const ffprobe = spawn(this._getFFprobePath(), [
        '-v', 'error',
        '-show_entries', 'stream=codec_type',
        '-of', 'csv=p=0',
        outputPath,
      ]);
      let stderr = '';
      ffprobe.stderr.on('data', (d) => { stderr += d; });
      let stdout = '';
      ffprobe.stdout.on('data', (d) => { stdout += d; });
      ffprobe.on('close', (code) => {
        if (code !== 0) {
          console.warn(`[COMPRESS] Validation ffprobe failed (code ${code}): ${stderr.slice(-200)}`);
          resolve(false);
          return;
        }
        const hasVideo = stdout.split('\n').some(line => line.trim() === 'video');
        if (!hasVideo) console.warn(`[COMPRESS] Validation: no video stream found in ${outputPath}`);
        resolve(hasVideo);
      });
      ffprobe.on('error', (err) => {
        console.warn(`[COMPRESS] Validation spawn error:`, err.message);
        resolve(false);
      });
    });
  }

  _runFfmpeg(sourcePath, outputPath, preset, bitrate, durationSec, clip, audioFilter = null) {
    return new Promise((resolve) => {
      const args = VideoCompressor.getFfmpegArgs(sourcePath, outputPath, preset, bitrate, audioFilter);
      const proc = spawn(this.ffmpegPath, args, { windowsHide: true });
      let stderr = '';
      let progress = 0;

      const timeout = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve({ success: false, error: `Timeout after ${this.timeoutMs}ms` });
      }, this.timeoutMs);

      proc.stdout.on('data', (data) => {
        const lines = data.toString().split('\n');
        for (const line of lines) {
          const p = this._parseProgress(line, durationSec);
          if (p !== null && p > progress) {
            progress = p;
            if (this.onProgressCallback) {
              this.onProgressCallback(clip.id, progress);
            }
          }
        }
      });

      proc.stderr.on('data', (data) => {
        stderr += data;
      });

      proc.on('close', (code) => {
        clearTimeout(timeout);
        this.jobs.delete(clip.id);
        if (code === 0) {
          resolve({ success: true });
        } else {
          const errMsg = stderr.slice(-2000);
          console.error(`[COMPRESS] Failed: ${clip.id} (code ${code}): ${errMsg}`);
          resolve({ success: false, error: `ffmpeg exited with code ${code}: ${errMsg}` });
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        this.jobs.delete(clip.id);
        resolve({ success: false, error: `Process error: ${err.message}` });
      });

      this.jobs.set(clip.id, { proc, timeout, clip });
    });
  }

  _finalize(clip, outputPath, metaPath, sourcePath, originalSize, durationSec, preset) {
    const compressedSize = fs.statSync(outputPath).size;
    const ratio = compressedSize / originalSize;
    const isBeneficial = compressedSize < originalSize;

    const metaData = {
      clipId: clip.id,
      version: 2,
      sourcePath,
      sourceMtime: this._getSourceMtime(sourcePath),
      originalSize,
      compressedSize,
      ratio,
      durationSec,
      preset,
      createdAt: new Date().toISOString(),
      status: isBeneficial ? 'done' : 'not-beneficial',
    };

    fs.writeFileSync(metaPath, JSON.stringify(metaData, null, 2));

    if (!isBeneficial) {
      this._cleanupOutput(outputPath);
    }

    console.log(`[COMPRESS ${new Date().toISOString().slice(11, 23)}] Done: ${clip.id} (${(originalSize / 1024 / 1024).toFixed(1)}MB -> ${(compressedSize / 1024 / 1024).toFixed(1)}MB, ${(ratio * 100).toFixed(1)}%)`);

    return {
      success: true,
      clipId: clip.id,
      path: outputPath,
      originalSize,
      compressedSize,
      ratio,
      preset,
      status: metaData.status,
    };
  }

  static getFfmpegArgs(inputPath, outputPath, preset = 'fast', bitrate = '500k', audioFilter = null) {
    const args = [
      '-y',
      '-i', inputPath,
      '-c:v', 'libx264',
      '-profile:v', 'baseline',
      '-level', '3.0',
      '-preset', preset,
      '-tune', 'zerolatency',
      '-b:v', bitrate,
      '-maxrate', '600k',
      '-bufsize', '1000k',
      '-vf', 'scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2',
    ];

    if (audioFilter) {
      args.push('-af', audioFilter);
      args.push('-ar', '44100');
    }

    args.push(
      '-c:a', 'aac',
      '-b:a', '64k',
      '-ac', '1',
      '-movflags', '+faststart',
      '-progress', 'pipe:1',
      '-nostats',
      outputPath,
    );

    return args;
  }

  _parseProgress(line, durationSec) {
    const match = line.match(/out_time_ms=(\d+)/);
    if (match && durationSec > 0) {
      const currentMs = parseInt(match[1], 10);
      return Math.min(100, Math.round((currentMs / 1000 / durationSec) * 100));
    }
    return null;
  }

  _getDurationSec(sourcePath) {
    return new Promise((resolve) => {
      const ffprobe = spawn(this._getFFprobePath(), [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        sourcePath,
      ]);

      let output = '';
      ffprobe.stdout.on('data', (data) => { output += data; });
      ffprobe.on('close', () => {
        const dur = parseFloat(output.trim());
        resolve(isNaN(dur) ? 0 : dur);
      });
      ffprobe.on('error', () => resolve(0));
    });
  }

  _getCachedMeanVolume(metaPath, sourcePath) {
    try {
      if (!fs.existsSync(metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      if (meta.meanVolume !== undefined && meta.meanVolume !== null && meta.sourcePath === sourcePath && meta.sourceMtime === this._getSourceMtime(sourcePath)) {
        return meta.meanVolume;
      }
    } catch {}
    return null;
  }

  _getMeanVolume(sourcePath) {
    return new Promise((resolve, reject) => {
      const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const args = [
        '-i', sourcePath,
        '-af', 'volumedetect',
        '-vn', '-sn', '-dn',
        '-f', 'null',
        nullDevice,
      ];
      const proc = spawn(this.ffmpegPath, args, { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (data) => { stderr += data; });
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`volumedetect failed: ${stderr.slice(-500)}`));
          return;
        }
        const match = stderr.match(/mean_volume:\s*([-.\d]+)\s*dB/);
        if (match) {
          resolve(parseFloat(match[1]));
        } else {
          reject(new Error('Could not parse mean_volume from volumedetect output'));
        }
      });
      proc.on('error', reject);
    });
  }

  _measureLoudness(sourcePath, targetLufs) {
    return new Promise((resolve) => {
      const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const af = `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=false:print_format=json`;
      const proc = spawn(this.ffmpegPath, ['-i', sourcePath, '-vn', '-sn', '-dn', '-af', af, '-f', 'null', nullDevice], { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += d; });
      proc.on('close', (code) => {
        if (code !== 0) { resolve(null); return; }
        const m = stderr.match(/\{[\s\S]*\}/);
        if (!m) { resolve(null); return; }
        try {
          const d = JSON.parse(m[0]);
          const n = (v) => parseFloat(Array.isArray(v) ? v[0] : v);
          const rec = {
            // First-pass dynamic loudnorm reports input_* keys; linear passes use measured_*
            measured_I: n(d.measured_I ?? d.input_i),
            measured_LRA: n(d.measured_LRA ?? d.input_lra),
            measured_TP: n(d.measured_TP ?? d.input_tp),
            measured_thresh: n(d.measured_thresh ?? d.input_thresh),
            target_offset: n(d.target_offset),
          };
          if ([rec.measured_I, rec.measured_LRA, rec.measured_TP, rec.measured_thresh].some((v) => !Number.isFinite(v))) {
            resolve(null);
            return;
          }
          resolve(rec);
        } catch {
          resolve(null);
        }
      });
      proc.on('error', () => resolve(null));
    });
  }

  async _buildNormalizeAudioFilter(sourcePath) {
    const targetLufs = this.audioTargetLufs;
    const measured = await this._measureLoudness(sourcePath, targetLufs);
    if (measured) {
      const q = (v) => Number(Number(v).toFixed(3));
      return {
        filter: `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=true:measured_I=${q(measured.measured_I)}:measured_LRA=${q(measured.measured_LRA)}:measured_TP=${q(measured.measured_TP)}:measured_thresh=${q(measured.measured_thresh)}:offset=${q(measured.target_offset)},alimiter=limit=0.95:attack=5:release=50`,
        twoPass: true,
      };
    }
    return {
      filter: `acompressor=threshold=0.251:ratio=2.0:attack=10:release=100,loudnorm=I=${targetLufs}:LRA=7:TP=-1:linear=false,alimiter=limit=0.95:attack=5:release=50`,
      twoPass: false,
    };
  }

  async compressClip(clip, preset = this.defaultPreset, generation = this._generation) {
    const isCancelled = () => generation !== this._generation;
    const cancelledError = () => new Error('cancelled');
    if (isCancelled()) throw cancelledError();

    this._ensureCacheDir();
    const { video: outputPath, meta: metaPath } = this._getCachePaths(clip.id);
    const sourcePath = clip.videoPath;
    const originalSize = fs.statSync(sourcePath).size;
    const durationSec = await this._getDurationSec(sourcePath);
    if (isCancelled()) throw cancelledError();

    const audioFilter = this.audioNormalizeEnabled
      ? (await this._buildNormalizeAudioFilter(sourcePath)).filter
      : null;
    if (isCancelled()) throw cancelledError();
    if (this.audioNormalizeEnabled) {
      console.log(`[COMPRESS] Normalizing ${clip.id} (${this.audioTargetLufs} LUFS)`);
    }

    console.log(`[COMPRESS ${new Date().toISOString().slice(11, 23)}] Starting: ${clip.id} (${(originalSize / 1024 / 1024).toFixed(1)}MB, ${durationSec.toFixed(1)}s, preset=${preset})`);

    // Attempt 1: default bitrate (500k)
    const result1 = await this._runFfmpeg(sourcePath, outputPath, preset, '500k', durationSec, clip, audioFilter);

    if (result1.success) {
      const valid = await this._validateOutput(outputPath);
      if (isCancelled()) throw cancelledError();
      if (valid) {
        return this._finalize(clip, outputPath, metaPath, sourcePath, originalSize, durationSec, preset);
      }
      console.warn(`[COMPRESS] Validation failed for ${clip.id}, retrying with 300k bitrate`);
      this._cleanupOutput(outputPath, metaPath);
    } else {
      console.warn(`[COMPRESS] ffmpeg failed for ${clip.id} (${result1.error}), retrying with 300k bitrate`);
      this._cleanupOutput(outputPath, metaPath);
    }

    if (isCancelled()) throw cancelledError();

    // Attempt 2: lower bitrate (300k)
    const result2 = await this._runFfmpeg(sourcePath, outputPath, preset, '300k', durationSec, clip, audioFilter);

    if (isCancelled()) throw cancelledError();
    if (result2.success) {
      const valid = await this._validateOutput(outputPath);
      if (isCancelled()) throw cancelledError();
      if (valid) {
        return this._finalize(clip, outputPath, metaPath, sourcePath, originalSize, durationSec, preset);
      }
      console.error(`[COMPRESS] Both attempts failed validation for ${clip.id} — source may be corrupt`);
      this._cleanupOutput(outputPath, metaPath);
    }

    throw new Error(`Compression failed for ${clip.id}: source file may be corrupt (ffmpeg/validation failed after retry)`);
  }

  _cleanupOutput(...paths) {
    for (const p of paths) {
      if (p && fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  }

  async recompress(clip) {
    if (this._pendingRecompression.has(clip.id)) return;
    this._pendingRecompression.add(clip.id);
    try {
      const { video, meta } = this._getCachePaths(clip.id);
      this._cleanupOutput(video, meta);
      return await this.compressClip(clip, this.defaultPreset, this._generation);
    } finally {
      this._pendingRecompression.delete(clip.id);
    }
  }

  async compressBatch(clips, onProgress) {
    if (!this.enabled) {
      console.log('[COMPRESS] Disabled, skipping batch');
      return { success: true, results: [], failed: [] };
    }

    this.onProgressCallback = onProgress;
    const generation = this._generation;
    const isCancelled = () => generation !== this._generation;
    const results = [];
    const failed = [];

    const toCompress = [];
    for (const clip of clips) {
      if (this.isCachedAndValid(clip.id, clip.videoPath)) {
        const info = this.getCachedInfo(clip.id, clip.videoPath);
        console.log(`[COMPRESS] Cache hit: ${clip.id}`);
        results.push({ success: true, clipId: clip.id, cached: true, ...info });
      } else {
        toCompress.push(clip);
      }
    }

    if (toCompress.length === 0) {
      return { success: true, results, failed: [] };
    }

    console.log(`[COMPRESS] Batch: ${toCompress.length} clips to compress (max ${this.maxConcurrent} concurrent)`);

    let completed = 0;
    const total = toCompress.length;

    const processQueue = async () => {
      while (toCompress.length > 0 && this.running < this.maxConcurrent) {
        if (isCancelled()) break;
        const clip = toCompress.shift();
        this.running++;

        try {
          const result = await this.compressClip(clip, this.defaultPreset, generation);
          if (isCancelled()) break;
          result.cached = false;
          results.push(result);
        } catch (err) {
          if (isCancelled()) break;
          console.log(`[COMPRESS] Retrying ${clip.id} with ${this.retryPreset}...`);
          try {
            const result = await this.compressClip(clip, this.retryPreset, generation);
            if (isCancelled()) break;
            result.cached = false;
            result.retry = true;
            results.push(result);
          } catch (err2) {
            failed.push({ clipId: clip.id, error: isCancelled() ? 'cancelled' : err2.message });
          }
        } finally {
          this.running--;
          completed++;
          if (this.onProgressCallback) {
            this.onProgressCallback(null, Math.round((completed / total) * 100), completed, total);
          }
          processQueue();
        }
      }
    };

    await processQueue();

    while (this.running > 0) {
      await new Promise(r => setTimeout(r, 100));
    }

    const allSuccess = failed.length === 0;
    console.log(`[COMPRESS] Batch complete: ${results.length}/${total} succeeded, ${failed.length} failed`);

    return { success: allSuccess, results, failed };
  }

  queueCompression(clip, priority = 0) {
    if (!this.enabled) return Promise.resolve({ success: false, error: 'disabled' });

    if (this.isCachedAndValid(clip.id, clip.videoPath)) {
      return Promise.resolve({ success: true, cached: true, ...this.getCachedInfo(clip.id, clip.videoPath) });
    }

    return new Promise((resolve) => {
      this._pendingQueue.push({ clip, priority, resolve, generation: this._generation });
      this._pendingQueue.sort((a, b) => a.priority - b.priority);
      this._drainQueue();
    });
  }

  _drainQueue() {
    if (this._draining) return;
    this._draining = true;

    const step = () => {
      while (this._pendingQueue.length > 0 && this.running < this.maxConcurrent) {
        const item = this._pendingQueue.shift();
        this.running++;
        this._processItem(item).finally(() => {
          this.running--;
          step();
        });
      }
      this._draining = false;
    };

    step();
  }

  async _processItem(item) {
    const isCancelled = () => item.generation !== this._generation;
    const cancelled = () => ({ success: false, clipId: item.clip.id, error: 'cancelled' });

    if (isCancelled()) { item.resolve(cancelled()); return; }

    try {
      const result = await this.compressClip(item.clip, this.defaultPreset, item.generation);
      item.resolve(isCancelled() ? cancelled() : result);
    } catch (err) {
      if (isCancelled()) { item.resolve(cancelled()); return; }
      console.log(`[COMPRESS] Queue retry ${item.clip.id} with ${this.retryPreset}...`);
      try {
        const result = await this.compressClip(item.clip, this.retryPreset, item.generation);
        if (isCancelled()) { item.resolve(cancelled()); return; }
        result.retry = true;
        item.resolve(result);
      } catch (err2) {
        item.resolve(isCancelled() ? cancelled() : { success: false, clipId: item.clip.id, error: err2.message });
      }
    }
  }

  cancelAll() {
    // Invalidate every queued/running job first so a killed ffmpeg process
    // cannot trigger the normal retry path (which used to keep compressing
    // after the host clicked Cancel).
    this._generation++;
    for (const [clipId, job] of this.jobs) {
      try {
        job.proc.kill('SIGKILL');
        clearTimeout(job.timeout);
        console.log(`[COMPRESS] Cancelled: ${clipId}`);
      } catch {}
    }
    this.jobs.clear();
    for (const item of this._pendingQueue) {
      item.resolve({ success: false, clipId: item.clip.id, error: 'cancelled' });
    }
    this._pendingQueue = [];
    // Do NOT force this.running to 0: _processItem's finally blocks still need
    // to decrement it as the killed jobs close, otherwise it goes negative.
  }

  cleanupCache() {
    if (!this.deleteCacheOnShutdown) return;
    try {
      const files = fs.readdirSync(this.cacheDir);
      let deleted = 0;
      for (const file of files) {
        if (file.endsWith('.mp4')) {
          fs.unlinkSync(path.join(this.cacheDir, file));
          deleted++;
        }
      }
      console.log(`[COMPRESS] Cleaned up ${deleted} cached video files, preserved metadata`);
    } catch (e) {
      console.warn('[COMPRESS] Cache cleanup failed:', e.message);
    }
  }

  setOptions(options) {
    if (options.maxConcurrent !== undefined) this.maxConcurrent = options.maxConcurrent;
    if (options.defaultPreset !== undefined) this.defaultPreset = options.defaultPreset;
    if (options.retryPreset !== undefined) this.retryPreset = options.retryPreset;
    if (options.enabled !== undefined) this.enabled = options.enabled;
    if (options.deleteCacheOnShutdown !== undefined) this.deleteCacheOnShutdown = options.deleteCacheOnShutdown;
    if (options.audioNormalizeEnabled !== undefined) this.audioNormalizeEnabled = options.audioNormalizeEnabled;
    if (options.audioTargetLufs !== undefined) this.audioTargetLufs = options.audioTargetLufs;
  }
}

module.exports = VideoCompressor;