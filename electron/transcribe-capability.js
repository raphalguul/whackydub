const binaryManager = require('./binary-manager');
const transcribe = require('../transcribe');

/**
 * Derive the usable transcription settings from what is actually installed.
 *
 * With `transcribeUseCuda: false`, transcribe.js selects WHISPER_CPU_DIR. A
 * CUDA-only install left on that setting cannot complete transcription, so the
 * installed binaries constrain the settings:
 *   - no CPU and no CUDA (or no model files) → transcription forced OFF
 *   - CUDA installed, CPU missing             → CUDA forced ON (locked)
 *   - both installed                          → honor an explicit CPU choice,
 *                                                otherwise prefer CUDA
 *   - an explicit transcription opt-out is respected whenever transcription
 *     is possible, so the host can still turn the feature off entirely
 *
 * `deps` exists so the matrix can be unit-tested without real binaries/GPUs.
 */
function getTranscribeCapability(input = {}, deps = {}) {
  const bm = deps.binaryManager || binaryManager;
  const tr = deps.transcribe || transcribe;

  const cpuDir = input.cpuDir || null;
  const cudaDir = input.cudaDir || null;
  const modelsDir = input.modelsDir || null;

  const cpuInstalled = !!(cpuDir && bm.validateWhisperCpuFolder(cpuDir));
  const cudaCheck = cudaDir ? bm.validateWhisperCudaFolder(cudaDir) : null;
  const cudaInstalled = !!(cudaCheck && cudaCheck.valid);
  const availableModels = modelsDir ? tr.listAvailableModels(modelsDir) : [];
  const modelsInstalled = availableModels.length > 0;
  const hasBinary = cpuInstalled || cudaInstalled;
  const canTranscribe = hasBinary && modelsInstalled;

  const useCuda = !cudaInstalled ? false
    : !cpuInstalled ? true
    : input.transcribeUseCuda !== false;

  const enabled = canTranscribe && input.transcribeEnabled !== false;

  return {
    cpuInstalled,
    cudaInstalled,
    modelsInstalled,
    availableModels,
    hasBinary,
    canTranscribe,
    enabled,
    useCuda,
  };
}

/**
 * Compare persisted settings against the installed binaries and return the
 * corrected patch. Callers only write to settings.json when `changed` is true.
 */
function reconcileTranscribeSettings(settings = {}, paths = {}, deps = {}) {
  const capability = getTranscribeCapability({
    cpuDir: paths.cpuDir !== undefined ? paths.cpuDir : settings.whisperCpuDir,
    cudaDir: paths.cudaDir !== undefined ? paths.cudaDir : settings.whisperCudaDir,
    modelsDir: paths.modelsDir !== undefined ? paths.modelsDir : settings.whisperModelsDir,
    transcribeEnabled: settings.transcribeEnabled,
    transcribeUseCuda: settings.transcribeUseCuda,
  }, deps);
  const patch = {
    transcribeEnabled: capability.enabled,
    transcribeUseCuda: capability.useCuda,
  };
  const changed = settings.transcribeEnabled !== patch.transcribeEnabled
    || settings.transcribeUseCuda !== patch.transcribeUseCuda;
  return { capability, patch, changed };
}

module.exports = { getTranscribeCapability, reconcileTranscribeSettings };
