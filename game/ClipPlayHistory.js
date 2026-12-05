const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let _filePath = null;
let _clips = new Set();
let _packNameResolver = null;
let _onError = null;
let _needsRewrite = false;
let _loadedVersion = null;

function report(message, err) {
  const text = err ? `${message}: ${err.message}` : message;
  if (typeof _onError === 'function') {
    try { _onError(text); } catch {}
  }
  console.error(`[clip-history] ${text}`);
}

// Clip IDs are `<packId>/<basename>`; basenames never contain '/', so the last
// slash separates the pack id even if a pack id itself contains one.
function packIdOf(clipId) {
  const idx = clipId.lastIndexOf('/');
  return idx > 0 ? clipId.slice(0, idx) : clipId;
}

function packLabel(packId) {
  if (typeof _packNameResolver === 'function') {
    try {
      const name = _packNameResolver(packId);
      if (typeof name === 'string' && name.trim()) return name.trim();
    } catch {}
  }
  return packId;
}

function buildPayload() {
  const groups = new Map();
  for (const id of _clips) {
    const pid = packIdOf(id);
    if (!groups.has(pid)) groups.set(pid, new Set());
    groups.get(pid).add(id);
  }

  const packIds = Array.from(groups.keys()).sort((a, b) => {
    const byName = packLabel(a).localeCompare(packLabel(b));
    return byName !== 0 ? byName : a.localeCompare(b);
  });

  const usedLabels = new Set();
  const packs = {};
  for (const pid of packIds) {
    let label = packLabel(pid);
    if (usedLabels.has(label)) {
      let n = 2;
      while (usedLabels.has(`${label} (${n})`)) n++;
      label = `${label} (${n})`;
    }
    usedLabels.add(label);
    packs[label] = Array.from(groups.get(pid)).sort();
  }

  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    packs,
  };
}

function quarantine(reason, err) {
  report(`Play history ${_filePath} ${reason}${err ? ` (${err.message})` : ''} — quarantined, starting empty`);
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = `${_filePath.replace(/\.json$/i, '')}.corrupt-${stamp}.json`;
    fs.renameSync(_filePath, dest);
    report(`Corrupt play history preserved at ${dest}`);
  } catch (e) {
    report('Failed to quarantine corrupt play history', e);
  }
}

function loadFrom(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  // v2: { version: 2, packs: { "<pack name>": ["<full clip id>", ...] } }
  if (data.packs && typeof data.packs === 'object' && !Array.isArray(data.packs)) {
    for (const group of Object.values(data.packs)) {
      const list = Array.isArray(group)
        ? group
        : (group && Array.isArray(group.clips) ? group.clips : null);
      if (!list) continue;
      for (const id of list) {
        if (typeof id === 'string' && id) _clips.add(id);
      }
    }
    _loadedVersion = 2;
    return _clips.size;
  }

  // v1: { version: 1, clips: ["<full clip id>", ...] }
  if (Array.isArray(data.clips)) {
    for (const id of data.clips) {
      if (typeof id === 'string' && id) _clips.add(id);
    }
    _loadedVersion = 1;
    _needsRewrite = true;
    return _clips.size;
  }

  return null;
}

function init(filePath, options = {}) {
  _filePath = filePath || null;
  _clips = new Set();
  _needsRewrite = false;
  _loadedVersion = null;
  if (typeof options.onError === 'function') _onError = options.onError;

  const result = { loaded: 0, version: null, quarantined: false, missing: false };
  if (!_filePath) return result;

  let raw;
  try {
    raw = fs.readFileSync(_filePath, 'utf-8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      result.missing = true;
    } else {
      report('Failed to read play history', e);
    }
    return result;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    quarantine('is not valid JSON', e);
    result.quarantined = true;
    return result;
  }

  if (loadFrom(data) === null) {
    quarantine('has an unrecognized format');
    result.quarantined = true;
    return result;
  }

  result.loaded = _clips.size;
  result.version = _loadedVersion;
  return result;
}

function setPackNameResolver(fn) {
  _packNameResolver = typeof fn === 'function' ? fn : null;
}

function has(clipId) {
  return _clips.has(clipId);
}

function getAll() {
  return Array.from(_clips);
}

function size() {
  return _clips.size;
}

function addClipIds(clipIds) {
  let changed = false;
  for (const id of clipIds) {
    if (id && !_clips.has(id)) {
      _clips.add(id);
      changed = true;
    }
  }
  if (changed) save();
  return changed;
}

function removeClips(clipIds) {
  let removed = 0;
  for (const id of clipIds) {
    if (_clips.delete(id)) removed++;
  }
  if (removed) save();
  return removed;
}

// Removes every clip belonging to `packId`; returns the removed clip IDs so the
// caller can also drop them from per-room used sets.
function removePack(packId) {
  if (!packId || typeof packId !== 'string') return [];
  const prefix = packId.endsWith('/') ? packId : `${packId}/`;
  const removed = [];
  for (const id of _clips) {
    if (id.startsWith(prefix)) removed.push(id);
  }
  for (const id of removed) _clips.delete(id);
  if (removed.length) save();
  return removed;
}

function save() {
  if (!_filePath) return false;
  const payload = `${JSON.stringify(buildPayload(), null, 2)}\n`;
  const tmp = `${_filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(_filePath), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf-8');
    // Keep the last good file around so an accidental truncation is recoverable.
    try {
      if (fs.existsSync(_filePath)) fs.copyFileSync(_filePath, `${_filePath}.bak`);
    } catch (e) {
      report('Failed to write play history backup', e);
    }
    fs.renameSync(tmp, _filePath);
    _needsRewrite = false;
    _loadedVersion = 2;
    return true;
  } catch (e) {
    report('Failed to save play history', e);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

// Rewrites a v1 file in the new readable format once a pack-name resolver is
// available. Returns true when a migration write happened.
function flushIfUpgraded() {
  if (!_needsRewrite || !_filePath) return false;
  return save();
}

module.exports = {
  init,
  has,
  getAll,
  size,
  addClipIds,
  removeClips,
  removePack,
  setPackNameResolver,
  flushIfUpgraded,
};
