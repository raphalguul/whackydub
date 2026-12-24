/* Matrix test for installed Whisper capability → transcription settings.
 * Run: node test-transcribe-capability.js
 * Covers the invariant that a CUDA-only install can never sit on the CPU path,
 * that no package (or no models) forces transcription off, and that a manual
 * CPU preference on a dual install survives reconciliation/restarts.
 */

const { getTranscribeCapability, reconcileTranscribeSettings } = require('./electron/transcribe-capability');

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''}`);
  }
}

const deps = {
  binaryManager: {
    validateWhisperCpuFolder: (dir) => dir === 'cpu-ok' ? ['whisper.cpp.exe'] : null,
    validateWhisperCudaFolder: (dir) => dir === 'cuda-ok'
      ? { valid: true, found: ['whisper.cpp.cuda.exe'], cudaCheck: { valid: true, missing: [] } }
      : dir === 'cuda-broken'
        ? { valid: false, found: ['whisper.cpp.cuda.exe'], cudaCheck: { valid: false, missing: ['ggml-cuda.dll'] } }
        : null,
  },
  transcribe: {
    listAvailableModels: (dir) => dir === 'models-ok' ? ['large', 'tiny'] : [],
  },
};

const CPU = 'cpu-ok';
const CUDA = 'cuda-ok';
const MODELS = 'models-ok';

function caps(cpuDir, cudaDir, modelsDir, saved = {}) {
  return getTranscribeCapability({
    cpuDir, cudaDir, modelsDir,
    transcribeEnabled: saved.transcribeEnabled,
    transcribeUseCuda: saved.transcribeUseCuda,
  }, deps);
}

console.log('\n1. No package installed');
{
  const c = caps(null, null, MODELS, { transcribeEnabled: true, transcribeUseCuda: false });
  check('canTranscribe false', c.canTranscribe === false, c);
  check('enabled forced false', c.enabled === false, c);
  check('useCuda false', c.useCuda === false, c);
}

console.log('\n2. Broken/incomplete CUDA folder is not a backend');
{
  const c = caps(null, 'cuda-broken', MODELS, { transcribeEnabled: true, transcribeUseCuda: true });
  check('cudaInstalled false', c.cudaInstalled === false, c);
  check('enabled forced false', c.enabled === false, c);
  check('useCuda false', c.useCuda === false, c);
}

console.log('\n3. No models installed');
{
  const c = caps(CPU, CUDA, null, { transcribeEnabled: true, transcribeUseCuda: false });
  check('modelsInstalled false', c.modelsInstalled === false, c);
  check('canTranscribe false', c.canTranscribe === false, c);
  check('enabled forced false', c.enabled === false, c);
}

console.log('\n4. CUDA-only install with stale transcribeUseCuda:false');
{
  const c = caps(null, CUDA, MODELS, { transcribeEnabled: true, transcribeUseCuda: false });
  check('cpuInstalled false, cudaInstalled true', !c.cpuInstalled && c.cudaInstalled, c);
  check('useCuda forced true', c.useCuda === true, c);
  check('enabled true', c.enabled === true, c);
}

console.log('\n5. CUDA-only install with explicit transcription opt-out');
{
  const c = caps(null, CUDA, MODELS, { transcribeEnabled: false, transcribeUseCuda: false });
  check('useCuda still forced true (CUDA locked ON)', c.useCuda === true, c);
  check('enabled stays false (master toggle honored)', c.enabled === false, c);
}

console.log('\n6. CPU-only install');
{
  const c = caps(CPU, null, MODELS, { transcribeEnabled: true, transcribeUseCuda: true });
  check('useCuda forced false', c.useCuda === false, c);
  check('enabled true', c.enabled === true, c);
}

console.log('\n7. Both installed — CUDA preferred by default, manual CPU choice persists');
{
  const fresh = caps(CPU, CUDA, MODELS, {});
  check('default useCuda true', fresh.useCuda === true, fresh);
  check('default enabled true', fresh.enabled === true, fresh);

  const manual = caps(CPU, CUDA, MODELS, { transcribeEnabled: true, transcribeUseCuda: false });
  check('manual CPU choice honored', manual.useCuda === false, manual);
  check('transcription still enabled', manual.enabled === true, manual);
}

console.log('\n8. Reconciliation patch on boot (persisted settings fix)');
{
  const stale = {
    whisperCpuDir: null,
    whisperCudaDir: CUDA,
    whisperModelsDir: MODELS,
    transcribeEnabled: true,
    transcribeUseCuda: false,
  };
  const r = reconcileTranscribeSettings(stale, {}, deps);
  check('changed true', r.changed === true, r);
  check('patch forces CUDA', r.patch.transcribeUseCuda === true, r.patch);
  check('patch keeps transcription on', r.patch.transcribeEnabled === true, r.patch);

  const settled = { ...stale, ...r.patch };
  const r2 = reconcileTranscribeSettings(settled, {}, deps);
  check('second boot is a no-op', r2.changed === false, r2);

  const manualOff = { ...stale, whisperCpuDir: CPU, transcribeUseCuda: false };
  const r3 = reconcileTranscribeSettings(manualOff, {}, deps);
  check('manual CPU choice survives boot', r3.changed === false && r3.patch.transcribeUseCuda === false, r3);
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`);
process.exit(failures ? 1 : 0);
