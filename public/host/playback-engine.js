/* ── Playback Engine ────────────────────────────────────
   Shared audio graph, dub muting, drift correction, and
   subtitle rendering for both normal and same-video modes.
   ─────────────────────────────────────────────────────── */

const PlaybackEngine = (() => {
  let sharedCtx = null;
  let sharedGlobalGain = null;
  const graphs = new Map(); // videoEl → { clipGain, clipSource, recordingGain, lastBaseCtxTime, lastStartVideoMs }

  function esc(text) {
    const d = document.createElement('div');
    d.textContent = text;
    return d.innerHTML;
  }

  // Mirrors splitSpeakerLine() in game/SrtParser.js (this file can't require
  // Node modules). Only used by the stripSpeakers fallback below, i.e. for
  // segments that reached the client without a parsed script.
  const SPEAKER_CHAR_OK = /[\p{L}\p{M}\p{N}\p{Zs}\p{Pd}_'‘’"“”()\[\]#+\/.&]/u;
  const SPEAKER_LINE_RE = /^([^\n:]+):[ \t]*/u;
  function stripSpeakerLabel(text) {
    const m = text.match(SPEAKER_LINE_RE);
    if (!m) return text;
    const name = m[1];
    if (name.length > 40 || !/\p{L}/u.test(name)) return text;
    for (const ch of name) {
      if (!SPEAKER_CHAR_OK.test(ch)) return text;
    }
    return text.slice(m[0].length);
  }

  function ensureAudioGraph(videoEl, { volumeId, clipVolumeId, recordingVolumeId, boostId } = {}) {
    const resolvedVolumeId = volumeId || clipVolumeId || recordingVolumeId;
    if (!sharedCtx) {
      sharedCtx = new (window.AudioContext || window.webkitAudioContext)();
      sharedGlobalGain = sharedCtx.createGain();
      sharedGlobalGain.gain.value = boostId && document.getElementById(boostId)?.checked ? 2.0 : 1.0;
      sharedGlobalGain.connect(sharedCtx.destination);
    } else if (sharedCtx.state === 'suspended') {
      sharedCtx.resume();
    }

    let graph = graphs.get(videoEl);
    if (!graph) {
      const initialVolume = resolvedVolumeId ? parseFloat(document.getElementById(resolvedVolumeId)?.value || 1) : 1;
      const clipGain = sharedCtx.createGain();
      clipGain.gain.value = initialVolume;
      clipGain.connect(sharedGlobalGain);

      const clipSource = sharedCtx.createMediaElementSource(videoEl);
      clipSource.connect(clipGain);

      const recordingGain = sharedCtx.createGain();
      recordingGain.gain.value = initialVolume;
      recordingGain.connect(sharedGlobalGain);

      graph = { clipGain, clipSource, recordingGain, lastBaseCtxTime: 0, lastStartVideoMs: 0,
                lastRescheduleTime: 0,
                desiredClipVolume: initialVolume };
      graphs.set(videoEl, graph);
    }

    return { audioCtx: sharedCtx, globalGain: sharedGlobalGain, ...graph };
  }

  function setVolume(videoEl, value) {
    const graph = graphs.get(videoEl);
    if (!graph) return;
    graph.desiredClipVolume = value;
    graph.clipGain.gain.value = value;
    graph.recordingGain.gain.value = value;
  }

  function setClipVolume(videoEl, value) {
    setVolume(videoEl, value);
  }

  function setRecordingVolume(videoEl, value) {
    setVolume(videoEl, value);
  }

  function setBoostEnabled(enabled) {
    if (sharedGlobalGain) sharedGlobalGain.gain.value = enabled ? 2.0 : 1.0;
  }

  function scheduleDubMuting(videoEl, dubTimings) {
    const graph = graphs.get(videoEl);
    if (!graph || !sharedCtx) return;
    const { clipGain } = graph;
    const currentVideoMs = videoEl.currentTime * 1000;
    const currentCtxTime = sharedCtx.currentTime;
    const clipVol = graph.desiredClipVolume;

    clipGain.gain.cancelScheduledValues(sharedCtx.currentTime);

    const initiallyInDub = dubTimings.some(d => currentVideoMs >= d.startMs && currentVideoMs <= d.endMs);
    clipGain.gain.setValueAtTime(initiallyInDub ? 0 : clipVol, sharedCtx.currentTime);

    for (const dub of dubTimings) {
      if (dub.endMs <= currentVideoMs) continue;
      const muteStart = Math.max(dub.startMs, currentVideoMs);
      const muteEnd = dub.endMs;
      const tMuteStart = currentCtxTime + (muteStart - currentVideoMs) / 1000;
      const tMuteEnd = currentCtxTime + (muteEnd - currentVideoMs) / 1000;
      if (!initiallyInDub || muteStart > currentVideoMs) {
        clipGain.gain.setValueAtTime(clipVol, tMuteStart);
        clipGain.gain.linearRampToValueAtTime(0, tMuteStart + 0.005);
      }
      clipGain.gain.setValueAtTime(0, tMuteEnd);
      clipGain.gain.linearRampToValueAtTime(clipVol, tMuteEnd + 0.01);
    }

    graph.lastBaseCtxTime = currentCtxTime;
    graph.lastStartVideoMs = currentVideoMs;
  }

  function cancelScheduledMuting(videoEl) {
    const graph = graphs.get(videoEl);
    if (!graph || !sharedCtx) return;
    graph.clipGain.gain.cancelScheduledValues(sharedCtx.currentTime);
    graph.clipGain.gain.setValueAtTime(0, sharedCtx.currentTime);
  }

  function checkDrift(videoEl, dubTimings, rescheduleFn, threshold = 200) {
    const graph = graphs.get(videoEl);
    if (!graph || !sharedCtx || graph.lastBaseCtxTime <= 0) return;
    if (videoEl.paused || videoEl.ended) return;
    const expectedMs = graph.lastStartVideoMs + (sharedCtx.currentTime - graph.lastBaseCtxTime) * 1000;
    const currentVideoMs = videoEl.currentTime * 1000;
    const drift = Math.abs(expectedMs - currentVideoMs);
    if (drift > threshold) {
      // Debounce: re-scheduling re-anchors the drift baseline, so if the
      // drift persists (e.g. the video is stalled) re-running it every frame
      // only spams the log and churns AudioParam schedules. Cap it at 1/s.
      const now = performance.now();
      if (graph.lastRescheduleTime && now - graph.lastRescheduleTime < 1000) return;
      graph.lastRescheduleTime = now;
      console.warn('[drift] re-scheduling', { expectedMs, ct: currentVideoMs, drift });
      rescheduleFn();
    }
  }

  function getDubStartOffset(dubTimings, currentDubStartMs) {
    let offset = 0;
    for (const d of dubTimings) {
      if (d.startMs >= currentDubStartMs) break;
      offset += d.durationMs;
    }
    return offset / 1000;
  }

  function renderSubtitleOverlay(el, segments, currentMs, { getDubLabel, stripSpeakers = false } = {}) {
    if (!el) return;
    const active = segments.filter(s => currentMs >= s.startMs && currentMs <= s.endMs);
    if (active.length === 0) { el.innerHTML = ''; return; }
    el.innerHTML = active.map(s => {
      if (s.isDub) {
        const label = getDubLabel ? getDubLabel(s) : null;
        if (label) return `<div class="subtitle-line dub">${label}</div>`;
        if (!s.script) return `<div class="subtitle-line dub">${esc(s.text)}</div>`;
        return s.script.map(block => {
          const joined = block.lines.map(l => esc(l)).join(' ');
          return `<div class="subtitle-line dub">${joined}</div>`;
        }).join('');
      }
      if (s.script) {
        return s.script.map(block => {
          const joined = block.lines.map(l => esc(l)).join(' ');
          return `<div class="subtitle-line">${joined}</div>`;
        }).join('');
      }
      let displayText = s.text;
      if (stripSpeakers) displayText = stripSpeakerLabel(displayText);
      return `<div class="subtitle-line">${esc(displayText)}</div>`;
    }).join('');
  }

  function teardownAudio(videoEl) {
    const graph = graphs.get(videoEl);
    if (!graph) return;
    if (sharedCtx) {
      graph.clipGain.gain.cancelScheduledValues(sharedCtx.currentTime);
      graph.clipGain.gain.setValueAtTime(0, sharedCtx.currentTime);
    }
  }

  function closeAll() {
    if (sharedCtx && sharedCtx.state !== 'closed') {
      sharedCtx.suspend().catch(() => {});
    }
    sharedCtx = null;
    sharedGlobalGain = null;
    graphs.clear();
  }

  return {
    esc,
    ensureAudioGraph,
    setVolume,
    setClipVolume,
    setRecordingVolume,
    setBoostEnabled,
    scheduleDubMuting,
    cancelScheduledMuting,
    checkDrift,
    getDubStartOffset,
    renderSubtitleOverlay,
    teardownAudio,
    closeAll,
  };
})();
