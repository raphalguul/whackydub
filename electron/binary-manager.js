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

  const commonPaths = [
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_*\\ffmpeg.exe'),
  ];
  for (const p of commonPaths) {
    try {
      if (p.includes('*')) {
        const parts = p.split('*');
        const baseDir = parts[0];
        const suffix = parts[1] || '';
        if (fs.existsSync(baseDir)) {
          const matches = fs.readdirSync(baseDir).filter(f => f.startsWith(path.basename(baseDir)));
          for (const m of matches) {
            const full = path.join(path.dirname(baseDir), m, suffix);
            if (fs.existsSync(full)) return full;
          }
        }
      } else {
        if (fs.existsSync(p)) return p;
      }
    } catch {}
  }

  return null;
}

const WHISPER_CPU_EXE_NAMES = ['whisper.cpp.exe', 'whisper-cli.exe', 'main.exe'];
const WHISPER_CUDA_EXE_NAMES = ['whisper.cpp.cuda.exe', 'whisper-cli.exe'];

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
    return found.length > 0 ? found : null;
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
 */
function downloadFile(url, destPath, onProgress, maxRetries = 3) {
  const RETRYABLE = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'Socket hang up']);

  return new Promise((resolve, reject) => {
    let attempt = 0;

    function tryDownload(downloadUrl) {
      attempt++;
      const file = createWriteStream(destPath, { flags: 'w' });

      const doGet = (reqUrl) => {
        https.get(reqUrl, { headers: { 'User-Agent': 'WhackyDub/1.0' } }, (response) => {
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            response.resume();
            doGet(response.headers.location);
            return;
          }
          if (response.statusCode !== 200) {
            response.resume();
            file.close();
            try { fs.unlinkSync(destPath); } catch {}
            reject(new Error(`Download failed: HTTP ${response.statusCode}`));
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
            .then(resolve)
            .catch((err) => {
              try { fs.unlinkSync(destPath); } catch {}
              if (attempt < maxRetries && RETRYABLE.has(err.code)) {
                setTimeout(() => tryDownload(downloadUrl), 1000 * attempt);
              } else {
                reject(err);
              }
            });
        }).on('error', (err) => {
          file.close();
          try { fs.unlinkSync(destPath); } catch {}
          if (attempt < maxRetries && RETRYABLE.has(err.code)) {
            setTimeout(() => tryDownload(downloadUrl), 1000 * attempt);
          } else {
            reject(err);
          }
        });
      };

      doGet(downloadUrl);
    }

    tryDownload(url);
  });
}

/**
 * Extract a zip file using PowerShell.
 */
function extractZip(zipPath, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  execSync(
    `powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force"`,
    { windowsHide: true, timeout: 120000 }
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
  extractZip(zipPath, extractDir);

  const ffmpegExe = findFileRecursive(extractDir, 'ffmpeg.exe');
  if (!ffmpegExe) {
    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
    throw new Error('ffmpeg.exe not found in downloaded archive');
  }

  const finalPath = path.join(binariesDir, 'ffmpeg.exe');
  fs.copyFileSync(ffmpegExe, finalPath);

  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  try { fs.unlinkSync(zipPath); } catch {}

  console.log('[BinaryManager] ffmpeg installed at:', finalPath);
  return finalPath;
}

/**
 * Resolve the latest release download URL from GitHub API.
 * @param {string} prefix - Asset name prefix to match (e.g. 'whisper-cublas-', 'whisper-bin-x64')
 * @param {string[]} [preferPatterns] - Patterns to prefer (e.g. ['12.'] for CUDA 12.x)
 * @returns {Promise<string|null>}
 */
async function resolveDownloadUrl(prefix, preferPatterns) {
  try {
    const data = await new Promise((resolve, reject) => {
      https.get('https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest', {
        headers: { 'User-Agent': 'WhackyDub/1.0', 'Accept': 'application/json' },
      }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });

    const assets = data.assets || [];

    // Try preferred patterns first (e.g. prefer CUDA 12.x over 11.x)
    if (preferPatterns) {
      for (const pattern of preferPatterns) {
        const match = assets.find(a => a.name && a.name.startsWith(prefix) && a.name.includes(pattern));
        if (match) return match.browser_download_url;
      }
    }

    // Fall back to any matching asset
    const match = assets.find(a => a.name && a.name.startsWith(prefix));
    if (match) return match.browser_download_url;
  } catch (err) {
    console.warn('[BinaryManager] GitHub API resolve failed:', err.message);
  }
  return null;
}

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

  if (fs.existsSync(destPath)) {
    console.log(`[BinaryManager] Model ${modelName} already exists at ${destPath}`);
    return modelsDir;
  }

  console.log(`[BinaryManager] Downloading model ${modelName} from: ${url}`);
  await downloadFile(url, destPath, onProgress);

  console.log(`[BinaryManager] Model ${modelName} downloaded to ${destPath}`);
  return modelsDir;
}

/**
 * Download CPU whisper.cpp build.
 * Extracts only the 6 required files, renames whisper-cli.exe → whisper.cpp.exe.
 * @returns {string} Directory path containing the whisper executables
 */
async function downloadWhisperCpu(userDataPath, onProgress) {
  const targetDir = path.join(userDataPath, 'binaries', 'whisper-cpu');
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  let url = await resolveDownloadUrl('whisper-bin-x64');
  if (!url) {
    url = 'https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-bin-x64.zip';
  }

  const zipPath = path.join(userDataPath, 'binaries', 'whisper-cpu.zip');
  console.log('[BinaryManager] Downloading CPU whisper.cpp from:', url);
  await downloadFile(url, zipPath, onProgress);
  console.log('[BinaryManager] Extracting CPU whisper.cpp...');

  const extractDir = path.join(userDataPath, 'binaries', 'whisper-cpu-extract');
  extractZip(zipPath, extractDir);

  // Extract only the 6 needed files (matching Autogenerator)
  const needed = new Set(['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'sdl2.dll']);
  for (const entry of walkSync(extractDir)) {
    const nameLower = entry.name.toLowerCase();
    if (needed.has(nameLower)) {
      const destName = nameLower === 'whisper-cli.exe' ? 'whisper.cpp.exe' : entry.name;
      const dest = path.join(targetDir, destName);
      if (!fs.existsSync(dest)) fs.copyFileSync(entry.fullPath, dest);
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

  let url = await resolveDownloadUrl('whisper-cublas-', ['12.']);
  if (!url) {
    url = 'https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-cublas-12.4.0-bin-x64.zip';
  }

  const zipPath = path.join(userDataPath, 'binaries', 'whisper-cuda.zip');
  console.log('[BinaryManager] Downloading CUDA whisper.cpp from:', url);
  await downloadFile(url, zipPath, onProgress);
  console.log('[BinaryManager] Extracting CUDA whisper.cpp...');

  const extractDir = path.join(userDataPath, 'binaries', 'whisper-cuda-extract');
  extractZip(zipPath, extractDir);

  // Extract ALL .dll and .exe files (matching Autogenerator approach)
  let moved = 0;
  for (const entry of walkSync(extractDir)) {
    const ext = path.extname(entry.name).toLowerCase();
    if (ext === '.dll' || ext === '.exe') {
      const dest = path.join(targetDir, entry.name);
      if (!fs.existsSync(dest)) fs.copyFileSync(entry.fullPath, dest);
      moved++;
    }
  }
  console.log(`[BinaryManager] Moved ${moved} files to ${targetDir}`);

  // Rename whisper-cli.exe → whisper.cpp.cuda.exe
  const cliExe = path.join(targetDir, 'whisper-cli.exe');
  const cudaExe = path.join(targetDir, 'whisper.cpp.cuda.exe');
  if (fs.existsSync(cliExe) && !fs.existsSync(cudaExe)) {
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

  const modelPath = path.join(modelsDir, 'ggml-tiny-q5_1.bin');
  if (!fs.existsSync(modelPath)) return { gpuDetected: false, cudaInfo: [] };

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

  // Find ffmpeg
  let ffmpegPath = findFfmpeg(userDataPath);
  if (ffmpegPath) {
    const validation = await validateFfmpeg(ffmpegPath);
    if (!validation.valid) ffmpegPath = null;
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
  ensureBinaries,
  runCommand,
  resolveDownloadUrl,
};
