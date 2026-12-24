const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { createWriteStream } = require('fs');
const { promisify } = require('util');
const pipeline = promisify(require('stream').pipeline);

const FFMPEG_EXE_NAMES = ['ffmpeg.exe'];

// ── Validation ──────────────────────────────────────────────

/**
 * Check if a file has the MZ header (valid PE executable).
 */
function isPeExecutable(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return buf[0] === 0x4D && buf[1] === 0x5A; // "MZ"
  } catch {
    return false;
  }
}

/**
 * Validate that a file is ffmpeg by running ffmpeg -version.
 */
async function validateFfmpeg(filePath) {
  try {
    const result = await runCommand(filePath, ['-version'], 5000);
    const match = result.stdout.match(/ffmpeg version (\S+)/);
    if (match) return { valid: true, version: match[1] };
    if (result.stdout.includes('ffmpeg version')) return { valid: true, version: 'unknown' };
    return { valid: false };
  } catch {
    return { valid: false };
  }
}

/**
 * Validate that a file is a Whisper binary.
 * Checks: MZ header + minimum size (30KB).
 */
function validateWhisper(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { valid: false };
    const stat = fs.statSync(filePath);
    if (stat.size < 30 * 1024) return { valid: false }; // < 30KB is too small for any real exe
    if (!isPeExecutable(filePath)) return { valid: false };
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

/**
 * Run a command and capture stdout/stderr.
 */
function runCommand(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      windowsHide: true,
      timeout: timeoutMs,
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('close', code => {
      resolve({ stdout, stderr, code });
    });
    proc.on('error', reject);
  });
}

// ── Folder Scanning ─────────────────────────────────────────

/**
 * Scan a folder (and subfolders) for a binary matching expected names.
 * @param {string} rootFolder - Root folder to scan
 * @param {string[]} expectedNames - Expected executable filenames
 * @param {number} [maxDepth=3] - Maximum subfolder depth
 * @returns {{ depth: number, name: string, fullPath: string }[]}
 *   All matches found, sorted by depth (shallowest first).
 */
function scanFolderForBinary(rootFolder, expectedNames, maxDepth = 3) {
  const results = [];

  function scan(dir, currentDepth) {
    if (currentDepth > maxDepth) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) {
          const nameLower = entry.name.toLowerCase();
          for (const expected of expectedNames) {
            if (nameLower === expected.toLowerCase()) {
              const fullPath = path.join(dir, entry.name);
              if (isPeExecutable(fullPath)) {
                results.push({ depth: currentDepth, name: entry.name, fullPath });
              }
            }
          }
        } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
          scan(path.join(dir, entry.name), currentDepth + 1);
        }
      }
    } catch {}
  }

  scan(rootFolder, 0);

  // Sort by depth (shallowest first), then alphabetically
  results.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  return results;
}

/**
 * Pick the best match from scan results.
 * - If exactly 1 match: return it
 * - If multiple matches at different depths: return the shallowest
 * - If multiple matches at the same depth (and there are >1): return all
 * - If no matches: return null
 */
function pickBestScanResult(results) {
  if (results.length === 0) return null;
  if (results.length === 1) return results[0];

  const shallowestDepth = results[0].depth;
  const atShallowest = results.filter(r => r.depth === shallowestDepth);

  if (atShallowest.length === 1) return atShallowest[0];

  // Multiple at same depth — return all, caller decides
  return { multiple: true, options: atShallowest };
}

// ── Finding Binaries ────────────────────────────────────────

/**
 * Find ffmpeg on the system.
 * Search order: userData/binaries → process.env.PATH → common locations.
 */
function findFfmpeg(userDataPath) {
  const localPath = path.join(userDataPath, 'binaries', 'ffmpeg.exe');
  if (fs.existsSync(localPath)) return localPath;

  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir.trim(), 'ffmpeg.exe');
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }

  // WinGet's Gyan.FFmpeg package (which puts its folder on PATH) is covered by
  // the PATH loop above; no special-case glob is needed here.
  const commonPaths = [
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  ];
  for (const p of commonPaths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }

  return null;
}

const WHISPER_CPU_EXE_NAMES = ['whisper.cpp.exe', 'whisper-cli.exe', 'main.exe'];
const WHISPER_CUDA_EXE_NAMES = ['whisper.cpp.cuda.exe', 'whisper-cli.exe'];

// whisper.cpp's Windows build ships the CPU backend as a family of DLLs
// (ggml-cpu-x64.dll, ggml-cpu-haswell.dll, ggml-cpu-skylakex.dll, …) that ggml.dll
// loads dynamically at runtime, picking the best fit for the host CPU. Older
// builds shipped a single `ggml-cpu.dll`; the pattern covers both.
const CPU_BACKEND_DLL_RE = /^ggml-cpu.*\.dll$/;

// Model files, smallest → largest. The GPU probe loads whichever of these is
// present (any ggml file works), so it doesn't demand one specific download.
const PROBE_MODEL_ORDER = [
  'ggml-tiny-q5_1.bin',
  'ggml-base-q5_1.bin',
  'ggml-small-q5_1.bin',
  'ggml-medium-q5_0.bin',
  'ggml-large-v3-q5_0.bin',
];

/**
 * Validate that a folder contains a valid CPU whisper executable.
 * @param {string} folderPath
 * @returns {string[]|null} Found exe name(s) or null
 */
function validateWhisperCpuFolder(folderPath) {
  try {
    if (!fs.existsSync(folderPath)) return null;
    if (!fs.statSync(folderPath).isDirectory()) return null;

    const found = [];
    for (const name of WHISPER_CPU_EXE_NAMES) {
      const exePath = path.join(folderPath, name);
      if (fs.existsSync(exePath) && validateWhisper(exePath).valid) {
        found.push(name);
      }
    }
    if (found.length === 0) return null;

    // Shared (DLL) build: the exe is useless without a ggml CPU backend, and the
    // only symptom of a missing one is an abort ("GGML_ASSERT(device) failed")
    // the first time transcription runs. A static build has no ggml.dll at all,
    // so the requirement only applies when the split-out DLLs are in play.
    const hasGgml = fs.existsSync(path.join(folderPath, 'ggml.dll'));
    if (hasGgml && !fs.readdirSync(folderPath).some(f => CPU_BACKEND_DLL_RE.test(f.toLowerCase()))) {
      return null;
    }

    return found;
  } catch {
    return null;
  }
}

/**
 * Validate that a folder contains a valid CUDA whisper executable + required DLLs.
 * @param {string} folderPath
 * @returns {{ valid: boolean, found: string[], cudaCheck: object }|null}
 */
function validateWhisperCudaFolder(folderPath) {
  try {
    if (!fs.existsSync(folderPath)) return null;
    if (!fs.statSync(folderPath).isDirectory()) return null;

    const found = [];
    for (const name of WHISPER_CUDA_EXE_NAMES) {
      const exePath = path.join(folderPath, name);
      if (fs.existsSync(exePath) && validateWhisper(exePath).valid) {
        found.push(name);
      }
    }
    if (found.length === 0) return null;

    const cudaCheck = checkCudaDlls(folderPath);
    return { valid: cudaCheck.valid, found, cudaCheck };
  } catch {
    return null;
  }
}

/**
 * Find a folder containing CPU whisper executables.
 * Search order: userData/binaries/whisper-cpu → settings dir → PATH
 */
function findWhisperCpu(userDataPath, settingsDir) {
  // 1. Check userData/binaries/whisper-cpu (downloaded by the app)
  const localDir = path.join(userDataPath, 'binaries', 'whisper-cpu');
  if (fs.existsSync(localDir)) {
    const found = validateWhisperCpuFolder(localDir);
    if (found) return localDir;
  }

  // 2. Check settings-configured directory
  if (settingsDir && fs.existsSync(settingsDir)) {
    const found = validateWhisperCpuFolder(settingsDir);
    if (found) return settingsDir;
  }

  // 3. Search PATH
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of WHISPER_CPU_EXE_NAMES) {
      const candidate = path.join(dir.trim(), name);
      try {
        if (fs.existsSync(candidate) && validateWhisper(candidate).valid) {
          return dir.trim();
        }
      } catch {}
    }
  }

  return null;
}

/**
 * Find a folder containing CUDA whisper executables + all required DLLs.
 * Search order: userData/binaries/whisper-cuda → settings dir → PATH
 */
function findWhisperCuda(userDataPath, settingsDir) {
  // 1. Check userData/binaries/whisper-cuda (downloaded by the app)
  const localDir = path.join(userDataPath, 'binaries', 'whisper-cuda');
  if (fs.existsSync(localDir)) {
    const result = validateWhisperCudaFolder(localDir);
    if (result && result.valid) return localDir;
  }

  // 2. Check settings-configured directory
  if (settingsDir && fs.existsSync(settingsDir)) {
    const result = validateWhisperCudaFolder(settingsDir);
    if (result && result.valid) return settingsDir;
  }

  // 3. Search PATH (less reliable for CUDA since DLLs may not be in PATH dirs)
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of WHISPER_CUDA_EXE_NAMES) {
      const candidate = path.join(dir.trim(), name);
      try {
        if (fs.existsSync(candidate) && validateWhisper(candidate).valid) {
          const cudaCheck = checkCudaDlls(dir.trim());
          if (cudaCheck.valid) return dir.trim();
        }
      } catch {}
    }
  }

  return null;
}

// ── Downloads ───────────────────────────────────────────────

/**
 * Download a file from a URL with progress reporting and retry.
 *
 * Retries cover transport errors, stalled sockets (30s idle timeout) and the
 * transient statuses GitHub's asset CDN returns under load. A transfer that ends
 * short of its Content-Length is treated as a failure rather than a success.
 */
function downloadFile(url, destPath, onProgress, maxRetries = 3) {
  const RETRYABLE = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ERR_STREAM_PREMATURE_CLOSE']);
  const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
  const MAX_REDIRECTS = 5;
  const IDLE_TIMEOUT_MS = 30000;

  return new Promise((resolve, reject) => {
    let attempt = 0;

    function attemptDownload(downloadUrl) {
      attempt++;
      let finished = false;
      const file = createWriteStream(destPath, { flags: 'w' });

      // Single settle point: guards against a stalled request erroring after the
      // pipeline already rejected (double retry / double reject).
      const fail = (err, retryable) => {
        if (finished) return;
        finished = true;
        try { if (!file.closed) file.close(); } catch {}
        try { fs.unlinkSync(destPath); } catch {}
        if (retryable && attempt < maxRetries) {
          setTimeout(() => attemptDownload(downloadUrl), 1000 * attempt);
        } else {
          reject(err);
        }
      };

      const doGet = (reqUrl, redirects = 0) => {
        const req = https.get(reqUrl, { headers: { 'User-Agent': 'WhackyDub/1.0' } }, (response) => {
          const status = response.statusCode || 0;

          if (status >= 300 && status < 400 && response.headers.location) {
            response.resume();
            if (redirects >= MAX_REDIRECTS) {
              fail(new Error(`Download failed: more than ${MAX_REDIRECTS} redirects`), false);
              return;
            }
            doGet(response.headers.location, redirects + 1);
            return;
          }

          if (status !== 200) {
            response.resume();
            fail(new Error(`Download failed: HTTP ${status}`), RETRYABLE_STATUS.has(status));
            return;
          }

          const totalBytes = parseInt(response.headers['content-length'], 10);
          let downloadedBytes = 0;
          response.on('data', (chunk) => {
            downloadedBytes += chunk.length;
            if (onProgress && totalBytes) {
              onProgress({ downloaded: downloadedBytes, total: totalBytes, percent: Math.round((downloadedBytes / totalBytes) * 100) });
            }
          });
          pipeline(response, file)
            .then(() => {
              // A dropped connection looks like a clean end of stream to pipeline;
              // without this the caller would accept a truncated archive/model.
              if (totalBytes && downloadedBytes !== totalBytes) {
                fail(new Error(`Download incomplete: ${downloadedBytes} of ${totalBytes} bytes`), true);
                return;
              }
              if (finished) return;
              finished = true;
              resolve();
            })
            .catch((err) => fail(err, RETRYABLE.has(err.code)));
        });

        // Without an idle timeout a stalled socket hangs the download forever
        // with a frozen progress bar and no error.
        req.setTimeout(IDLE_TIMEOUT_MS, () => {
          const err = new Error('Download stalled: no data for 30s');
          err.code = 'ETIMEDOUT';
          req.destroy(err);
        });

        req.on('error', (err) => {
          fail(err, RETRYABLE.has(err.code) || /timeout|stalled/i.test(err.message || ''));
        });
      };

      doGet(downloadUrl);
    }

    attemptDownload(url);
  });
}

/**
 * Extract a zip file using PowerShell.
 * Paths are passed as single-quoted PowerShell literals; an apostrophe inside a
 * path (legal on Windows) is escaped by doubling it, which used to break the
 * whole command silently.
 */
function extractZip(zipPath, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const psLiteral = (p) => `'${String(p).replace(/'/g, "''")}'`;
  execSync(
    `powershell -NoProfile -Command "Expand-Archive -LiteralPath ${psLiteral(zipPath)} -DestinationPath ${psLiteral(destDir)} -Force"`,
    // 10 min: the CUDA archive is ~735 MB and expands to ~2 GB.
    { windowsHide: true, timeout: 600000 }
  );
}

/**
 * Find a file recursively in a directory.
 */
function findFileRecursive(dir, fileName) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        const found = findFileRecursive(fullPath, fileName);
        if (found) return found;
      }
    }
  } catch {}
  return null;
}

/**
 * Download ffmpeg from GitHub releases.
 */
async function downloadFfmpeg(userDataPath, onProgress) {
  const binariesDir = path.join(userDataPath, 'binaries');
  if (!fs.existsSync(binariesDir)) fs.mkdirSync(binariesDir, { recursive: true });

  const zipPath = path.join(binariesDir, 'ffmpeg.zip');
  const releaseUrl = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip';

  console.log('[BinaryManager] Downloading ffmpeg...');
  await downloadFile(releaseUrl, zipPath, onProgress);
  console.log('[BinaryManager] Extracting ffmpeg...');

  const extractDir = path.join(binariesDir, 'ffmpeg-extract');
  // Leftovers from a previous failed extract could otherwise be picked up.
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  extractZip(zipPath, extractDir);

  const ffmpegExe = findFileRecursive(extractDir, 'ffmpeg.exe');
  if (!ffmpegExe) {
    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
    throw new Error('ffmpeg.exe not found in downloaded archive');
  }

  const finalPath = path.join(binariesDir, 'ffmpeg.exe');
  fs.copyFileSync(ffmpegExe, finalPath);

  // Keep ffprobe alongside ffmpeg so VideoCompressor/ClipLibrary derive their
  // probe from the downloaded copy instead of falling back to PATH.
  const ffprobeExe = path.join(path.dirname(ffmpegExe), 'ffprobe.exe');
  if (fs.existsSync(ffprobeExe)) {
    fs.copyFileSync(ffprobeExe, path.join(binariesDir, 'ffprobe.exe'));
  }

  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  try { fs.unlinkSync(zipPath); } catch {}

  console.log('[BinaryManager] ffmpeg installed at:', finalPath);
  return finalPath;
}

/**
 * Fetch whisper.cpp's recent releases (once per process).
 *
 * Binary assets are NOT on the tagged releases any more: `v1.x.y` publishes an
 * empty `assets[]` and only the `b<build>` nightlies carry Windows zips. GitHub's
 * `/releases/latest` deliberately skips prereleases, so it can never see them —
 * the list has to be walked instead. Shared between the CPU and CUDA resolvers so
 * installing both costs a single API call.
 */
let whisperReleasesPromise = null;

function fetchWhisperReleases() {
  if (!whisperReleasesPromise) {
    whisperReleasesPromise = new Promise((resolve) => {
      https.get('https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=10', {
        headers: { 'User-Agent': 'WhackyDub/1.0', 'Accept': 'application/vnd.github+json' },
      }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(Array.isArray(data) ? data : []);
          } catch {
            resolve([]);
          }
        });
      }).on('error', (err) => {
        console.warn('[BinaryManager] GitHub releases fetch failed:', err.message);
        resolve([]);
      }).setTimeout(15000, function () {
        this.destroy(new Error('timeout'));
      });
    });
  }
  return whisperReleasesPromise;
}

/**
 * Resolve a whisper.cpp release asset URL.
 *
 * Walks releases newest → oldest and takes the first one that actually contains a
 * matching asset, so the result is stable whether the newest build is a tagged
 * release (no binaries) or a nightly (binaries).
 *
 * @param {(name: string) => boolean} match - asset name predicate
 * @param {(name: string) => number} [rank] - lower is better; picks between
 *   several matches inside one release (e.g. CUDA 12.4 over CUDA 11.8)
 * @returns {Promise<string|null>}
 */
async function resolveDownloadUrl(match, rank) {
  try {
    const releases = await fetchWhisperReleases();
    for (const release of releases) {
      const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
      const matches = assets.filter(a => a && a.name && match(a.name));
      if (matches.length === 0) continue;
      if (rank) matches.sort((a, b) => rank(a.name) - rank(b.name));
      const asset = matches[0];
      if (asset.browser_download_url) {
        console.log(`[BinaryManager] Resolved ${asset.name} from release ${release.tag_name}`);
        return asset.browser_download_url;
      }
    }
  } catch (err) {
    console.warn('[BinaryManager] GitHub API resolve failed:', err.message);
  }
  return null;
}

/**
 * Minimum plausible size for each model file. Every consumer only checks that the
 * filename exists, so a `.bin` truncated by a crash/quit mid-download used to be
 * accepted forever and whisper then failed at model load with no useful message.
 * Anything smaller than this is treated as incomplete and re-downloaded.
 */
const MODEL_MIN_BYTES = {
  'ggml-tiny-q5_1.bin': 20 * 1024 * 1024,
  'ggml-base-q5_1.bin': 40 * 1024 * 1024,
  'ggml-small-q5_1.bin': 120 * 1024 * 1024,
  'ggml-medium-q5_0.bin': 350 * 1024 * 1024,
  'ggml-large-v3-q5_0.bin': 700 * 1024 * 1024,
};

/**
 * Download a single whisper model file from Hugging Face.
 * @returns {Promise<string>} Directory path containing the model files
 */
async function downloadModel(userDataPath, modelName, onProgress) {
  const MODEL_URLS = {
    tiny:   'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny-q5_1.bin',
    base:   'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin',
    small:  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
    medium: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium-q5_0.bin',
    large:  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-q5_0.bin',
  };

  const url = MODEL_URLS[modelName];
  if (!url) throw new Error(`Unknown model name: ${modelName}`);

  const modelsDir = path.join(userDataPath, 'binaries', 'whisper-models');
  if (!fs.existsSync(modelsDir)) fs.mkdirSync(modelsDir, { recursive: true });

  const fileName = url.split('/').pop();
  const destPath = path.join(modelsDir, fileName);
  const partPath = `${destPath}.part`;

  if (fs.existsSync(destPath)) {
    const size = fs.statSync(destPath).size;
    const minBytes = MODEL_MIN_BYTES[fileName] || 0;
    if (size >= minBytes) {
      console.log(`[BinaryManager] Model ${modelName} already exists at ${destPath}`);
      return modelsDir;
    }
    console.log(`[BinaryManager] Model ${modelName} at ${destPath} looks incomplete (${size} bytes) — re-downloading`);
    try { fs.unlinkSync(destPath); } catch {}
  }

  // Download beside the destination and rename on success, so an interrupted run
  // never leaves a partial file under the real name.
  try { fs.unlinkSync(partPath); } catch {}
  console.log(`[BinaryManager] Downloading model ${modelName} from: ${url}`);
  await downloadFile(url, partPath, onProgress);
  fs.renameSync(partPath, destPath);

  console.log(`[BinaryManager] Model ${modelName} downloaded to ${destPath}`);
  return modelsDir;
}

/**
 * Download CPU whisper.cpp build.
 * Copies the exe + core DLLs + every ggml CPU backend DLL, renames
 * whisper-cli.exe → whisper.cpp.exe.
 * @returns {string} Directory path containing the whisper executables
 */
async function downloadWhisperCpu(userDataPath, onProgress) {
  const targetDir = path.join(userDataPath, 'binaries', 'whisper-cpu');
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  // Tagged whisper.cpp releases carry no assets; the resolver walks the release
  // list to find a build that does. b5907 is pinned as an immutable fallback for
  // when the API is unreachable or rate-limited (it is the nightly that v1.9.6
  // itself links to).
  let url = await resolveDownloadUrl(name => name === 'whisper-bin-x64.zip');
  if (!url) {
    url = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip';
  }

  const zipPath = path.join(userDataPath, 'binaries', 'whisper-cpu.zip');
  console.log('[BinaryManager] Downloading CPU whisper.cpp from:', url);
  await downloadFile(url, zipPath, onProgress);
  console.log('[BinaryManager] Extracting CPU whisper.cpp...');

  const extractDir = path.join(userDataPath, 'binaries', 'whisper-cpu-extract');
  // Leftovers from a previous failed extract could otherwise be copied in.
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  extractZip(zipPath, extractDir);

  // Copy what whisper-cli needs: the exe, its core DLLs and every per-architecture
  // CPU backend DLL (ggml-cpu-x64.dll, ggml-cpu-haswell.dll, …). The backends are
  // loaded dynamically at runtime — without them ggml aborts with
  // "GGML_ASSERT(device) failed" the first time transcription runs.
  const needed = new Set(['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'sdl2.dll']);
  for (const entry of walkSync(extractDir)) {
    const nameLower = entry.name.toLowerCase();
    if (needed.has(nameLower) || CPU_BACKEND_DLL_RE.test(nameLower)) {
      const destName = nameLower === 'whisper-cli.exe' ? 'whisper.cpp.exe' : entry.name;
      // Always overwrite so re-running the download repairs an older broken install.
      fs.copyFileSync(entry.fullPath, path.join(targetDir, destName));
    }
  }

  // Cleanup
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  try { fs.unlinkSync(zipPath); } catch {}

  const found = validateWhisperCpuFolder(targetDir);
  if (found) {
    console.log('[BinaryManager] CPU whisper.cpp installed at:', targetDir, `(${found.join(', ')})`);
    return targetDir;
  }
  throw new Error('CPU whisper.cpp installation failed — no valid executable found');
}

/**
 * Download CUDA whisper.cpp build.
 * Extracts ALL .dll and .exe files (matching Autogenerator), renames whisper-cli.exe → whisper.cpp.cuda.exe.
 * @returns {string} Directory path containing the whisper executables + CUDA DLLs
 */
async function downloadWhisperCuda(userDataPath, onProgress) {
  const targetDir = path.join(userDataPath, 'binaries', 'whisper-cuda');
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  // Assets were renamed upstream: this used to be
  // `whisper-cublas-12.4.0-bin-x64.zip`. 12.4.0 is preferred because it is the
  // build we have actually tested; other CUDA x64 versions are accepted as a
  // fallback. `-arm64` / `Win32` / `blas` variants are excluded by the pattern.
  let url = await resolveDownloadUrl(
    name => /^whisper-bin-win-cuda-[\d.]+-x64\.zip$/i.test(name),
    (name) => {
      const version = (name.match(/cuda-([\d.]+)-x64/i) || [])[1] || '';
      if (version === '12.4.0') return 0;
      return version.startsWith('12.') ? 1 : 2;
    }
  );
  if (!url) {
    url = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip';
  }

  const zipPath = path.join(userDataPath, 'binaries', 'whisper-cuda.zip');
  console.log('[BinaryManager] Downloading CUDA whisper.cpp from:', url);
  await downloadFile(url, zipPath, onProgress);
  console.log('[BinaryManager] Extracting CUDA whisper.cpp...');

  const extractDir = path.join(userDataPath, 'binaries', 'whisper-cuda-extract');
  // Leftovers from a previous failed extract could otherwise be copied in.
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  extractZip(zipPath, extractDir);

  // Extract ALL .dll and .exe files (matching Autogenerator approach)
  let moved = 0;
  for (const entry of walkSync(extractDir)) {
    const ext = path.extname(entry.name).toLowerCase();
    if (ext === '.dll' || ext === '.exe') {
      // Always overwrite so re-running the download repairs a partial install.
      fs.copyFileSync(entry.fullPath, path.join(targetDir, entry.name));
      moved++;
    }
  }
  console.log(`[BinaryManager] Moved ${moved} files to ${targetDir}`);

  // Rename whisper-cli.exe → whisper.cpp.cuda.exe. Done unconditionally so a
  // re-run repairs a stale exe left by an earlier install.
  const cliExe = path.join(targetDir, 'whisper-cli.exe');
  const cudaExe = path.join(targetDir, 'whisper.cpp.cuda.exe');
  if (fs.existsSync(cliExe)) {
    try { fs.rmSync(cudaExe, { force: true }); } catch {}
    fs.renameSync(cliExe, cudaExe);
  }

  // Cleanup
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  try { fs.unlinkSync(zipPath); } catch {}

  const cudaCheck = checkCudaDlls(targetDir);
  if (cudaCheck.valid) {
    console.log('[BinaryManager] CUDA whisper.cpp installed at:', targetDir);
    return targetDir;
  }
  throw new Error(`CUDA whisper.cpp installation incomplete — missing: ${cudaCheck.missing.join(', ')}`);
}

/**
 * Recursively walk a directory, yielding { fullPath, name } for each file.
 */
function* walkSync(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile()) {
        yield { fullPath, name: entry.name };
      } else if (entry.isDirectory()) {
        yield* walkSync(fullPath);
      }
    }
  } catch {}
}

// ── CUDA / GPU Detection ────────────────────────────────────

/**
 * Robust CUDA DLL check — supports both CUDA 11 and CUDA 12.
 * Checks for: whisper exe, cublas (11 or 12), cudart (11 or 12), ggml-cuda.dll
 * @param {string} dirPath - Directory to scan
 * @returns {{ valid: boolean, hasExe: boolean, hasCublas: boolean, hasCudart: boolean, hasGgmlCuda: boolean, missing: string[] }}
 */
function checkCudaDlls(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) {
      return { valid: false, hasExe: false, hasCublas: false, hasCudart: false, hasGgmlCuda: false, missing: ['directory does not exist'] };
    }
    const files = fs.readdirSync(dirPath).map(f => f.toLowerCase());

    const hasExe = files.some(f =>
      ['whisper.cpp.cuda.exe', 'whisper-cli.exe', 'main.exe'].includes(f)
    );

    const hasCublas = files.some(f =>
      /^cublas64_(11|12)\.dll$/.test(f)
    );

    const hasCudart = files.some(f =>
      /^cudart64_(11|12)\.dll$/.test(f)
    );

    const hasGgmlCuda = files.includes('ggml-cuda.dll');

    const missing = [];
    if (!hasExe) missing.push('whisper exe (whisper.cpp.cuda.exe or whisper-cli.exe)');
    if (!hasCublas) missing.push('cublas64_11.dll or cublas64_12.dll');
    if (!hasCudart) missing.push('cudart64_11.dll or cudart64_12.dll');
    if (!hasGgmlCuda) missing.push('ggml-cuda.dll');

    return { valid: hasExe && hasCublas && hasCudart && hasGgmlCuda, hasExe, hasCublas, hasCudart, hasGgmlCuda, missing };
  } catch {
    return { valid: false, hasExe: false, hasCublas: false, hasCudart: false, hasGgmlCuda: false, missing: ['error reading directory'] };
  }
}

/**
 * Validate a whisper model folder contains expected .bin files.
 * Accepts both quantized (q5_0/q5_1) and standard whisper.cpp naming.
 * @param {string} folderPath
 * @returns {{ valid: boolean, found: string[], missing: string[] }}
 *   found/missing contain model keys: tiny, base, small, medium, large
 */
function validateModelFolder(folderPath) {
  const MODEL_GROUPS = [
    { key: 'tiny',   files: ['ggml-tiny-q5_1.bin', 'ggml-tiny.bin'] },
    { key: 'base',   files: ['ggml-base-q5_1.bin', 'ggml-base.bin'] },
    { key: 'small',  files: ['ggml-small-q5_1.bin', 'ggml-small.bin'] },
    { key: 'medium', files: ['ggml-medium-q5_0.bin', 'ggml-medium.bin'] },
    { key: 'large',  files: ['ggml-large-v3-q5_0.bin', 'ggml-large-v3.bin', 'ggml-large.bin'] },
  ];
  const found = [];
  const missing = [];
  for (const group of MODEL_GROUPS) {
    const hasFile = group.files.some(f => fs.existsSync(path.join(folderPath, f)));
    if (hasFile) {
      found.push(group.key);
    } else {
      missing.push(group.key);
    }
  }
  return { valid: found.length > 0, found, missing };
}

/**
 * Run a quick GPU probe by executing whisper with the tiny model
 * and a generated second of silence. Checks stderr for CUDA init messages.
 * @param {string} binDir - Directory containing the CUDA whisper binary
 * @param {string} modelsDir - Directory containing model files
 * @param {number} timeoutMs - Max time to wait (default 15s)
 * @returns {Promise<{ gpuDetected: boolean, cudaInfo: string[] }>}
 */
async function probeGpuSupport(binDir, modelsDir, timeoutMs = 15000) {
  // Try CUDA binary first, fall back to any available binary
  let binPath = path.join(binDir, 'whisper.cpp.cuda.exe');
  if (!fs.existsSync(binPath)) {
    binPath = path.join(binDir, 'whisper-cli.exe');
  }
  if (!fs.existsSync(binPath)) {
    return { gpuDetected: false, cudaInfo: [] };
  }

  // Any loadable ggml file works for the probe, so use the smallest installed
  // model. Requiring `ggml-tiny-q5_1.bin` specifically made CUDA detection
  // silently report "no GPU" on an install that only has a bigger model.
  const probeModel = PROBE_MODEL_ORDER.find(name => {
    try { return fs.existsSync(path.join(modelsDir, name)); } catch { return false; }
  });
  if (!probeModel) return { gpuDetected: false, cudaInfo: [] };
  const modelPath = path.join(modelsDir, probeModel);

  // Generate a short silent WAV for the probe (1s, 16kHz, mono)
  const probeWav = path.join(binDir, '_gpu_probe.wav');
  try {
    // Create a minimal WAV with silence (1 second at 16kHz mono 16-bit)
    const sampleRate = 16000;
    const numSamples = sampleRate; // 1 second
    const dataSize = numSamples * 2; // 16-bit = 2 bytes per sample
    const buf = Buffer.alloc(44 + dataSize);
    // RIFF header
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    // fmt chunk
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16); // chunk size
    buf.writeUInt16LE(1, 20);  // PCM
    buf.writeUInt16LE(1, 22);  // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
    buf.writeUInt16LE(2, 32);  // block align
    buf.writeUInt16LE(16, 34); // bits per sample
    // data chunk (all zeros = silence)
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(probeWav, buf);
  } catch {
    return { gpuDetected: false, cudaInfo: [] };
  }

  const cudaLines = [];

  return new Promise((resolve) => {
    const proc = spawn(binPath, [
      '-m', modelPath,
      '-f', probeWav,
      '-l', 'en',
      '--no-prints',
    ], {
      cwd: binDir,
      windowsHide: true,
      timeout: timeoutMs,
    });

    proc.stderr.on('data', (d) => {
      const text = d.toString();
      const lines = text.split('\n').filter(l => l);
      for (const line of lines) {
        if (/cuda|CUDA|cu_sync|cu_ctx|ggml_cuda|cuBLAS|nvidia/i.test(line)) {
          cudaLines.push(line.trim());
        }
      }
    });

    proc.on('close', () => {
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: cudaLines.length > 0, cudaInfo: cudaLines });
    });

    proc.on('error', () => {
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: false, cudaInfo: [] });
    });

    // Safety timeout — kill process and resolve
    setTimeout(() => {
      try { proc.kill(); } catch {}
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: false, cudaInfo: cudaLines });
    }, timeoutMs);
  });
}

// ── Ensure Binaries ─────────────────────────────────────────

/**
 * Ensure all required binaries are available.
 * @param {string} userDataPath - Electron userData directory
 * @param {object} settings - Settings from settings.json
 * @returns {Promise<{ ffmpegPath: string|null, whisperCpuDir: string|null, whisperCudaDir: string|null }>}
 */
async function ensureBinaries(userDataPath, settings = {}) {
  const binariesDir = path.join(userDataPath, 'binaries');
  if (!fs.existsSync(binariesDir)) fs.mkdirSync(binariesDir, { recursive: true });

  // Prefer the wizard-configured copy over anything on PATH, so a downloaded
  // or browsed ffmpeg is honored even when a different ffmpeg is on PATH.
  let ffmpegPath = settings.ffmpegPath || null;
  if (ffmpegPath) {
    const validation = await validateFfmpeg(ffmpegPath);
    if (!validation.valid) ffmpegPath = null;
  }
  if (!ffmpegPath) {
    ffmpegPath = findFfmpeg(userDataPath);
    if (ffmpegPath) {
      const validation = await validateFfmpeg(ffmpegPath);
      if (!validation.valid) ffmpegPath = null;
    }
  }

  // Find CPU whisper
  let whisperCpuDir = findWhisperCpu(userDataPath, settings.whisperCpuDir);

  // Find CUDA whisper
  let whisperCudaDir = findWhisperCuda(userDataPath, settings.whisperCudaDir);

  return { ffmpegPath, whisperCpuDir, whisperCudaDir };
}

module.exports = {
  isPeExecutable,
  validateFfmpeg,
  validateWhisper,
  validateWhisperCpuFolder,
  validateWhisperCudaFolder,
  validateModelFolder,
  checkCudaDlls,
  probeGpuSupport,
  scanFolderForBinary,
  pickBestScanResult,
  findFfmpeg,
  findWhisperCpu,
  findWhisperCuda,
  downloadFfmpeg,
  downloadWhisperCpu,
  downloadWhisperCuda,
  downloadModel,
  downloadFile,
  ensureBinaries,
  runCommand,
  resolveDownloadUrl,
};
