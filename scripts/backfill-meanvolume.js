const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CACHE_DIR = path.join(process.cwd(), 'cache', 'compressed');
const FFMPEG = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

function getMeanVolume(sourcePath) {
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const result = spawnSync(FFMPEG, [
    '-i', sourcePath,
    '-af', 'volumedetect',
    '-vn', '-sn', '-dn',
    '-f', 'null',
    nullDevice,
  ], { timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });

  if (result.error || result.status !== 0) {
    return null;
  }

  const stderr = result.stderr?.toString() || '';
  const match = stderr.match(/mean_volume:\s*([-.\d]+)\s*dB/);
  return match ? parseFloat(match[1]) : null;
}

async function main() {
  if (!fs.existsSync(CACHE_DIR)) {
    console.log('Cache directory not found:', CACHE_DIR);
    return;
  }

  const files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.meta.json'));
  console.log(`Found ${files.length} meta files`);

  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const file of files) {
    const metaPath = path.join(CACHE_DIR, file);
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    } catch {
      console.warn(`  SKIP (bad JSON): ${file}`);
      skipped++;
      continue;
    }

    if (meta.meanVolume !== undefined && meta.meanVolume !== null) {
      skipped++;
      continue;
    }

    const sourcePath = meta.sourcePath;
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      console.warn(`  SKIP (source not found): ${file} -> ${sourcePath}`);
      skipped++;
      continue;
    }

    console.log(`  Measuring: ${file}...`);
    const meanVolume = getMeanVolume(sourcePath);
    if (meanVolume === null) {
      console.warn(`  FAIL: ${file}`);
      failed++;
      continue;
    }

    meta.meanVolume = meanVolume;
    meta.version = 2;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    console.log(`  DONE: ${file} -> meanVolume=${meanVolume} dB`);
    updated++;
  }

  console.log(`\nComplete: ${updated} updated, ${skipped} skipped, ${failed} failed`);
}

main().catch(console.error);
