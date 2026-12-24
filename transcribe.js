const { execFile, execFileSync, spawnSync, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const config = require('./config');

const SUPPORTED_EXT = new Set(['.wav', '.mp3', '.flac', '.ogg']);

const SILENCE_THRESHOLD_DB = -50;

let gpuProbeResult = null;

function isAudioSilent(audioPath) {
  try {
    const result = spawnSync(config.FFMPEG_PATH, [
      '-i', audioPath,
      '-af', 'volumedetect',
      '-f', 'null', '-'
    ], { timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    const stderr = result.stderr?.toString() || '';
    const match = stderr.match(/mean_volume:\s*(-?\d+\.?\d*)\s*dB/);
    if (match) {
      const meanVolume = parseFloat(match[1]);
      return meanVolume < SILENCE_THRESHOLD_DB;
    }
    return false;
  } catch {
    return false;
  }
}

const MODEL_FILES = {
  tiny: 'ggml-tiny-q5_1.bin',
  base: 'ggml-base-q5_1.bin',
  small: 'ggml-small-q5_1.bin',
  medium: 'ggml-medium-q5_0.bin',
  large: 'ggml-large-v3-q5_0.bin',
};

// Best → worst. A configured model whose file is missing used to be a guaranteed
// in-game failure ("Model not found", then silence), so the requested model is
// resolved to the best one that is actually installed. That is a single filename
// choice — NOT a retry chain: a transcription that fails is never re-attempted
// with another model, because a second full pass mid-game costs far more than the
// silent miss it would rescue.
const MODEL_PREFERENCE = ['large', 'medium', 'small', 'base', 'tiny'];

function modelExists(modelName, modelsDir) {
  if (!modelsDir || !MODEL_FILES[modelName]) return false;
  try {
    return fs.existsSync(path.join(modelsDir, MODEL_FILES[modelName]));
  } catch {
    return false;
  }
}

/** Installed model keys in `modelsDir`, best first. */
function listAvailableModels(modelsDir = config.WHISPER_MODELS_DIR) {
  return MODEL_PREFERENCE.filter(key => modelExists(key, modelsDir));
}

/** Smallest installed model key — the cheapest one to load, used for GPU probes. */
function smallestAvailableModel(modelsDir = config.WHISPER_MODELS_DIR) {
  const available = listAvailableModels(modelsDir);
  return available.length ? available[available.length - 1] : null;
}

/** The requested model if installed, else the best installed one. */
function resolveModelName(modelName, modelsDir = config.WHISPER_MODELS_DIR) {
  if (modelExists(modelName, modelsDir)) return modelName;
  const best = listAvailableModels(modelsDir)[0];
  if (best) {
    console.warn(`[whisper] Model "${modelName}" is not installed in ${modelsDir} — using "${best}" instead`);
    return best;
  }
  return MODEL_FILES[modelName] ? modelName : 'large';
}

const queue = [];
let busy = false;

function transcribe(audioPath, modelName, useCuda) {
  return new Promise((resolve) => {
    queue.push({ audioPath, modelName, useCuda, resolve });
    processQueue();
  });
}

function processQueue() {
  if (busy || queue.length === 0) return;
  busy = true;
  const job = queue.shift();
  runWhisper(job).then((result) => {
    job.resolve(result);
    busy = false;
    processQueue();
  });
}

/**
 * Robust CUDA DLL check — supports both CUDA 11 and CUDA 12.
 */
function checkCudaDlls(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) {
      return { valid: false, missing: ['directory does not exist'] };
    }
    const files = fs.readdirSync(dirPath).map(f => f.toLowerCase());

    const hasExe = files.some(f =>
      ['whisper.cpp.cuda.exe', 'whisper-cli.exe', 'main.exe'].includes(f)
    );
    const hasCublas = files.some(f => /^cublas64_(11|12)\.dll$/.test(f));
    const hasCudart = files.some(f => /^cudart64_(11|12)\.dll$/.test(f));
    const hasGgmlCuda = files.includes('ggml-cuda.dll');

    const missing = [];
    if (!hasExe) missing.push('whisper exe');
    if (!hasCublas) missing.push('cublas64_11.dll or cublas64_12.dll');
    if (!hasCudart) missing.push('cudart64_11.dll or cudart64_12.dll');
    if (!hasGgmlCuda) missing.push('ggml-cuda.dll');

    return { valid: hasExe && hasCublas && hasCudart && hasGgmlCuda, missing };
  } catch {
    return { valid: false, missing: ['error reading directory'] };
  }
}

async function runWhisper({ audioPath, modelName, useCuda }) {
  const startTime = Date.now();
  // Start wall-clock on every line so log entries correlate with ffmpeg load
  // and with any player disconnects happening at the same moment.
  const prefix = `[whisper ${new Date(startTime).toISOString().slice(11, 23)}] ${path.basename(audioPath)}`;

  try {
    if (!fs.existsSync(audioPath)) {
      console.error(`${prefix} Audio file not found: ${audioPath}`);
      return null;
    }
    const audioSize = fs.statSync(audioPath).size;
    console.log(`${prefix} Audio file: ${audioSize} bytes`);

    // Select the correct binary directory and executable
    let binDir;
    let binFile;
    if (useCuda) {
      binDir = config.WHISPER_CUDA_DIR;
      binFile = 'whisper.cpp.cuda.exe';
    } else {
      binDir = config.WHISPER_CPU_DIR;
      binFile = 'whisper.cpp.exe';
    }

    if (!binDir || !fs.existsSync(binDir)) {
      console.error(`${prefix} ${useCuda ? 'CUDA' : 'CPU'} whisper directory not found. Run the Setup Wizard to configure whisper.`);
      // Fall back: try the other directory
      const fallbackDir = useCuda ? config.WHISPER_CPU_DIR : config.WHISPER_CUDA_DIR;
      const fallbackExe = useCuda ? 'whisper.cpp.exe' : 'whisper.cpp.cuda.exe';
      if (fallbackDir && fs.existsSync(fallbackDir) && fs.existsSync(path.join(fallbackDir, fallbackExe))) {
        console.warn(`${prefix} Falling back to ${useCuda ? 'CPU' : 'CUDA'} directory: ${fallbackDir}`);
        binDir = fallbackDir;
        binFile = fallbackExe;
        useCuda = !useCuda;
      } else {
        console.error(`${prefix} No whisper binary found. Transcription disabled.`);
        return null;
      }
    }

    if (!config.WHISPER_MODELS_DIR) {
      console.error(`${prefix} WHISPER_MODELS_DIR is not configured. Run the Setup Wizard to configure model files.`);
      return null;
    }

    const effectiveModel = resolveModelName(modelName);
    const modelFile = MODEL_FILES[effectiveModel] || MODEL_FILES.large;
    const modelPath = path.join(config.WHISPER_MODELS_DIR, modelFile);
    if (!fs.existsSync(modelPath)) {
      console.error(`${prefix} Model not found at: ${modelPath}`);
      console.error(`${prefix} Download model files from https://huggingface.co/ggerganov/whisper.cpp and place them in ${config.WHISPER_MODELS_DIR}`);
      return null;
    }
    console.log(`${prefix} Model: ${modelPath}`);

    // CUDA validation
    if (useCuda) {
      const cudaCheck = checkCudaDlls(binDir);
      if (!cudaCheck.valid) {
        console.warn(`${prefix} WARNING: CUDA requested but DLLs missing from ${binDir}: ${cudaCheck.missing.join(', ')}`);
        console.warn(`${prefix} Transcription will fall back to CPU.`);
        // Try to fall back to CPU
        if (config.WHISPER_CPU_DIR && fs.existsSync(config.WHISPER_CPU_DIR)) {
          const cpuExe = path.join(config.WHISPER_CPU_DIR, 'whisper.cpp.exe');
          if (fs.existsSync(cpuExe)) {
            console.warn(`${prefix} Using CPU binary: ${cpuExe}`);
            binDir = config.WHISPER_CPU_DIR;
            binFile = 'whisper.cpp.exe';
            useCuda = false;
          }
        }
      } else {
        // Run GPU probe once per process
        await runGpuProbeOnce();
        if (gpuProbeResult && gpuProbeResult.probed && !gpuProbeResult.gpuDetected) {
          console.warn(`${prefix} GPU probe: No CUDA device detected. Transcription will use CPU.`);
        } else if (gpuProbeResult && gpuProbeResult.gpuDetected) {
          console.log(`${prefix} GPU probe: CUDA device detected.`);
          for (const line of gpuProbeResult.cudaInfo || []) {
            console.log(`${prefix} ${line}`);
          }
        }
      }
    }

    // Find the binary
    let binPath = path.join(binDir, binFile);
    if (!fs.existsSync(binPath)) {
      // Fallback: try whisper-cli.exe
      const cliPath = path.join(binDir, 'whisper-cli.exe');
      if (fs.existsSync(cliPath)) {
        console.log(`${prefix} Primary binary not found, using whisper-cli.exe`);
        binPath = cliPath;
      } else {
        console.error(`${prefix} Binary not found at: ${binPath}`);
        return null;
      }
    }
    console.log(`${prefix} Binary: ${binPath} (CUDA: ${useCuda})`);

    const outputPath = audioPath + '.json';
    let whisperInput = audioPath;
    let tempWav = null;
    const ext = path.extname(audioPath).toLowerCase();
    if (!SUPPORTED_EXT.has(ext)) {
      tempWav = audioPath + '.wav';
      try {
        await new Promise((resolve, reject) => {
          execFile(config.FFMPEG_PATH, [
            '-i', audioPath,
            '-acodec', 'pcm_s16le',
            '-ar', '16000',
            '-ac', '1',
            '-y', tempWav
          ], { timeout: 30000 }, (err) => err ? reject(err) : resolve());
        });
        console.log(`${prefix} Converted to WAV: ${tempWav}`);
        whisperInput = tempWav;
      } catch (e) {
        console.error(`${prefix} ffmpeg conversion failed, trying original: ${e.message}`);
      }
    }

    if (isAudioSilent(whisperInput)) {
      console.log(`${prefix} Audio is silent (mean volume < ${SILENCE_THRESHOLD_DB}dB), skipping transcription`);
      if (tempWav && fs.existsSync(tempWav)) {
        try { fs.unlinkSync(tempWav); } catch { }
      }
      return [];
    }

    const args = ['-m', modelPath, '-f', whisperInput, '-oj', '-l', 'en'];
    if (whisperInput !== audioPath) {
      args.push('-of', audioPath);
    }

    // PATH manipulation — prepend bin dir so DLLs are found (matching Autogenerator approach)
    const env = Object.assign({}, process.env);
    env.PATH = binDir + path.delimiter + (env.PATH || '');

    console.log(`${prefix} CWD: ${binDir}`);
    console.log(`${prefix} PATH[0]: ${binDir}`);
    console.log(`${prefix} Running: ${binPath} ${args.join(' ')}`);

    const result = await new Promise((resolve) => {
      const child = execFile(binPath, args, { cwd: binDir, env, timeout: 60000 }, (err, stdout, stderr) => {
        if (err) {
          console.error(`${prefix} Process error: ${err.message}`);
          if (err.killed) console.error(`${prefix} Process was killed (timeout?)`);
        }
        if (stdout) console.log(`${prefix} [stdout]\n${stdout.trim()}`);
        if (stderr) {
          const lines = stderr.trim().split('\n').filter(l => l);
          for (const line of lines) {
            console.log(`${prefix} ${line}`);
          }
          if (stderr.includes('not compiled with GPU support')) {
            console.warn(`${prefix} WARNING: Binary not compiled with GPU support`);
          }
          if (/cuda|CUDA|cu_sync|cu_ctx|ggml_cuda/i.test(stderr)) {
            console.warn(`${prefix} CUDA-related output detected in stderr`);
          }
        }

        if (fs.existsSync(outputPath)) {
          const outSize = fs.statSync(outputPath).size;
          console.log(`${prefix} Output JSON: ${outputPath} (${outSize} bytes)`);
          try {
            const raw = fs.readFileSync(outputPath, 'utf-8');
            const data = JSON.parse(raw);
            const segments = parseSegments(data);
            const elapsed = Date.now() - startTime;
            if (segments && segments.length > 0) {
              console.log(`${prefix} SUCCESS: ${segments.length} segments in ${elapsed}ms`);
              for (const seg of segments) {
                console.log(`${prefix}   ${seg.startMs}ms-${seg.endMs}ms: "${seg.text}"`);
              }
            } else if (segments) {
              console.warn(`${prefix} SUCCESS: 0 segments in ${elapsed}ms (silent audio?)`);
            } else {
              console.warn(`${prefix} Parsed JSON but unrecognized format`);
              console.warn(`${prefix} JSON keys: ${Object.keys(data).join(', ')}`);
            }
            resolve(segments);
          } catch (e) {
            console.error(`${prefix} JSON parse error: ${e.message}`);
            resolve(null);
          }
        } else {
          console.error(`${prefix} Output JSON not created at: ${outputPath}`);
          resolve(null);
        }
      });

      child.on('error', (err) => {
        console.error(`${prefix} Spawn error: ${err.message}`);
        resolve(null);
      });
    });

    if (tempWav && fs.existsSync(tempWav)) {
      try { fs.unlinkSync(tempWav); } catch (e) { /* ignore */ }
    }

    return result;

  } catch (err) {
    console.error(`${prefix} Unexpected error: ${err.message}`);
    return null;
  }
}

function parseSegments(json) {
  if (json.transcription && Array.isArray(json.transcription.segments)) {
    return json.transcription.segments.map(s => ({
      startMs: Math.round((s.start || 0) * 1000),
      endMs: Math.round((s.end || 0) * 1000),
      text: (s.text || '').trim(),
    }));
  }
  if (json.result && Array.isArray(json.result.transcription)) {
    return json.result.transcription.map(s => ({
      startMs: s.offsets?.from ?? 0,
      endMs: s.offsets?.to ?? 0,
      text: (s.text || '').trim(),
    }));
  }
  if (Array.isArray(json.transcription)) {
    return json.transcription.map(s => ({
      startMs: s.offsets?.from ?? 0,
      endMs: s.offsets?.to ?? 0,
      text: (s.text || '').trim(),
    }));
  }
  if (Array.isArray(json.segments)) {
    return json.segments.map(s => ({
      startMs: Math.round((s.start || 0) * 1000),
      endMs: Math.round((s.end || 0) * 1000),
      text: (s.text || '').trim(),
    }));
  }
  return null;
}

function probeGpuSupport(binDir, modelsDir, timeoutMs = 15000) {
  // Try CUDA binary first, fall back to any available
  let binPath = path.join(binDir, 'whisper.cpp.cuda.exe');
  if (!fs.existsSync(binPath)) {
    binPath = path.join(binDir, 'whisper-cli.exe');
  }
  if (!fs.existsSync(binPath)) {
    return Promise.resolve({ gpuDetected: false, cudaInfo: [], probed: true, error: 'Binary not found' });
  }

  // Any loadable ggml file works for the probe, so use the smallest installed
  // model. Requiring `ggml-tiny-q5_1.bin` specifically made CUDA detection fail
  // on any install that only downloaded a bigger model.
  const probeModel = smallestAvailableModel(modelsDir);
  if (!probeModel) {
    return Promise.resolve({ gpuDetected: false, cudaInfo: [], probed: true, error: 'No model files found' });
  }
  const modelPath = path.join(modelsDir, MODEL_FILES[probeModel]);

  const probeWav = path.join(binDir, '_gpu_probe.wav');
  try {
    const sampleRate = 16000;
    const numSamples = sampleRate;
    const dataSize = numSamples * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(probeWav, buf);
  } catch (e) {
    return Promise.resolve({ gpuDetected: false, cudaInfo: [], probed: true, error: `Could not create probe WAV: ${e.message}` });
  }

  // PATH manipulation for DLL resolution
  const env = Object.assign({}, process.env);
  env.PATH = binDir + path.delimiter + (env.PATH || '');

  return new Promise((resolve) => {
    const cudaLines = [];
    const child = spawn(binPath, [
      '-m', modelPath,
      '-f', probeWav,
      '-l', 'en',
      '--no-prints',
    ], { cwd: binDir, env, windowsHide: true, timeout: timeoutMs });

    child.stderr.on('data', (d) => {
      const lines = d.toString().split('\n').filter(l => l);
      for (const line of lines) {
        if (/cuda|CUDA|cu_sync|cu_ctx|ggml_cuda|cuBLAS|nvidia/i.test(line)) {
          cudaLines.push(line.trim());
        }
      }
    });

    child.on('close', () => {
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: cudaLines.length > 0, cudaInfo: cudaLines, probed: true });
    });

    child.on('error', () => {
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: false, cudaInfo: [], probed: true });
    });

    setTimeout(() => {
      try { child.kill(); } catch {}
      try { fs.unlinkSync(probeWav); } catch {}
      resolve({ gpuDetected: false, cudaInfo: cudaLines, probed: true });
    }, timeoutMs);
  });
}

let gpuProbePromise = null;

async function runGpuProbeOnce() {
  if (gpuProbeResult) return;
  if (gpuProbePromise) {
    await gpuProbePromise;
    return;
  }

  if (!config.WHISPER_CUDA_DIR || !config.WHISPER_MODELS_DIR) {
    gpuProbeResult = { gpuDetected: false, cudaInfo: [], probed: false, error: 'Paths not configured' };
    return;
  }

  if (!smallestAvailableModel(config.WHISPER_MODELS_DIR)) {
    gpuProbeResult = { gpuDetected: false, cudaInfo: [], probed: false, error: 'No model files available for probe' };
    return;
  }

  gpuProbePromise = probeGpuSupport(config.WHISPER_CUDA_DIR, config.WHISPER_MODELS_DIR);
  gpuProbeResult = await gpuProbePromise;
  gpuProbePromise = null;
}

module.exports = {
  transcribe,
  MODEL_FILES,
  MODEL_PREFERENCE,
  listAvailableModels,
  smallestAvailableModel,
  resolveModelName,
};
