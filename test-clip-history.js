/* Smoke test for the persistent clip play history store.
 * Run: node test-clip-history.js
 * Covers v1 -> v2 migration (pack-grouped, human-readable), round-trip load,
 * add/remove semantics, corrupt-file quarantine, and label collision handling.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const clipPlayHistory = require('./game/ClipPlayHistory');

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''}`);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-clip-history-'));
const file = path.join(dir, 'clip-play-history.json');
const names = {
  'ws:111': 'Dragon Ball Z Abridged',
  'custom:Star Trek': 'Star Trek',
  'base:StreamingAssets': 'StreamingAssets',
};
const resolver = (packId) => names[packId] || null;

function readJson() {
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

console.log('\n1. Missing file starts empty');
{
  const info = clipPlayHistory.init(file, { onError: () => {} });
  check('loaded 0', info.loaded === 0, info);
  check('missing flagged', info.missing === true, info);
  check('size 0', clipPlayHistory.size() === 0);
}

console.log('\n2. v1 file migrates to pack-grouped v2');
{
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    clips: [
      'ws:111/_dbzaamp-Clip030',
      'ws:111/_dbzafourth-Clip023',
      'custom:Star Trek/NextGen_6',
      'base:StreamingAssets/InOurHands_3',
    ],
    updatedAt: 1700000000000,
  }), 'utf-8');

  const info = clipPlayHistory.init(file, { onError: () => {} });
  check('loaded 4', info.loaded === 4, info);
  check('detected v1', info.version === 1, info);

  clipPlayHistory.setPackNameResolver(resolver);
  check('migration rewrite happens', clipPlayHistory.flushIfUpgraded() === true);

  const data = readJson();
  check('version 2', data.version === 2, data.version);
  check('ISO updatedAt', typeof data.updatedAt === 'string' && !Number.isNaN(Date.parse(data.updatedAt)), data.updatedAt);
  check('pack keyed by display name', Array.isArray(data.packs['Dragon Ball Z Abridged']), Object.keys(data.packs));
  check('star trek grouped', Array.isArray(data.packs['Star Trek']), Object.keys(data.packs));
  check('full clip ids preserved', data.packs['Dragon Ball Z Abridged'].includes('ws:111/_dbzaamp-Clip030'), data.packs);
  check('pretty printed', fs.readFileSync(file, 'utf-8').includes('\n  "version"'), null);

  // Reload from the v2 file: same set, no rewrite needed.
  const reload = clipPlayHistory.init(file, { onError: () => {} });
  check('v2 reloads 4', reload.loaded === 4 && reload.version === 2, reload);
  check('v2 reload needs no upgrade write', clipPlayHistory.flushIfUpgraded() === false);
}

console.log('\n3. addClipIds is idempotent and persists');
{
  check('add new id -> true', clipPlayHistory.addClipIds(['ws:111/NewClip']) === true);
  check('add same id -> false', clipPlayHistory.addClipIds(['ws:111/NewClip']) === false);
  check('size 5', clipPlayHistory.size() === 5);
  const data = readJson();
  check('new id saved under pack name', data.packs['Dragon Ball Z Abridged'].includes('ws:111/NewClip'), data.packs);
}

console.log('\n4. removePack removes only that pack from history and file');
{
  const removed = clipPlayHistory.removePack('ws:111');
  check('returns removed ids', Array.isArray(removed) && removed.length === 3, removed);
  check('other packs survive', clipPlayHistory.has('custom:Star Trek/NextGen_6') === true);
  check('target pack gone', clipPlayHistory.has('ws:111/_dbzaamp-Clip030') === false);
  const data = readJson();
  check('pack key dropped from file', !('Dragon Ball Z Abridged' in data.packs), Object.keys(data.packs));
  check('unknown pack removes nothing', clipPlayHistory.removePack('ws:999').length === 0);
}

console.log('\n5. removeClips removes individual ids');
{
  check('removed 1', clipPlayHistory.removeClips(['custom:Star Trek/NextGen_6']) === 1);
  check('removed 0 for unknown', clipPlayHistory.removeClips(['custom:Star Trek/NextGen_6']) === 0);
}

console.log('\n6. Corrupt JSON is quarantined, not silently overwritten');
{
  fs.writeFileSync(file, '{"version":2,"packs":{', 'utf-8');
  const info = clipPlayHistory.init(file, { onError: () => {} });
  check('starts empty', info.loaded === 0 && info.quarantined === true, info);
  const files = fs.readdirSync(dir);
  check('corrupt copy preserved', files.some(f => f.includes('.corrupt-') && f.endsWith('.json')), files);
  check('original moved away', !fs.existsSync(file));
  check('new game can still save', clipPlayHistory.addClipIds(['base:StreamingAssets/InOurHands_3']) === true);
  check('fresh file is v2', readJson().version === 2);
}

console.log('\n7. Unrecognized shape is quarantined');
{
  fs.writeFileSync(file, JSON.stringify({ hello: 'world' }), 'utf-8');
  const info = clipPlayHistory.init(file, { onError: () => {} });
  check('quarantined', info.quarantined === true, info);
}

console.log('\n8. Duplicate pack names stay distinct');
{
  clipPlayHistory.init(path.join(dir, 'dup.json'), { onError: () => {} });
  clipPlayHistory.setPackNameResolver(() => 'Same Name');
  clipPlayHistory.addClipIds(['ws:1/a', 'ws:2/b']);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'dup.json'), 'utf-8'));
  const keys = Object.keys(data.packs);
  check('two labels', keys.length === 2, keys);
  check('collision suffixed', keys.includes('Same Name') && keys.includes('Same Name (2)'), keys);
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(failures === 0 ? '\nAll clip-history tests passed.\n' : `\n${failures} clip-history test(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
