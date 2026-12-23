/* ── State ─────────────────────────────────────────── */

let socket;
let playerId = null;
let currentRoom = null;
let currentClipData = null;
let dubTimings = [];
let subtitleSegments = [];
let mediaRecorder = null;
let currentTakeChunks = null;
let recorderGeneration = 0;
let stream = null;
let voteTimerInterval = null;
let recordTimerInterval = null;
let watchRafId = null;
let watchRafLoop = null;
let reconnectToken = null;
let permanentDisconnect = false;
let pauseRequestDenied = false;
let isPaused = false;
let isAudience = false;
let gameStateCache = null;
let serverKnownOffline = null;

let wakeLock = null;
let wakeLockFallback = null;
let keepaliveInterval = null;

// Soft reconnect: a transport blip keeps the current screen (playback, voting,
// whatever) and only escalates to the full reconnect screen after this long.
// socket.io retries forever, so 'reconnect_failed' never fires — this timer
// is the real escalation.
const SOFT_RECONNECT_GRACE_MS = 8000;
// How long any join/resume spinner may exist before giving up and revealing
// the join screen. Event-driven hiding happens first; this is the backstop.
const JOIN_OVERLAY_WATCHDOG_MS = 15000;
let softReconnectTimer = null;
let lastDisconnectReason = null;

let audienceSfxRecordingType = null;
let audienceSfxProgress = { wtf: false, eww: false, love: false };
let pendingSameVideoRecord = false;
let sameVideoResyncTimer = null;

/* ── Session storage ─────────────────────────────────────────
 * Player and audience sessions keep SEPARATE token keys. Sharing one key let
 * an audience join leave a stale player token behind, and the next socket
 * connect would then auto-reconnect as that old player — silently evicting
 * whoever really held the seat. Role switches must clear the other role's keys.
 */

function saveSession(prefix, token, room) {
  sessionStorage.setItem(`${prefix}-token`, token);
  sessionStorage.setItem(`${prefix}-room`, room);
  localStorage.setItem(`${prefix}-token`, token);
  localStorage.setItem(`${prefix}-room`, room);
}

function readSession(prefix) {
  return {
    token: sessionStorage.getItem(`${prefix}-token`) || localStorage.getItem(`${prefix}-token`),
    room: sessionStorage.getItem(`${prefix}-room`) || localStorage.getItem(`${prefix}-room`),
  };
}

function clearSession(prefix) {
  sessionStorage.removeItem(`${prefix}-token`);
  sessionStorage.removeItem(`${prefix}-room`);
  localStorage.removeItem(`${prefix}-token`);
  localStorage.removeItem(`${prefix}-room`);
}

function clearAllSessions() {
  clearSession('wd');
  clearSession('wd-audience');
  reconnectToken = null;
}

const SFX_AWARD_TYPES = ['wtf', 'eww', 'love'];
const SFX_AWARD_NAMES = { wtf: 'Fucked Up', eww: 'Gross', love: 'Beloved' };
const SFX_AWARD_EMOJI = { wtf: '😡', eww: '🤢', love: '❤️' };

let redirectTimer = null;

const isFirefoxAndroid = typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('firefox') && /android/i.test(navigator.userAgent);

// Lazy mic check result: null = not yet tested, true/false = result
let micAccessCached = null;

// ── Joining overlay (auto-join from hub) ────────────────────
let joinOverlayTimer = null;
function showJoinOverlay(room, name) {
  if (!document.getElementById('join-overlay')) {
    const overlay = document.createElement('div');
    overlay.id = 'join-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(13,13,14,.98);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:10000;color:#fff;font-family:system-ui;gap:1rem;animation:fadeIn .2s ease';
    overlay.innerHTML = `
      <style>
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes spin { to { transform: rotate(360deg); } }
        #join-overlay .spinner { width: 48px; height: 48px; border: 4px solid #2a2a2c; border-top-color: #ff6b35; border-radius: 50%; animation: spin 1s linear infinite; }
        #join-overlay.fade-out { animation: fadeOut .3s ease forwards; }
        @keyframes fadeOut { to { opacity: 0; } }
      </style>
      <div class="spinner"></div>
      <div style="font-size:1.2rem">Joining Whacky Dub…</div>
      <div style="font-size:.85rem;color:#888">Connecting to room <strong id="overlay-room">${escapeHtml(room)}</strong> as <strong>${escapeHtml(name)}</strong></div>
    `;
    document.body.appendChild(overlay);
  }
  // watchdog: no spinner may outlive its reason (also covers the inline
  // overlay created by index.html before game.js loads)
  joinOverlayTimer = setTimeout(hideJoinOverlay, JOIN_OVERLAY_WATCHDOG_MS);
}
function hideJoinOverlay() {
  if (joinOverlayTimer) { clearTimeout(joinOverlayTimer); joinOverlayTimer = null; }
  const overlay = document.getElementById('join-overlay');
  if (overlay) {
    overlay.classList.add('fade-out');
    setTimeout(() => overlay.remove(), 300);
  }
}

/* ── Soft reconnect banner ───────────────────────────── */

function showReconnectBanner(reason) {
  const el = document.getElementById('reconnect-banner');
  if (!el) return;
  el.textContent = `⚠ Connection lost${reason ? ` (${reason})` : ''} — reconnecting…`;
  el.style.display = 'flex';
}

function hideReconnectBanner() {
  const el = document.getElementById('reconnect-banner');
  if (el) el.style.display = 'none';
}

function cancelSoftReconnect() {
  if (softReconnectTimer) { clearTimeout(softReconnectTimer); softReconnectTimer = null; }
  hideReconnectBanner();
}

/* ── Session URL (?room=&name=) ──────────────────────────
 * Refresh must resume the same way every time, so the join params are kept in
 * the URL for the life of the session and stripped on terminal events only.
 */

function syncSessionUrl() {
  try {
    const name = localStorage.getItem('wd-last-name');
    if (!currentRoom || !name) return;
    const params = new URLSearchParams(window.location.search);
    params.set('room', currentRoom);
    params.set('name', name);
    if (isAudience) params.set('audience', 'true');
    else params.delete('audience');
    history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
  } catch (e) {}
}

function clearSessionUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('room') && !params.has('name')) return;
    history.replaceState(null, '', window.location.pathname);
  } catch (e) {}
}

function getFirefoxMicHelp() {
  return 'To fix this in Firefox for Android:\n'
    + '1. Tap the shield icon 🛡 in the address bar\n'
    + '2. Toggle Enhanced Tracking Protection OFF for this site\n'
    + '3. If that doesn\'t work: Firefox Settings → Privacy → Enhanced Tracking Protection → Custom → turn off Fingerprint Protection\n'
    + '\nOr use Chrome or Safari for the best experience.';
}

document.addEventListener('contextmenu', e => e.preventDefault());

// Web Audio API for reliable dub muting
let audioCtx = null;
let videoSourceNode = null;
let videoGainNode = null;
let visibilityHandler = null;
let scheduleTransitions = null;
let currentNormalization = 1;

let recordingLocked = false;
let recordingNaturallyEnded = false;
let playbackBaseCtxTime = 0;
let playbackStartVideoMs = 0;

// iOS: the default audio session on iOS is "ambient", which the physical silent
// switch mutes. Whacky Dub routes clip audio through the Web Audio API, so on an
// iPhone with silent ON the player hears nothing on first play even though the
// <video> element plays. Opting the page into a play-and-record session (the
// category used by apps that both play and record) makes its audio ignore the
// silent switch. Feature-detected, so it's a no-op on Android/desktop, and it only
// runs within a user gesture as iOS requires. Type kept as a constant so it can be
// flipped during iOS testing (e.g. 'playback').
const MOBILE_AUDIO_SESSION_TYPE = 'play-and-record';
function primeIOSAudioSession() {
  if ('audioSession' in navigator && navigator.audioSession) {
    try { navigator.audioSession.type = MOBILE_AUDIO_SESSION_TYPE; } catch (e) {}
  }
}
['pointerdown', 'keydown'].forEach(evt => {
  window.addEventListener(evt, primeIOSAudioSession, { once: true });
});

function clearSubtitleStack() {
  const subtitlesEl = document.getElementById('subtitles-overlay');
  if (subtitlesEl) subtitlesEl.innerHTML = '';
}

function clearRecordSubtitles() {
  const recordSubtitlesEl = document.getElementById('record-subtitles');
  if (recordSubtitlesEl) recordSubtitlesEl.innerHTML = '';
}

function cleanupPlayerState() {
  const video = document.getElementById('clip-video');
  if (video) { video.pause(); video.removeAttribute('src'); }
  const prevAudio = document.getElementById('preview-audio');
  if (prevAudio) { prevAudio.pause(); prevAudio.removeAttribute('src'); }
  if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; watchRafLoop = null; }
  clearSubtitleStack();
  clearRecordSubtitles();
  recordingLocked = false;
  recordingNaturallyEnded = false;
  pendingSameVideoRecord = false;
  stopSameVideoResync();
  if (recordTimerInterval) { clearInterval(recordTimerInterval); recordTimerInterval = null; }
  if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
  detachRecorder();
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  currentTakeChunks = null;

  if (videoSourceNode) {
    try { videoSourceNode.disconnect(); } catch (e) {}
    videoSourceNode = null;
  }
  if (videoGainNode) {
    try { videoGainNode.disconnect(); } catch (e) {}
    videoGainNode = null;
  }
  if (audioCtx) {
    try { audioCtx.close(); } catch (e) {}
    audioCtx = null;
  }
  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler);
    visibilityHandler = null;
  }
  scheduleTransitions = null;
  releaseWakeLock();
}

function stopClipPlayback() {
  const video = document.getElementById('clip-video');
  if (video) video.pause();
  if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; watchRafLoop = null; }
  clearSubtitleStack();
}

/* ── Screens ───────────────────────────────────────── */

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  if (id === 'screen-join') initBrowserWarning();
  updateAudienceLeaveButton();
}

// The leave control is global so audience members can bail out of a game in
// progress (to go join as a player) instead of only from the lobby.
function updateAudienceLeaveButton() {
  const wrap = document.getElementById('audience-leave-wrap');
  if (wrap) wrap.style.display = (isAudience && !permanentDisconnect) ? 'block' : 'none';
}

/* ── Socket ────────────────────────────────────────── */

socket = io({
  reconnection: true,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
  reconnectionAttempts: Infinity,
  timeout: 30000,
  transports: ['websocket'],
});

socket.on('connect', () => {
  startKeepalive();
  if (socket.recovered) {
    // Connection state recovery kept our socket id and replayed every packet
    // missed during the drop — no token dance, and no screen re-routing: the
    // replayed events already put us back exactly where we were.
    cancelSoftReconnect();
    hideJoinOverlay();
    // Exception: same-video DUB start is a fragile two-signal handshake. If the
    // recovered session missed the start/clip-data events, do a read-only state
    // resync (no token resume, no screen clobber) so the player can "clock in".
    if (!isAudience && gameStateCache?.settings?.sameVideoMode && gameStateCache?.state === 'dub' && !isSameVideoRecordingActive()) {
      console.log('[player] recovered during same-video dub; requesting resync');
      requestSameVideoPhaseResync('socket-recovered');
      ensureSameVideoResync('socket-recovered');
    }
    return;
  }
  // Auto-resume if we have a saved session. Player and audience sessions use
  // separate keys, but we still try both in turn: a session saved by an older
  // build can hold a stale player token alongside a live audience one, and the
  // player attempt must not swallow the audience resume.
  resumeStoredSessions();
});

// ── One resume path for every caller (connect handler, Reconnect button) ──
// Attempts a resume for one session prefix. Returns true if a resume was
// initiated (a token existed); onDone(ok, res) fires when the server answers.
function attemptResume(prefix, onDone) {
  const session = readSession(prefix);
  if (!session.token || !session.room) return false;
  const event = prefix === 'wd-audience' ? 'reconnect-audience' : 'reconnect-game';
  socket.emit(event, { roomCode: session.room, token: session.token }, (res) => {
    if (res?.success) {
      applyResumeSuccess(prefix, session, res);
      onDone && onDone(true, res);
    } else {
      // Dead token (expired, kicked, or game gone) — drop it so it is never
      // retried on future connects, then let the next candidate try.
      console.log(`[player] resume ${event} failed:`, res?.error);
      clearSession(prefix);
      reconnectToken = null;
      onDone && onDone(false, res);
    }
  });
  return true;
}

// Tries player session first, then audience, then falls back to the join
// screen. done(true) means a resume succeeded.
function resumeStoredSessions(done) {
  const queue = ['wd', 'wd-audience'];
  const next = () => {
    const prefix = queue.shift();
    if (!prefix) {
      showJoinScreen();
      done && done(false);
      return;
    }
    const started = attemptResume(prefix, (ok) => {
      if (ok) done && done(true);
      else next();
    });
    if (!started) next();
  };
  next();
}

function applyResumeSuccess(prefix, session, res) {
  if (res.customEmojiMap) window.customEmojiMap = res.customEmojiMap;
  playerId = res.playerId;
  currentRoom = session.room;
  permanentDisconnect = false;
  isAudience = prefix === 'wd-audience';
  // The server rotates audience tokens on every rebind, so store whatever
  // came back rather than the one we just spent.
  reconnectToken = res.token || session.token;
  saveSession(prefix, reconnectToken, session.room);
  gameStateCache = res.gameState;
  hideJoinOverlay();
  cancelSoftReconnect();
  routeResumeScreen(res);
  syncSessionUrl();
  requestWakeLock();
}

// Screen routing for a resumed session. The server replays the current phase
// right after the ack (voting-open / round-results / playback-started /
// dub-phase), and each of those handlers routes too — the screens picked here
// are the ones that make sense before those events land, so a refreshed page
// never sits on the join screen in between.
function routeResumeScreen(res) {
  const gs = res.gameState;
  if (!gs) { showScreen('screen-watch'); return; }
  if (gs.state === 'lobby') {
    renderLobby(gs);
    showScreen('screen-lobby');
  } else if (gs.state === 'playback') {
    showScreen('screen-playback-wait');
  } else if (gs.state === 'dub' && res.alreadySubmitted) {
    recordingLocked = true;
    showScreen('screen-playback-wait');
  } else if (gs.state === 'dub' && gs.settings?.sameVideoMode && !isAudience) {
    socket.emit('request-same-video-phase', { roomCode: currentRoom });
    showScreen('screen-watch');
  } else {
    showScreen('screen-watch');
  }
}

function showJoinScreen() {
  cancelSoftReconnect();
  const params = new URLSearchParams(window.location.search);
  const room = params.get('room');
  const name = params.get('name');
  const audience = params.get('audience') === 'true';
  const roomInput = document.getElementById('room-input');
  const nameInput = document.getElementById('name-input');
  if (room) roomInput.value = room;
  else if (!roomInput.value) {
    const lastRoom = localStorage.getItem('wd-last-room');
    if (lastRoom) roomInput.value = lastRoom;
  }
  if (name) nameInput.value = name;
  else if (!nameInput.value) {
    const lastName = localStorage.getItem('wd-last-name');
    if (lastName) nameInput.value = lastName;
  }
  roomInput.select();
  startPublicGamesPolling();
  fetch('/status').then(r => r.json()).then(d => { serverKnownOffline = !d.online; }).catch(() => {});

  // Auto-join from hub redirect (?room=&name=&audience=)
  if (room && name) {
    updateJoinBtn();
    showJoinOverlay(room.toUpperCase(), name);
    const joinButton = document.getElementById('join-btn');
    const audienceBtn = document.getElementById('join-audience-btn');
    if (audience) { if (audienceBtn) audienceBtn.click(); }
    else if (joinButton) joinButton.click();
  }
}

function initBrowserWarning() {
  const warningEl = document.getElementById('browser-warning');
  const detailsEl = document.getElementById('browser-warning-details');
  const dismissBtn = document.getElementById('browser-warning-dismiss');
  if (!warningEl) return;

  if (isFirefoxAndroid) {
    warningEl.style.display = 'flex';
    detailsEl.textContent = 'Tap the shield icon in the address bar and disable Enhanced Tracking Protection for this site, or switch to Chrome.';
    detailsEl.style.display = 'block';
  }

  if (dismissBtn) {
    dismissBtn.onclick = () => { warningEl.style.display = 'none'; };
  }
}

async function initMicTest() {
  const sectionEl = document.getElementById('mic-test-section');
  const btnEl = document.getElementById('mic-test-btn');
  const resultEl = document.getElementById('mic-test-result');
  if (!sectionEl || !btnEl || !resultEl) return;

  // Only show the mic test button if mediaDevices exists (no point testing if it's undefined)
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    sectionEl.style.display = 'none';
    return;
  }
  sectionEl.style.display = 'block';

  btnEl.onclick = async () => {
    btnEl.disabled = true;
    btnEl.textContent = '🎤 Testing...';
    resultEl.style.display = 'block';
    resultEl.className = 'mic-test-result';
    resultEl.textContent = 'Requesting microphone access...';

    try {
      const testStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      testStream.getTracks().forEach(t => t.stop());
      micAccessCached = true;
      resultEl.className = 'mic-test-result mic-test-ok';
      resultEl.textContent = '✅ Microphone access granted! You\'re good to go.';
      btnEl.textContent = '🎤 Test Passed';
    } catch (e) {
      console.warn('[player] mic test failed:', e.name, e.message);
      micAccessCached = false;
      resultEl.className = 'mic-test-result mic-test-fail';
  if (isFirefoxAndroid) {
        resultEl.textContent = '❌ Microphone not available. ' + getFirefoxMicHelp();
      } else if (e.name === 'NotAllowedError') {
        resultEl.textContent = '❌ Microphone access denied. Please allow microphone access in your browser settings and try again.';
      } else {
        resultEl.textContent = '❌ Could not access microphone: ' + (e.message || e.name);
      }
      btnEl.textContent = '🎤 Retry Test';
    }
    btnEl.disabled = false;
  };
}

socket.on('joined-game', ({ gameState, playerId: pid, isAudience: wasAudience, customEmojiMap }) => {
  if (customEmojiMap) window.customEmojiMap = customEmojiMap;
  hideJoinOverlay();
  cancelSoftReconnect();
  playerId = pid;
  currentRoom = gameState.roomCode;
  gameStateCache = gameState;
  isAudience = wasAudience === true;
  permanentDisconnect = false;
  stopPublicGamesPolling();
  if (wasAudience && gameState.state !== 'lobby' && gameState.state !== 'results' && gameState.state !== 'gameOver') {
    showScreen('screen-watch');
  } else if (gameState.state === 'lobby' || wasAudience) {
    renderLobby(gameState);
    showScreen('screen-lobby');
  } else {
    // Player adopted mid-game (uuid-gated rejoin): watch screen as the
    // placeholder until the server's phase replay routes to the real one.
    showScreen('screen-watch');
  }
  syncSessionUrl();
  requestWakeLock();
});

socket.on('lobby-update', (gameState) => {
  if (gameState.customEmojiMap) window.customEmojiMap = gameState.customEmojiMap;
  gameStateCache = gameState;
  renderLobby(gameState);
});

socket.on('clip-assigned', (data) => {
  onClipAssigned(data);
});

function isSameVideoRecordingActive() {
  const recordOverlay = document.getElementById('record-overlay');
  return !!(mediaRecorder || stream || recordingLocked || (recordOverlay && recordOverlay.style.display === 'flex'));
}

function stopSameVideoResync() {
  if (sameVideoResyncTimer) {
    clearInterval(sameVideoResyncTimer);
    sameVideoResyncTimer = null;
  }
}

function canResyncSameVideoPhase() {
  if (!currentRoom || isAudience || permanentDisconnect) return false;
  if (!socket || !socket.connected) return false;
  if (!gameStateCache?.settings?.sameVideoMode) return false;
  if (isSameVideoRecordingActive() || pendingSameVideoRecord === 'starting') return false;
  // Only resync while actually in/awaiting the same-video DUB flow. We allow a
  // missing/stale state when pendingSameVideoRecord is set (that's the exact
  // "missed dub-phase" case this fix targets).
  const st = gameStateCache?.state;
  if (st && st !== 'dub') return pendingSameVideoRecord === true;
  return true;
}

function requestSameVideoPhaseResync(reason) {
  if (!canResyncSameVideoPhase()) return;
  console.log('[player] same-video resync request', { reason, round: gameStateCache?.currentRound, state: gameStateCache?.state });
  socket.emit('request-same-video-phase', { roomCode: currentRoom });
}

// While stuck in same-video dub (waiting for host start, or waiting for clip
// data after dub start), periodically "clock in" so missed/out-of-order signals
// on flaky connections self-heal without a manual refresh.
function ensureSameVideoResync(reason) {
  if (!currentRoom || isAudience || permanentDisconnect) return;
  if (!gameStateCache?.settings?.sameVideoMode) return;
  if (isSameVideoRecordingActive()) { stopSameVideoResync(); return; }
  const st = gameStateCache?.state;
  if (st && st !== 'dub' && pendingSameVideoRecord !== true) return;
  if (sameVideoResyncTimer) return;
  console.log('[player] same-video resync armed', { reason, round: gameStateCache?.currentRound, state: gameStateCache?.state });
  sameVideoResyncTimer = setInterval(() => {
    if (!currentRoom || isAudience || permanentDisconnect) { stopSameVideoResync(); return; }
    if (!gameStateCache?.settings?.sameVideoMode) { stopSameVideoResync(); return; }
    if (isSameVideoRecordingActive()) { stopSameVideoResync(); return; }
    // Once the recording UI has actually started we stop resyncing; the
    // "starting" sentinel prevents duplicate mic prompts while the async
    // getUserMedia / startRecordPhase is in flight.
    if (pendingSameVideoRecord === 'starting') { stopSameVideoResync(); return; }
    const s = gameStateCache?.state;
    if (s && s !== 'dub' && pendingSameVideoRecord !== true) { stopSameVideoResync(); return; }
    requestSameVideoPhaseResync('timer');
  }, 2500);
}

// Same video mode: host plays video, players watch and then record
socket.on('same-video-phase', (data) => {
  if (isAudience) return;
  console.log('[player] same-video-phase', data);
  const currentRound = gameStateCache?.currentRound;
  if (data?.round && currentRound && data.round !== currentRound) {
    console.log('[player] ignoring stale same-video-phase', { got: data.round, currentRound });
    return;
  }
  // Don't clobber an active/submitted recording with a late duplicate.
  if (isSameVideoRecordingActive()) {
    stopSameVideoResync();
    return;
  }
  stopClipPlayback();
  currentClipData = {
    totalDubMs: data.totalDubMs,
    dubTimings: data.dubTimings,
    subtitleSegments: data.subtitleSegments,
    round: data.round,
    clipName: data.clipName,
    packName: data.packName,
  };
  subtitleSegments = data.subtitleSegments || [];

  // Authoritative convergence: if the host already started the dub phase for
  // this round (or dub-phase already told us to record but clip data arrived
  // late), start recording now. This recovers missed dub-phase events.
  const shouldRecordNow = pendingSameVideoRecord === true || data?.dubStarted === true;
  if (shouldRecordNow) {
    console.log('[player] same-video-phase -> starting recording', { pending: pendingSameVideoRecord, dubStarted: !!data?.dubStarted });
    pendingSameVideoRecord = 'starting';
    stopSameVideoResync();
    beginSameVideoRecording();
    return;
  }

  // Host has not started the dub phase yet; show waiting screen and keep a
  // light resync loop so a missed "start" signal self-heals on flaky links.
  document.getElementById('watch-round').textContent = `Round ${data.round}: ${data.packName || ''}`;
  document.getElementById('watch-host-message').style.display = 'flex';
  document.getElementById('watch-host-message').querySelector('p').textContent = 'Waiting for host to start dub phase...';
  document.getElementById('clip-video').style.display = 'none';
  document.getElementById('subtitles-overlay').style.display = 'none';
  showScreen('screen-watch');
  ensureSameVideoResync('waiting-for-host');
});

function getNextSfxType(progress) {
  const remaining = SFX_AWARD_TYPES.filter(t => !progress[t]);
  if (remaining.length === 0) return null;
  return remaining[Math.floor(Math.random() * remaining.length)];
}

function showAudienceSfxPrompt(type) {
  const promptEl = document.getElementById('audience-sfx-prompt');
  const recordBtn = document.getElementById('audience-sfx-record-btn');
  const doneEl = document.getElementById('audience-sfx-done');
  const statusEl = document.getElementById('audience-sfx-status');

  promptEl.style.display = 'block';
  recordBtn.style.display = 'inline-block';
  doneEl.style.display = 'none';
  statusEl.style.display = 'none';

  promptEl.innerHTML = `<span class="award-emoji">${emojiToImgStr(SFX_AWARD_EMOJI[type], 'award-emojimg')}</span>Record a sound effect for <strong>${SFX_AWARD_NAMES[type]}</strong>`;
  recordBtn.onclick = () => startAudienceSfxRecordPhase(type);
}

function showAudienceSfxDone() {
  const promptEl = document.getElementById('audience-sfx-prompt');
  const recordBtn = document.getElementById('audience-sfx-record-btn');
  const doneEl = document.getElementById('audience-sfx-done');
  const statusEl = document.getElementById('audience-sfx-status');

  promptEl.style.display = 'none';
  recordBtn.style.display = 'none';
  doneEl.style.display = 'block';
  statusEl.style.display = 'none';
}

function showAudienceSfxStatus(msg, isError) {
  const statusEl = document.getElementById('audience-sfx-status');
  const promptEl = document.getElementById('audience-sfx-prompt');
  const recordBtn = document.getElementById('audience-sfx-record-btn');
  const doneEl = document.getElementById('audience-sfx-done');

  promptEl.style.display = 'none';
  recordBtn.style.display = 'none';
  doneEl.style.display = 'none';
  statusEl.style.display = 'block';
  statusEl.innerHTML = msg.replace(/\n/g, '<br>');
  statusEl.className = 'audience-sfx-status ' + (isError ? 'error' : 'success');
}

function restoreSfxView() {
  console.log('[DEBUG] restoreSfxView called — hiding .video-container-full');
  audienceSfxRecordingType = null;
  document.getElementById('record-overlay').style.display = 'none';
  document.querySelector('.video-container-full').style.display = 'none';
  document.getElementById('audience-sfx-container').style.display = 'flex';
}

async function startAudienceSfxRecordPhase(type) {
  audienceSfxRecordingType = type;
  const promptEl = document.getElementById('audience-sfx-prompt');
  const recordBtn = document.getElementById('audience-sfx-record-btn');
  const doneEl = document.getElementById('audience-sfx-done');
  promptEl.style.display = 'none';
  recordBtn.style.display = 'none';
  doneEl.style.display = 'none';

  const videoContainer = document.querySelector('.video-container-full');
  const overlay = document.getElementById('record-overlay');
  const countdownEl = document.getElementById('record-countdown');
  const timerEl = document.getElementById('record-timer');
  const progressFill = document.getElementById('record-progress-fill');
  const levelMeter = document.getElementById('record-level-meter');
  const statusEl = document.getElementById('record-status');
  const subtitlesEl = document.getElementById('subtitles-overlay');
  const watchAgainBtn = document.getElementById('watch-again-btn');
  const videoEl = document.getElementById('clip-video');
  const recordBtnInner = document.getElementById('record-btn');

  if (subtitlesEl) subtitlesEl.style.display = 'none';
  if (watchAgainBtn) watchAgainBtn.style.display = 'none';
  if (videoEl) videoEl.style.display = 'none';
  if (recordBtnInner) recordBtnInner.style.display = 'none';

  videoContainer.style.display = 'flex';
  document.getElementById('audience-sfx-container').style.display = 'none';

  overlay.style.display = 'flex';
  document.getElementById('record-preview').style.display = 'none';
  document.getElementById('record-waiting').style.display = 'none';
  countdownEl.style.display = 'block';
  countdownEl.textContent = '3';
  statusEl.textContent = 'Get ready to record...';
  timerEl.textContent = '0:00';
  progressFill.style.width = '0%';
  if (levelMeter) levelMeter.style.width = '0%';

  await new Promise(r => setTimeout(r, 800));
  countdownEl.textContent = '2';
  await new Promise(r => setTimeout(r, 1000));
  countdownEl.textContent = '1';
  await new Promise(r => setTimeout(r, 1000));
  countdownEl.style.display = 'none';

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    restoreSfxView();
    showAudienceSfxStatus(isFirefoxAndroid
      ? 'Firefox is blocking microphone access.\n\n' + getFirefoxMicHelp()
      : 'Microphone access is not available in this browser.', true);
    return;
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    console.error('Microphone access denied:', err);
    restoreSfxView();
    const hint = isFirefoxAndroid
      ? '\n\n' + getFirefoxMicHelp()
      : (err.name === 'NotAllowedError' ? '\n\nPlease allow microphone access in your browser settings and try again.' : '');
    showAudienceSfxStatus('Microphone access denied.' + hint, true);
    return;
  }

  const take = beginRecordingTake(stream);

  const maxDurationMs = 2400;
  const startTime = Date.now();
  statusEl.textContent = 'Recording...';

  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  } else if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  const source = audioCtx.createMediaStreamSource(stream);
  source.connect(analyser);
  const dataArray = new Uint8Array(analyser.frequencyBinCount);

  timerEl.textContent = '0:00';
  progressFill.style.width = '0%';

  recordTimerInterval = setInterval(() => {
    const elapsed = Date.now() - startTime;
    const secs = Math.floor(elapsed / 1000);
    const mins = Math.floor(secs / 60);
    const sec = secs % 60;
    timerEl.textContent = `${mins}:${sec.toString().padStart(2, '0')}`;
    progressFill.style.width = `${Math.min((elapsed / maxDurationMs) * 100, 100)}%`;
    analyser.getByteFrequencyData(dataArray);
    const avg = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
    if (levelMeter) levelMeter.style.width = `${Math.min(avg / 2, 100)}%`;
  }, 100);

  setTimeout(() => {
    if (take.recorder.state === 'recording') {
      take.recorder.stop();
    }
  }, maxDurationMs);

  take.recorder.onstop = async () => {
    if (take.gen !== recorderGeneration) return;
    clearInterval(recordTimerInterval);
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (currentTakeChunks === take.chunks) currentTakeChunks = null;

    if (take.chunks.length === 0) {
      restoreSfxView();
      if (audienceSfxProgress[type]) {
        showAudienceSfxDone();
      } else {
        showAudienceSfxPrompt(type);
      }
      return;
    }

    const blob = new Blob(take.chunks, { type: getMimeType() });
    await uploadAudienceSfx(blob, type);
  };

  take.recorder.start(100);
}

async function uploadAudienceSfx(blob, type) {
  const overlay = document.getElementById('record-overlay');
  const waitingDiv = document.getElementById('record-waiting');
  const statusEl = document.getElementById('record-status');

  document.getElementById('record-preview').style.display = 'none';
  waitingDiv.style.display = 'flex';
  statusEl.textContent = 'Uploading...';

  const formData = new FormData();
  formData.append('audio', blob, `${type}.webm`);

  try {
    const resp = await fetch('/api/upload-audience-sfx', {
      method: 'POST',
      body: formData,
    });
    const result = await resp.json();

    if (resp.ok && result.path) {
      socket.emit('submit-audience-sfx', { roomCode: currentRoom, type, recordingPath: result.path }, (res) => {
        document.getElementById('record-overlay').style.display = 'none';
        document.querySelector('.video-container-full').style.display = 'none';
        document.getElementById('audience-sfx-container').style.display = 'flex';
        audienceSfxRecordingType = null;

        if (res?.rejected) {
          showAudienceSfxStatus('Recording was silent. Please try again.', true);
          setTimeout(() => showAudienceSfxPrompt(type), 2500);
        } else if (res?.success) {
          showAudienceSfxStatus('Sound effect submitted!', false);
          setTimeout(() => {
            document.getElementById('audience-sfx-status').style.display = 'none';
          }, 2000);
        } else {
          showAudienceSfxStatus(res?.error || 'Submission failed', true);
        }
      });
    } else {
      restoreSfxView();
      showAudienceSfxStatus(result.error || 'Upload failed', true);
    }
  } catch (err) {
    restoreSfxView();
    showAudienceSfxStatus('Upload failed. Please try again.', true);
  }
}

socket.on('audience-sfx-update', (progress) => {
  audienceSfxProgress = progress;
  restoreSfxView();
  const nextType = getNextSfxType(progress);
  if (nextType) {
    showAudienceSfxPrompt(nextType);
  } else {
    showAudienceSfxDone();
  }
});

document.querySelectorAll('.audience-sfx-choice-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const awardType = btn.getAttribute('data-award');
    startAudienceSfxRecordPhase(awardType);
  });
});

socket.on('dub-phase', ({ timer, gameState, waitingForHost }) => {
    console.log(`[DEBUG] dub-phase received: round=${gameState?.currentRound} isAudience=${isAudience} waitingForHost=${waitingForHost} sameVideo=${gameState?.settings?.sameVideoMode}`);
    gameStateCache = gameState;
    
    if (isAudience) {
      document.getElementById('submission-waiting-overlay').style.display = 'none';
      document.getElementById('watch-round').textContent = `Round ${gameState.currentRound}`;
      const sfxEnabled = gameState.settings?.audienceSfxEnabled;
      if (sfxEnabled) {
        document.getElementById('audience-sfx-container').style.display = 'flex';
        document.querySelector('.video-container-full').style.display = 'none';
        showScreen('screen-watch');
      } else {
        const videoContainer = document.querySelector('.video-container-full');
        videoContainer.innerHTML = `
          <div class="watch-host-message" style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;color:var(--text-dim);">
            <h2>👁 Watching as Audience</h2>
            <p>Recording in progress... Voting starts next!</p>
          </div>
        `;
        showScreen('screen-watch');
      }
      return;
    }

    stopClipPlayback();
    
    // Same-video mode: if waitingForHost, show "Watch host's screen" and wait
    if (waitingForHost && gameState.settings?.sameVideoMode) {
      // Don't downgrade an already-started recording attempt if a stale/later
      // waitingForHost dub-phase arrives out of order.
      if (pendingSameVideoRecord !== 'starting' && !isSameVideoRecordingActive()) {
        pendingSameVideoRecord = false;
        document.getElementById('submission-waiting-overlay').style.display = 'none';
        recordingLocked = false;
        recordingNaturallyEnded = false;
        
        const roundNum = gameState.currentRound;
        const packName = currentClipData?.packName || '';
        document.getElementById('watch-round').textContent = `Round ${roundNum}: ${packName} (waiting for host...)`;
        document.getElementById('watch-host-message').style.display = 'flex';
        document.getElementById('watch-host-message').querySelector('p').textContent = 'Waiting for host to start dub phase...';
        document.getElementById('clip-video').style.display = 'none';
        document.getElementById('subtitles-overlay').style.display = 'none';
        showScreen('screen-watch');
        ensureSameVideoResync('dub-phase-waiting');
      }
      return;
    }
    
    // Same-video mode: host started dub phase, go straight to recording interface
    if (gameState.settings?.sameVideoMode) {
      if (isSameVideoRecordingActive() || pendingSameVideoRecord === 'starting') {
        return;
      }
      if (currentClipData) {
        console.log('[player] dub-phase -> starting same-video recording (clip data ready)');
        beginSameVideoRecording();
      } else {
        // Clip data hasn't arrived yet (race/reconnect ordering). Request it and
        // start recording as soon as same-video-phase delivers it. The resync
        // loop keeps asking until the server answers with clip data + dubStarted.
        console.log('[player] dub-phase -> waiting for clip data before recording');
        pendingSameVideoRecord = true;
        document.getElementById('submission-waiting-overlay').style.display = 'none';
        recordingLocked = false;
        recordingNaturallyEnded = false;
        document.getElementById('watch-round').textContent = `Round ${gameState.currentRound}: getting ready...`;
        document.getElementById('watch-host-message').style.display = 'flex';
        document.getElementById('watch-host-message').querySelector('p').textContent = 'Getting ready to record...';
        document.getElementById('clip-video').style.display = 'none';
        document.getElementById('subtitles-overlay').style.display = 'none';
        showScreen('screen-watch');
        requestSameVideoPhaseResync('dub-phase-missing-clip');
        ensureSameVideoResync('dub-phase-missing-clip');
      }
      return;
    }
    
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    recordingLocked = false;
    recordingNaturallyEnded = false;
    onDubPhase(timer);
    showScreen('screen-watch');
  });

  socket.on('submit-pending-recording', () => {
    const overlay = document.getElementById('record-overlay');
    const previewDiv = document.getElementById('record-preview');
    const previewAudio = document.getElementById('preview-audio');
    const waitingDiv = document.getElementById('record-waiting');
    const statusEl = document.getElementById('record-status');
    const timerEl = document.getElementById('record-timer');
    const progressFill = document.getElementById('record-progress-fill');

    const chunks = currentTakeChunks;
    if (chunks && chunks.length > 0) {
      const blob = new Blob(chunks, { type: getMimeType() });
      currentTakeChunks = null;
      uploadRecording(blob, previewDiv, waitingDiv, statusEl, timerEl, progressFill);
    } else if (overlay) {
      overlay.style.display = 'none';
    }
  });

  socket.on('recording-locked', () => {
    recordingLocked = true;
    recordingNaturallyEnded = false;
    const overlay = document.getElementById('record-overlay');
    if (overlay && overlay.style.display !== 'none') {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
      }
      if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
      overlay.style.display = 'none';
    }
    document.getElementById('watch-record-btn').style.display = 'none';
    document.getElementById('watch-again-btn').style.display = 'none';
    document.getElementById('submission-waiting-overlay').style.display = 'none';
  });

  socket.on('playback-started', ({ gameState }) => {
    console.log(`[DEBUG] playback-started received: round=${gameState?.currentRound}`);
    gameStateCache = gameState;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    stopClipPlayback();
    showScreen('screen-playback-wait');
  });

  socket.on('voting-open', ({ timer, gameState, assignments, playbackOrder, myVote, voteSubmitted }) => {
    console.log('[DEBUG] voting-open received — will call restoreSfxView which hides .video-container-full');
    gameStateCache = gameState;
    restoreSfxView();
    stopClipPlayback();
    openVoting(timer, assignments, gameState, playbackOrder, myVote, voteSubmitted);
    showScreen('screen-voting');
  });

  socket.on('vote-delta', ({ votesIn, total }) => {
    document.getElementById('vote-timer').textContent = `${votesIn} / ${total} voted`;
  });

  socket.on('round-results', ({ results, gameState, votingSkipped }) => {
    if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
    gameStateCache = gameState;
    stopClipPlayback();
    showRoundResults(results, gameState, votingSkipped);
    showScreen('screen-results');
  });

  socket.on('game-paused', ({ gameState, remaining }) => {
    gameStateCache = gameState;
    isPaused = true;
    if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
    const voteTimerEl = document.getElementById('vote-timer');
    if (voteTimerEl && remaining > 0) {
      voteTimerEl.textContent = `Vote!`;
    }
  });

  socket.on('game-resumed', ({ gameState, state, timer }) => {
    gameStateCache = gameState;
    isPaused = false;
    if (!pauseRequestDenied) {
      const btn = document.getElementById('request-pause-btn');
      btn.innerHTML = emojiToImg('⏸ Request Pause');
      btn.disabled = false;
    }
    if (state === 'voting' && timer > 0) {
      if (voteTimerInterval) clearInterval(voteTimerInterval);
      let remaining = timer;
      const timerEl = document.getElementById('vote-timer');
      timerEl.textContent = `Vote! ${remaining}s`;
      voteTimerInterval = setInterval(() => {
        remaining--;
        timerEl.textContent = `Vote! ${remaining}s`;
        if (remaining <= 0) {
          clearInterval(voteTimerInterval);
        }
      }, 1000);
    }
  });

  socket.on('pause-request-denied', () => {
    pauseRequestDenied = true;
    const btn = document.getElementById('request-pause-btn');
    btn.innerHTML = emojiToImg('⏸ Denied');
    btn.classList.add('denied');
  });

  socket.on('game-ended', () => {
    isAudience = false;
    gameStateCache = null;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    clearAllSessions();
    clearSessionUrl();
    // The room is gone for good (Reset / End Game / new-game-over-old all
    // clear reconnect tokens), so no screen here can ever resume: drop
    // straight back to the plain login URL instead of leaving a dead
    // ?room=&name= (or a stale room prefill) behind.
    try { localStorage.removeItem('wd-last-room'); } catch {}
    permanentDisconnect = true;
    cleanupPlayerState();
    disconnectSocket();
    exitToLogin();
  });

  socket.on('back-to-lobby', ({ gameState }) => {
    cleanupPlayerState();
    gameStateCache = gameState;
    currentRoom = gameState.roomCode;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    renderLobby(gameState);
    showScreen('screen-lobby');
  });

  socket.on('game-awards', ({ awards, gameState }) => {
    gameStateCache = gameState;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    stopClipPlayback();
    showAwards(awards);
    showScreen('screen-awards');
  });

  socket.on('game-over', ({ gameState, votingSkipped }) => {
    gameStateCache = gameState;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    cleanupPlayerState();
    clearAllSessions();
    clearSessionUrl();
    showGameOver(gameState, votingSkipped);
    showScreen('screen-gameover');
  });

  socket.on('server-shutdown', () => {
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    cleanupPlayerState();
    permanentDisconnect = true;
    gameStateCache = null;
    clearAllSessions();
    clearSessionUrl();
    disconnectSocket();
    goHome();
  });

  socket.on('kicked', () => {
    isAudience = false;
    gameStateCache = null;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    cleanupPlayerState();
    clearAllSessions();
    clearSessionUrl();
    showScreen('screen-kicked');
  });

  socket.on('kicked-revoked', () => {
    isAudience = false;
    gameStateCache = null;
    cleanupPlayerState();
    clearAllSessions();
    clearSessionUrl();
    showScreen('screen-join');
  });

  socket.on('host-disconnected', () => {
    stopKeepalive();
    gameStateCache = null;
    document.getElementById('submission-waiting-overlay').style.display = 'none';
    cleanupPlayerState();
    permanentDisconnect = true;
    clearAllSessions();
    clearSessionUrl();
    disconnectSocket();
    showScreen('screen-hostdc');
  });

  socket.on('disconnect', (reason) => {
    stopKeepalive();
    if (permanentDisconnect || !currentRoom) return;
    lastDisconnectReason = reason || null;
    // Soft reconnect: keep the current screen (playback, voting, recording UI)
    // and retry quietly in the background. socket.io retries forever, so
    // reconnect_failed never fires — this 8s timer is the real escalation to
    // the full reconnect screen.
    showReconnectBanner(reason);
    if (softReconnectTimer) clearTimeout(softReconnectTimer);
    softReconnectTimer = setTimeout(() => {
      softReconnectTimer = null;
      if (permanentDisconnect) return;
      hideReconnectBanner();
      stopClipPlayback();
      document.getElementById('submission-waiting-overlay').style.display = 'none';
      const reasonEl = document.getElementById('reconnect-reason');
      if (reasonEl) reasonEl.textContent = lastDisconnectReason ? `Last disconnect: ${lastDisconnectReason}` : '';
      showScreen('screen-reconnect');
    }, SOFT_RECONNECT_GRACE_MS);
  });

  socket.on('reconnect', () => {
    startKeepalive();
    if (redirectTimer) { clearTimeout(redirectTimer); redirectTimer = null; }
    requestWakeLock();
  });

  socket.on('reconnect_failed', () => {
    cleanupPlayerState();
    hideReconnectBanner();
    if (softReconnectTimer) { clearTimeout(softReconnectTimer); softReconnectTimer = null; }
    showScreen('screen-reconnect');
    redirectToHub();
  });

  socket.on('session-taken-over', () => {
    permanentDisconnect = true;
    stopKeepalive();
    cancelSoftReconnect();
    cleanupPlayerState();
    // Clear both roles: the superseded tab could be holding either kind of
    // session, and localStorage is shared across tabs so a leftover token
    // would let this tab steal the seat back on its next connect.
    clearAllSessions();
    alert('You reconnected from another tab. Returning to join screen.');
    showScreen('screen-join');
  });

  socket.on('keepalive-ack', () => {
    // keepalive acknowledged
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (playerId || currentRoom)) {
      requestWakeLock();
      if (socket && !socket.connected) {
        socket.connect();
      }
    }
  });

  window.addEventListener('pageshow', (e) => {
    if (playerId || currentRoom) {
      requestWakeLock();
      if (socket) {
        if (!socket.connected) socket.connect();
        socket.open();
      }
    }
  });

  window.addEventListener('pagehide', () => {
    // Page is being hidden — no action needed, transport will handle
  });

  function startKeepalive() {
    stopKeepalive();
    keepaliveInterval = setInterval(() => {
      if (socket?.connected) {
        socket.emit('keepalive');
      }
    }, 30000);
  }

  function stopKeepalive() {
    if (keepaliveInterval) {
      clearInterval(keepaliveInterval);
      keepaliveInterval = null;
    }
  }

function connect() {
  if (socket && !socket.connected) socket.connect();
}

function disconnectSocket() {
  if (socket) socket.disconnect();
}

/* ── Wake Lock (Prevent Sleep) ────────────────────────── */

async function requestWakeLock() {
  if (wakeLock) return;
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      return;
    } catch (e) { console.warn('Wake Lock API:', e); }
  }
  if (!wakeLockFallback) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf; src.loop = true; src.connect(ctx.destination); src.start();
      wakeLockFallback = ctx;
    } catch (e) { console.warn('Wake lock fallback:', e); }
  }
}

function releaseWakeLock() {
  if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
  if (wakeLockFallback) { try { wakeLockFallback.close(); } catch (e) {} wakeLockFallback = null; }
}

/* ── Join ──────────────────────────────────────────── */

const roomInput = document.getElementById('room-input');
const nameInput = document.getElementById('name-input');
const joinBtn = document.getElementById('join-btn');
const joinAudienceBtn = document.getElementById('join-audience-btn');

function updateJoinBtn() {
  const valid = roomInput.value.trim().length >= 3 && nameInput.value.trim().length >= 1;
  joinBtn.disabled = !valid;
  joinAudienceBtn.disabled = !valid;
}

roomInput.addEventListener('input', updateJoinBtn);
nameInput.addEventListener('input', () => {
  nameInput.value = nameInput.value.replace(/[^a-zA-Z0-9 ]/g, '');
  updateJoinBtn();
});

roomInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !joinBtn.disabled) joinBtn.click();
});
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !joinBtn.disabled) joinBtn.click();
});

// Join failure reporting — and, when the room itself no longer exists, the
// only honest thing to do with the dead ?room=&name= is to drop it, or every
// refresh auto-retries a room that can never come back (Reset / End Game
// clear the room and its tokens).
function failJoin(errorEl, message) {
  if (message === 'Room not found') clearSessionUrl();
  errorEl.textContent = message;
}

joinAudienceBtn.addEventListener('click', async () => {
    joinBtn.disabled = true;
    joinAudienceBtn.disabled = true;
    const errorEl = document.getElementById('join-error');
    errorEl.textContent = '';

    const resolved = await resolveRoomEntry(roomInput.value);
    if (!resolved.ok) {
      failJoin(errorEl, resolved.error);
      joinBtn.disabled = false;
      joinAudienceBtn.disabled = false;
      return;
    }
    const roomCode = resolved.roomCode;
    const audienceName = nameInput.value.trim();

    roomInput.value = roomCode;
    localStorage.setItem('wd-last-room', roomCode);
    localStorage.setItem('wd-last-name', audienceName);

    if (!socket || !socket.connected) connect();

    if (!socket.connected && serverKnownOffline === true) {
      hideJoinOverlay();
      failJoin(errorEl, 'Room not found');
      joinBtn.disabled = false;
      joinAudienceBtn.disabled = false;
      return;
    }

    const existingUuid = localStorage.getItem('wd-audience-uuid');
    const savedEmoji = localStorage.getItem('wd-player-emoji');
    socket.emit('join-audience', { roomCode, audienceName, emoji: savedEmoji || undefined, playerUuid: existingUuid || undefined }, (res) => {
      joinBtn.disabled = false;
      joinAudienceBtn.disabled = false;
      if (res?.error) {
        hideJoinOverlay();
        failJoin(errorEl, res.error);
      } else if (res?.success) {
        isAudience = true;
        playerId = res.playerId;
        currentRoom = roomCode;
        permanentDisconnect = false;
        gameStateCache = res.gameState;
        if (res.playerUuid) localStorage.setItem('wd-audience-uuid', res.playerUuid);
        if (res.token) {
          reconnectToken = res.token;
          saveSession('wd-audience', res.token, roomCode);
        }
        clearSession('wd');
      }
    });
  });

joinBtn.addEventListener('click', async () => {
    joinBtn.disabled = true;
    joinAudienceBtn.disabled = true;
    isAudience = false;
    const errorEl = document.getElementById('join-error');
    errorEl.textContent = '';

    const resolved = await resolveRoomEntry(roomInput.value);
    if (!resolved.ok) {
      failJoin(errorEl, resolved.error);
      joinBtn.disabled = false;
      joinAudienceBtn.disabled = false;
      return;
    }
    const roomCode = resolved.roomCode;
    const playerName = nameInput.value.trim();

    roomInput.value = roomCode;
    localStorage.setItem('wd-last-room', roomCode);
    localStorage.setItem('wd-last-name', playerName);

    if (!socket || !socket.connected) connect();

    if (!socket.connected && serverKnownOffline === true) {
      hideJoinOverlay();
      failJoin(errorEl, 'Room not found');
      joinBtn.disabled = false;
      joinAudienceBtn.disabled = false;
      return;
    }

    // Try reconnect first if we have a matching session — the same resume path
    // every other caller uses; on failure attemptResume has already dropped the
    // dead token, so fall through to a fresh join (which can adopt our seat).
    const session = readSession('wd');

    if (session.token && session.room === roomCode) {
      const started = attemptResume('wd', (ok) => {
        joinBtn.disabled = false;
        joinAudienceBtn.disabled = false;
        if (!ok) doJoinGame();
      });
      if (!started) doJoinGame();
    } else {
      doJoinGame();
    }

    function doJoinGame() {
      setTimeout(() => {
      const existingUuid = localStorage.getItem('wd-player-uuid');
      const savedEmoji = localStorage.getItem('wd-player-emoji');
      socket.emit('join-game', { roomCode, playerName, emoji: savedEmoji || undefined, playerUuid: existingUuid || undefined }, (res) => {
        if (res?.error) {
          hideJoinOverlay();
          failJoin(errorEl, res.error);
        } else if (res?.token) {
          reconnectToken = res.token;
          saveSession('wd', res.token, roomCode);
          if (res.playerUuid) localStorage.setItem('wd-player-uuid', res.playerUuid);
          // Playing now, so any audience session from a previous room is stale.
          clearSession('wd-audience');
        }
      });
    }, 300);
  }
});

/* ── Public Games ─────────────────────────────────────── */

let publicGamesPollInterval = null;

async function fetchPublicGames() {
  try {
    const res = await fetch('/api/public-games');
    if (!res.ok) return;
    const games = await res.json();
    renderPublicGames(games);
  } catch (e) {
    // silent fail
  }
}

function renderPublicGames(games) {
  const listEl = document.getElementById('public-games-list');
  const emptyEl = document.getElementById('public-games-empty');
  if (!listEl) return;

  if (!games || games.length === 0) {
    listEl.innerHTML = '';
    listEl.appendChild(emptyEl || document.createElement('p'));
    if (emptyEl) {
      emptyEl.textContent = 'No public games available';
      emptyEl.className = 'hint';
      listEl.appendChild(emptyEl);
    }
    return;
  }

  // Sort: lobby games first, then by creation time (newest first)
  games.sort((a, b) => {
    if (a.lobby !== b.lobby) return a.lobby ? -1 : 1;
    return b.createdAt - a.createdAt;
  });

  listEl.innerHTML = games.map(g => {
    const badgeClass = g.lobby ? 'lobby' : 'in-progress';
    const badgeText = g.lobby ? 'Joinable' : 'In Progress';
    const displayName = g.hostName || g.roomCode;
    return `
      <div class="public-game-item" data-room="${g.roomCode}" data-name="${escapeHtmlPublic(displayName)}" data-lobby="${g.lobby}">
        <div class="public-game-info">
          <span class="public-game-name">${escapeHtmlPublic(displayName)}</span>
          <span class="public-game-meta"><span class="public-game-code">${g.roomCode}</span> · ${g.playerCount} player${g.playerCount !== 1 ? 's' : ''}</span>
        </div>
        <span class="public-game-badge ${badgeClass}">${badgeText}</span>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.public-game-item').forEach(item => {
    item.addEventListener('click', () => {
      const name = item.dataset.name;
      document.getElementById('room-input').value = name;
      updateJoinBtn();
      document.getElementById('name-input').focus();
    });
  });
}

function escapeHtmlPublic(t) {
  const d = document.createElement('div');
  d.textContent = t;
  return d.innerHTML;
}

function startPublicGamesPolling() {
  stopPublicGamesPolling();
  fetchPublicGames();
  publicGamesPollInterval = setInterval(fetchPublicGames, 5000);
}

function stopPublicGamesPolling() {
  if (publicGamesPollInterval) {
    clearInterval(publicGamesPollInterval);
    publicGamesPollInterval = null;
  }
}

document.getElementById('refresh-public-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  fetchPublicGames();
});

// Start polling when join screen is visible
const joinObserver = new MutationObserver(() => {
  const joinScreen = document.getElementById('screen-join');
  if (joinScreen && joinScreen.classList.contains('active')) {
    startPublicGamesPolling();
  } else {
    stopPublicGamesPolling();
  }
});
joinObserver.observe(document.getElementById('screen-join'), { attributes: true, attributeFilter: ['class'] });

/* ── Offline Redirect ─────────────────────────────── */

const PLAYER_GAME_ID = 'dub';

// Resolve a room code or public game name to the canonical 4-char room code.
// Returns { ok: true, roomCode } on success, { ok: false, error } on failure.
async function resolveRoomEntry(value) {
  const raw = String(value || '').trim();
  if (!raw) return { ok: false, error: 'Enter a room code or public game name' };
  try {
    const res = await fetch(`/api/check-room?game=${PLAYER_GAME_ID}&code=${encodeURIComponent(raw)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('check failed');
    const check = await res.json();
    if (!check.valid) {
      // Worker offline/bad_request/rate_limited: fall back to raw (today's behaviour)
      if (['offline', 'bad_request', 'rate_limited'].includes(check.reason)) {
        return { ok: true, roomCode: raw.toUpperCase() };
      }
      return { ok: false, error: check.reason === 'full' ? 'Room full' : 'Room not found' };
    }
    return { ok: true, roomCode: (check.roomCode || raw).toUpperCase() };
  } catch (e) {
    // Network failure / worker offline — try the raw value; the socket join
    // will surface the real error if it's wrong.
    return { ok: true, roomCode: raw.toUpperCase() };
  }
}
let offlineCheckInterval = null;

function getHubUrl() {
  const host = window.location.hostname;
  if (host.endsWith('.trycloudflare.com') || host.endsWith('.workers.dev')) {
    return 'https://whacky.win';
  }
  return window.location.origin;
}

// Online play always has a real login shell off-origin (whacky.win, or a
// direct tunnel/worker URL that maps to it). A local/LAN server has no shell —
// its "login" is its own plain join page.
function isHubCapable() {
  const h = window.location.hostname;
  return h === 'whacky.win' || h.endsWith('.workers.dev') || h.endsWith('.trycloudflare.com');
}

// Where a client goes when the server is GONE (shutdown / crash). Online
// players get bounced to the login shell; a local/LAN player's own origin is
// dead, so show the static notice instead of navigating to a
// connection-refused page. (Cleanup of sessions/sockets is the caller's job.)
function goHome() {
  stopOfflineRedirectCheck();
  if (isHubCapable()) {
    redirectToHub(); // clears sessions + navigates to getHubUrl()
  } else {
    cancelSoftReconnect();
    showScreen('screen-hostdc');
  }
}

// Where a client goes when its game was torn down but the server is still
// running (Reset / End Game / new-game-over-old): straight back to the plain
// login URL — the old ?room=&name= can never resume, so don't linger on it.
function exitToLogin() {
  if (isHubCapable()) {
    window.location.replace(getHubUrl());
  } else {
    window.location.replace(window.location.pathname);
  }
}

function redirectToHub() {
  stopOfflineRedirectCheck();
  clearAllSessions();
  window.location.replace(getHubUrl());
}

// true  = server answered and says it is gone / someone else's game
// false = server answered and is fine
// null  = unreachable (dead server OR our own network — the caller decides
//         how much evidence that needs before ejecting the player)
async function checkServerOffline() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch('/status', { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) return false;
    const d = await res.json();
    return !!(!d.online || (d.activeGame && d.activeGame.id !== PLAYER_GAME_ID));
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Only after this many consecutive unreachable probes (with the OS still
// saying we have a network) do we treat "can't reach the server" as "the
// server is gone" — a momentary wifi blip must not eject us from a healthy
// game, while a genuinely dead server still self-heals off the reconnect
// screen (the broadcast `server-shutdown` normally covers clean shutdowns;
// this is the crash/force-kill fallback).
let offlineUnreachableStreak = 0;
const OFFLINE_UNREACHABLE_LIMIT = 3;

function pollServerOffline() {
  checkServerOffline().then(state => {
    if (state === true) { goHome(); return; }
    if (state === null) {
      if (navigator.onLine === false) return;
      offlineUnreachableStreak++;
      if (offlineUnreachableStreak >= OFFLINE_UNREACHABLE_LIMIT) goHome();
      return;
    }
    offlineUnreachableStreak = 0;
  });
}

function startOfflineRedirectCheck() {
  stopOfflineRedirectCheck();
  offlineUnreachableStreak = 0;
  pollServerOffline();
  offlineCheckInterval = setInterval(pollServerOffline, 2500);
}

function stopOfflineRedirectCheck() {
  if (offlineCheckInterval) {
    clearInterval(offlineCheckInterval);
    offlineCheckInterval = null;
  }
}

const reconnectScreenEl = document.getElementById('screen-reconnect');
const reconnectObserver = new MutationObserver(() => {
  if (reconnectScreenEl && reconnectScreenEl.classList.contains('active')) {
    startOfflineRedirectCheck();
  } else {
    stopOfflineRedirectCheck();
  }
});
if (reconnectScreenEl) {
  reconnectObserver.observe(reconnectScreenEl, { attributes: true, attributeFilter: ['class'] });
}

/* ── Reconnect ─────────────────────────────────────── */

document.getElementById('reconnect-btn').addEventListener('click', () => {
  const role = isAudience ? 'wd-audience' : 'wd';
  const stored = readSession(role);
  const errorEl = document.getElementById('reconnect-error');
  errorEl.textContent = '';

  if (!stored.token || !stored.room) {
    errorEl.textContent = 'No saved session. Please join again.';
    setTimeout(() => showScreen('screen-join'), 1500);
    return;
  }

  if (!socket || !socket.connected) connect();

  // Same single resume path as the connect handler; success routes the screen
  // (same-video, lobby, playback …) via applyResumeSuccess.
  const started = attemptResume(role, (ok, res) => {
    if (!ok) {
      errorEl.textContent = res?.error || 'Could not reconnect. Please join again.';
      setTimeout(() => showScreen('screen-join'), 2000);
    }
  });
  if (!started) {
    errorEl.textContent = 'No saved session. Please join again.';
    setTimeout(() => showScreen('screen-join'), 1500);
  }
});

/* ── Leave Audience ─────────────────────────────── */

document.getElementById('leave-audience-btn').addEventListener('click', () => {
  if (!confirm('Leave as audience? You can rejoin, but you will need to enter your name again.')) return;
  socket.emit('leave-audience', { roomCode: currentRoom }, (res) => {
    if (res?.error) return;
    isAudience = false;
    playerId = null;
    currentRoom = null;
    clearAllSessions();
    clearSessionUrl();
    updateAudienceLeaveButton();
    showJoinScreen();
    showScreen('screen-join');
  });
});

/* ── Lobby ─────────────────────────────────────────── */

function renderLobby(gameState) {
  const container = document.getElementById('lobby-players');
  const members = [...gameState.players];
  const selfIdx = members.findIndex(p => p.id === playerId);
  if (selfIdx >= 0) members.unshift(members.splice(selfIdx, 1)[0]);
  container.innerHTML = members.map(p => {
    const emojiHtml = p.emoji ? emojiToImgStr(p.emoji, 'p-emoji', 18) : '';
    return `<div class="player-chip${p.id === playerId ? ' me' : ''}"><span class="p-emoji">${emojiHtml}</span>${p.name}</div>`;
  }).join('');

  const me = gameState.players.find(p => p.id === playerId);
  const meAudience = !me && gameState.audience?.find(a => a.id === playerId);
  if (me && me.emoji) localStorage.setItem('wd-player-emoji', me.emoji);
  if (meAudience && meAudience.emoji) localStorage.setItem('wd-player-emoji', meAudience.emoji);

  // Show audience members in lobby
  const audienceContainer = document.getElementById('lobby-audience');
  if (audienceContainer) {
    const audienceMembers = [...(gameState.audience || [])];
    const audSelfIdx = audienceMembers.findIndex(a => a.id === playerId);
    if (audSelfIdx >= 0) audienceMembers.unshift(audienceMembers.splice(audSelfIdx, 1)[0]);
    if (audienceMembers.length > 0) {
      audienceContainer.style.display = 'block';
      audienceContainer.querySelector('.audience-list').innerHTML = audienceMembers.map(a => {
        const emojiHtml = a.emoji ? emojiToImgStr(a.emoji, 'p-emoji', 16) : '';
        return `<div class="audience-chip${a.id === playerId ? ' me' : ''}"><span class="p-emoji">${emojiHtml}</span>${a.name}<span class="audience-label">👁</span></div>`;
      }).join('');
    } else {
      audienceContainer.style.display = 'none';
    }
  }

  const grid = document.getElementById('emoji-grid');
  const viewerName = me?.name || meAudience?.name || '';
  const emojiMap = window.customEmojiMap || gameState.customEmojiMap || {};
  grid.innerHTML = (gameState.emojiPool || [])
    .map(e => {
      const taken = gameState.players.some(p => p.emoji === e) || (gameState.audience || []).some(a => a.emoji === e);
      const isMine = me?.emoji === e || meAudience?.emoji === e;
      // Hide secret emojis this name can't pick (server enforces the same rule
      // on claim). Never hide the one already held, so a pre-existing
      // ineligible assignment stays visible as "active".
      if (!isMine && !isEmojiEligible(viewerName, e, emojiMap)) return '';
      const cls = 'emoji-opt' + (taken ? ' taken' : '') + (isMine ? ' active' : '');
      return `<button class="${cls}" data-emoji="${e}"${taken ? ' disabled' : ''}>${emojiToImgStr(e, 'emoji-img', 24)}</button>`;
    })
    .filter(Boolean)
    .join('');

  grid.querySelectorAll('.emoji-opt:not(.taken)').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('claim-emoji', { roomCode: currentRoom, emoji: btn.dataset.emoji });
    });
  });

  const isAgwitchLocked = /agwitch/i.test(viewerName) && (me?.emoji === '🐀' || meAudience?.emoji === '🐀');
  if (isAgwitchLocked) {
    grid.querySelectorAll('.emoji-opt:not(.active)').forEach(btn => btn.disabled = true);
  }
}

/* ── Combined DUB Phase ──────────────────────────────── */

function onClipAssigned(data) {
  console.log(`[DEBUG] onClipAssigned round=${data.round} clipId=${data.clipId} player=${data.playerName}`);
  clearSubtitleStack();
  // Cleanup previous clip's AudioContext, RAF, and visibility handler.
  // AudioContext is recreated each round to prevent a mobile browser bug
  // where reusing an AudioContext with new MediaElementSource nodes breaks
  // visual rendering (audio still works, frames don't render).
  if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; watchRafLoop = null; }
  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler);
    visibilityHandler = null;
  }

  currentClipData = data;
  dubTimings = data.dubTimings || [];
  subtitleSegments = data.subtitleSegments || [];

  document.getElementById('watch-round').textContent = `Round ${data.round}: ${data.packName || ''}`;

  // Create a brand-new <video> element so createMediaElementSource
  // has never been called on it. cloneNode(true) can carry over internal
  // media state in some browsers, breaking rendering on subsequent rounds.
  const oldVideo = document.getElementById('clip-video');
  const video = document.createElement('video');
  video.id = 'clip-video';
  video.playsInline = true;
  video.preload = 'auto';
  oldVideo.parentNode.replaceChild(video, oldVideo);

  // Disconnect old MediaElementSource and close AudioContext so
  // setupAudioContext creates a fresh one. Reusing an AudioContext with
  // new MediaElementSource nodes breaks visual rendering on mobile browsers
  // (audio works, frames don't render).
  if (videoSourceNode) {
    try { videoSourceNode.disconnect(); } catch (e) {}
    videoSourceNode = null;
  }
  if (videoGainNode) {
    try { videoGainNode.disconnect(); } catch (e) {}
    videoGainNode = null;
  }
  if (audioCtx) {
    try { audioCtx.close(); } catch (e) {}
    audioCtx = null;
  }
  // Setup Web Audio API BEFORE video.src/load so createMediaElementSource
  // binds to the fresh <video> element before the browser starts decoding.
  // Calling it after decoding begins causes the rendering pipeline to break
  // on mobile browsers (audio works, frames don't render).
  const useWebAudio = setupAudioContext();
  console.log(`[DEBUG] setupAudioContext returned: ${useWebAudio}, audioCtx.state=${audioCtx?.state}, videoSourceNode=${!!videoSourceNode}`);
  const containerFull = document.querySelector('.video-container-full');
  console.log(`[DEBUG] video-container-full display BEFORE restore: "${containerFull.style.display}" computed: "${getComputedStyle(containerFull).display}"`);
  containerFull.style.display = '';
  console.log(`[DEBUG] video-container-full display AFTER restore: "${containerFull.style.display}"`);
  document.getElementById('watch-host-message').style.display = 'none';
  document.getElementById('subtitles-overlay').style.display = '';
  video.muted = false; // We'll control via GainNode — set BEFORE src/load so decoder doesn't skip frames
  const compressedUrl = data.videoUrl + '?quality=compressed';
  video.src = compressedUrl;
  video.load();
  console.log(`[DEBUG] video.src set, readyState=${video.readyState}, video.error=${video.error}`, { videoWidth: video.videoWidth, videoHeight: video.videoHeight, muted: video.muted, paused: video.paused });

  let videoRetryCount = 0;
  const maxVideoRetries = 15;
  const videoRetryInterval = 2000;
  let decodeErrorEmitted = false;

  let preparingTimeout = setTimeout(() => {
    const overlay = document.getElementById('video-preparing-overlay');
    if (overlay) overlay.style.display = 'flex';
  }, 500);

  function retryVideoLoad() {
    if (videoRetryCount >= maxVideoRetries) {
      console.log(`[DEBUG] video retry exhausted (${maxVideoRetries})`);
      clearTimeout(loadTimeout);
      showVideoUnavailable();
      return;
    }
    clearTimeout(loadTimeout);
    videoRetryCount++;
    console.log(`[DEBUG] retryVideoLoad #${videoRetryCount}: readyState=${video.readyState} error=${video.error}`);
    // After 3 failures, signal server that compressed file may be corrupt
    if (videoRetryCount === 3 && !decodeErrorEmitted && socket?.connected) {
      decodeErrorEmitted = true;
      socket.emit('compression:decode-error', {
        roomCode: currentRoom,
        clipId: currentClipData?.clipId,
      });
    }
    video.src = compressedUrl + '&_t=' + Date.now();
    video.load();
    video.addEventListener('canplaythrough', () => {
      console.log(`[DEBUG] canplaythrough: readyState=${video.readyState} videoWidth=${video.videoWidth} videoHeight=${video.videoHeight}`);
      hidePreparingOverlay();
    }, { once: true });
    video.addEventListener('canplaythrough', showWatchControls, { once: true });
    if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      showWatchControls();
    }
    loadTimeout = setTimeout(() => { retryVideoLoad(); }, 2000);
  }

  let loadTimeout = setTimeout(() => { retryVideoLoad(); }, 2000);

  function showVideoUnavailable() {
    const overlay = document.getElementById('video-unavailable-overlay');
    if (overlay) overlay.style.display = 'flex';
  }

  function hideVideoUnavailable() {
    const overlay = document.getElementById('video-unavailable-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  function onVideoError() {
    console.log(`[DEBUG] video error event: readyState=${video.readyState} error=${video.error} retryCount=${videoRetryCount}`);
    clearTimeout(preparingTimeout);
    clearTimeout(loadTimeout);
    hideVideoUnavailable();
    if (videoRetryCount === 0) {
      const overlay = document.getElementById('video-preparing-overlay');
      if (overlay) overlay.style.display = 'flex';
    }
    setTimeout(retryVideoLoad, videoRetryInterval);
  }
  video.removeEventListener('error', onVideoError);
  video.addEventListener('error', onVideoError);

  function hidePreparingOverlay() {
    clearTimeout(preparingTimeout);
    clearTimeout(loadTimeout);
    hideVideoUnavailable();
    const overlay = document.getElementById('video-preparing-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  video.addEventListener('canplaythrough', hidePreparingOverlay, { once: true });

  const subtitlesEl = document.getElementById('subtitles-overlay');

  // Setup Web Audio API for reliable dub muting.
  // AudioContext and GainNode persist across clips. MediaElementSource
  // is re-created each round from a freshly-created <video> element.
  function setupAudioContext() {
    try {
      if (!audioCtx) {
        console.log('[DEBUG] setupAudioContext: creating new AudioContext + MediaElementSource');
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        videoGainNode = audioCtx.createGain();
        videoGainNode.gain.value = loadPlayerVolume();
        videoGainNode.connect(audioCtx.destination);
        videoSourceNode = audioCtx.createMediaElementSource(video);
        videoSourceNode.connect(videoGainNode);
        audioCtx.resume();
      } else {
        console.log(`[DEBUG] setupAudioContext: reusing existing AudioContext (state=${audioCtx.state}), videoSourceNode=${!!videoSourceNode}`);
        if (audioCtx.state === 'suspended') audioCtx.resume();
        if (!videoSourceNode) {
          console.log('[DEBUG] setupAudioContext: creating NEW MediaElementSource from fresh video');
          videoSourceNode = audioCtx.createMediaElementSource(video);
          videoSourceNode.connect(videoGainNode);
        }
      }
      return true;
    } catch (e) {
      console.warn('Web Audio API failed, falling back to video.muted:', e);
      audioCtx = null;
      videoSourceNode = null;
      videoGainNode = null;
      return false;
    }
  }

  // Reset gain for new clip (may be 0 from previous clip ending during dub)
  if (videoGainNode && audioCtx) {
    videoGainNode.gain.cancelScheduledValues(audioCtx.currentTime);
    let gain = loadPlayerVolume();
    currentNormalization = 1;
    gain *= currentNormalization;
    videoGainNode.gain.setValueAtTime(gain, audioCtx.currentTime);
  }
  playbackBaseCtxTime = 0;

  scheduleTransitions = function() {
    if (!videoGainNode || !audioCtx || audioCtx.state === 'suspended') return;
    const currentVideoMs = video.currentTime * 1000;
    const currentCtxTime = audioCtx.currentTime;
    const vol = loadPlayerVolume() * currentNormalization;

    videoGainNode.gain.cancelScheduledValues(audioCtx.currentTime);

    const initiallyInDub = dubTimings.some(d => currentVideoMs >= d.startMs && currentVideoMs <= d.endMs);
    videoGainNode.gain.setValueAtTime(initiallyInDub ? 0 : vol, audioCtx.currentTime);

    for (const dub of dubTimings) {
      if (dub.endMs <= currentVideoMs) continue;
      const muteStart = Math.max(dub.startMs, currentVideoMs);
      const muteEnd = dub.endMs;
      const tMuteStart = currentCtxTime + (muteStart - currentVideoMs) / 1000;
      const tMuteEnd = currentCtxTime + (muteEnd - currentVideoMs) / 1000;
      // Skip mute ramp if already in this dub (gain already set to 0 above)
      if (!initiallyInDub || muteStart > currentVideoMs) {
        videoGainNode.gain.setValueAtTime(vol, tMuteStart);
        videoGainNode.gain.linearRampToValueAtTime(0, tMuteStart + 0.005);
      }
      videoGainNode.gain.setValueAtTime(0, tMuteEnd);
      videoGainNode.gain.linearRampToValueAtTime(vol, tMuteEnd + 0.01);
    }

    playbackBaseCtxTime = currentCtxTime;
    playbackStartVideoMs = currentVideoMs;
  }

  watchRafLoop = () => {
    if (video.ended) return;
    const ct = video.currentTime * 1000;

    // Drift correction: re-schedule if AudioContext clock drifted from video position
    if (useWebAudio && audioCtx && playbackBaseCtxTime > 0) {
      const expectedMs = playbackStartVideoMs + (audioCtx.currentTime - playbackBaseCtxTime) * 1000;
      const drift = Math.abs(expectedMs - ct);
      if (drift > 200) {
        console.warn('[drift] re-scheduling', { expectedMs, ct, drift, inDub: dubTimings.some(d => ct >= d.startMs && ct <= d.endMs) });
        scheduleTransitions();
      }
    }

    // Fallback for browsers without Web Audio
    if (!useWebAudio) {
      video.muted = dubTimings.some(d => ct >= d.startMs && ct <= d.endMs);
    }

    updateSubtitles(ct, subtitlesEl);
    watchRafId = requestAnimationFrame(watchRafLoop);
  };

  // Visibility change handler - pause video when tab hidden to prevent dub audio leakage
  // Do NOT auto-resume when tab becomes visible - user must manually resume
  visibilityHandler = () => {
    if (document.hidden) {
      video.pause();
      if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; }
      const playBtn = document.getElementById('watch-play-btn');
      if (playBtn) playBtn.innerHTML = emojiToImg('▶');
    }
    // When tab becomes visible, do nothing - user must manually click play
  };
  document.addEventListener('visibilitychange', visibilityHandler);

  function showWatchControls() {
    const watchTimer = document.getElementById('watch-timer');
    watchTimer.textContent = `${Math.ceil(video.duration)}s`;

    const playBtn = document.getElementById('watch-play-btn');
    playBtn.innerHTML = emojiToImg('▶');
    playBtn.style.display = 'inline-block';

    document.getElementById('watch-record-btn').style.display = 'block';
  }

  video.addEventListener('canplaythrough', showWatchControls, { once: true });

  // Handle race condition: video may have already loaded before listener attached
  if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
    showWatchControls();
  }

  const onEnded = () => {
    if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; }
    clearSubtitleStack();
    const playBtn = document.getElementById('watch-play-btn');
    playBtn.innerHTML = emojiToImg('▶');
  };
  video.removeEventListener('ended', onEnded);
  video.addEventListener('ended', onEnded);

  // Record button handler
  document.getElementById('watch-record-btn').onclick = async () => {
    console.log('[player] record button clicked');
    if (recordingLocked) return;
    video.pause();
    if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; }
    const playBtn = document.getElementById('watch-play-btn');
    if (playBtn) playBtn.innerHTML = emojiToImg('▶');
    document.getElementById('watch-play-btn').style.display = 'none';
    document.getElementById('watch-record-btn').style.display = 'none';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      document.getElementById('record-overlay').style.display = 'flex';
      document.getElementById('record-status').innerHTML = isFirefoxAndroid
        ? 'Firefox is blocking microphone access.<br><br>' + escapeHtml(getFirefoxMicHelp()).replace(/\n/g, '<br>')
        : 'Microphone access is not available in this browser.';
      document.getElementById('record-btn').style.display = 'none';
      document.getElementById('record-level-meter').style.display = 'none';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      console.warn('[player] getUserMedia failed', e);
      document.getElementById('record-overlay').style.display = 'flex';
      const hint = isFirefoxAndroid
        ? '<br><br>' + escapeHtml(getFirefoxMicHelp()).replace(/\n/g, '<br>')
        : (e.name === 'NotAllowedError' ? '<br><br>Please allow microphone access in your browser settings and try again.' : '');
      document.getElementById('record-status').innerHTML = 'Microphone access denied.' + hint;
      document.getElementById('record-btn').style.display = 'none';
      document.getElementById('record-level-meter').style.display = 'none';
      setTimeout(() => {
        document.getElementById('watch-record-btn').style.display = 'block';
        document.getElementById('watch-record-btn').click();
      }, 2000);
      return;
    }
    startRecordPhase();
  };

  // Play / pause button handler
  document.getElementById('watch-play-btn').onclick = () => {
    const btn = document.getElementById('watch-play-btn');
    console.log(`[DEBUG] play-btn clicked: paused=${video.paused} ended=${video.ended} readyState=${video.readyState} videoWidth=${video.videoWidth} videoHeight=${video.videoHeight} containerDisplay="${document.querySelector('.video-container-full')?.style.display}"`);

    // Resume suspended AudioContext (mobile requires user gesture).
    // resume() is async; scheduleTransitions() early-returns while the context
    // is still suspended (no mutes scheduled → full audio on first playback),
    // so only schedule once the resume has actually completed.
    const resumePromise = audioCtx && audioCtx.state === 'suspended'
      ? audioCtx.resume()
      : Promise.resolve();

    if (video.paused || video.ended) {
      video.currentTime = video.ended ? 0 : video.currentTime;
      video.play();
      btn.innerHTML = emojiToImg('⏸');
      if (watchRafId === null) watchRafLoop();
      resumePromise.then(() => { scheduleTransitions(); });
    } else {
      video.pause();
      btn.innerHTML = emojiToImg('▶');
    }
  };
}

function onDubPhase(timer) {
  // Timer is handled server-side, client just shows it if needed
  if (!isAudience) document.getElementById('request-pause-btn').style.display = 'inline-block';
}

function beginSameVideoRecording() {
  // Clear the "waiting for clip data" flag; keep/mark as starting so the
  // resync loop doesn't re-trigger a duplicate mic prompt while we await.
  pendingSameVideoRecord = 'starting';
  stopSameVideoResync();
  document.getElementById('submission-waiting-overlay').style.display = 'none';
  recordingLocked = false;
  recordingNaturallyEnded = false;
  document.getElementById('watch-host-message').style.display = 'none';
  document.getElementById('clip-video').style.display = 'none';
  document.getElementById('subtitles-overlay').style.display = 'none';
  document.getElementById('watch-play-btn').style.display = 'none';
  document.getElementById('watch-record-btn').style.display = 'none';
  document.getElementById('watch-again-btn').style.display = 'none';
  showScreen('screen-watch');

  (async () => {
    // If we got displaced (e.g. phase changed) while waiting for mic, bail.
    if (!gameStateCache?.settings?.sameVideoMode || gameStateCache?.state !== 'dub') {
      pendingSameVideoRecord = false;
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      pendingSameVideoRecord = false;
      document.getElementById('record-overlay').style.display = 'flex';
      document.getElementById('record-status').innerHTML = isFirefoxAndroid
        ? 'Firefox is blocking microphone access.<br><br>' + escapeHtml(getFirefoxMicHelp()).replace(/\n/g, '<br>')
        : 'Microphone access is not available in this browser.';
      document.getElementById('record-btn').style.display = 'none';
      document.getElementById('record-level-meter').style.display = 'none';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      pendingSameVideoRecord = false;
      console.warn('[player] getUserMedia failed', e);
      document.getElementById('record-overlay').style.display = 'flex';
      const hint = isFirefoxAndroid
        ? '<br><br>' + escapeHtml(getFirefoxMicHelp()).replace(/\n/g, '<br>')
        : (e.name === 'NotAllowedError' ? '<br><br>Please allow microphone access in your browser settings and try again.' : '');
      document.getElementById('record-status').innerHTML = 'Microphone access denied.' + hint;
      document.getElementById('record-btn').style.display = 'none';
      document.getElementById('record-level-meter').style.display = 'none';
      return;
    }
    pendingSameVideoRecord = false;
    startRecordPhase();
  })();
}

function renderScriptBlocks(script, isDub) {
  return script.map(block => {
    const joined = block.lines.map(l => escapeHtml(l)).join(' ');
    return `<div class="subtitle-line${isDub ? ' dub' : ''}">${joined}</div>`;
  }).join('');
}

function updateSubtitles(currentMs, el) {
  const active = subtitleSegments.filter(
    s => currentMs >= s.startMs && currentMs <= s.endMs
  );
  if (active.length === 0) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = active.map(s => {
    if (!s.script) {
      return `<div class="subtitle-line${s.isDub ? ' dub' : ''}">${escapeHtml(s.text)}</div>`;
    }
    return renderScriptBlocks(s.script, s.isDub);
  }).join('');
}

function escapeHtml(t) {
  const d = document.createElement('div');
  d.textContent = t;
  return d.innerHTML;
}

/* ── Record Overlay ──────────────────────────────────── */

async function startRecordPhase() {
  recordTimerInterval = null;

  const countdownEl = document.getElementById('record-countdown');
  const recordBtn = document.getElementById('record-btn');
  const previewDiv = document.getElementById('record-preview');
  const waitingDiv = document.getElementById('record-waiting');
  const previewAudio = document.getElementById('preview-audio');
  const statusEl = document.getElementById('record-status');
  const timerEl = document.getElementById('record-timer');
  const progressFill = document.getElementById('record-progress-fill');
  const levelMeter = document.getElementById('record-level-meter');
  const levelFill = document.getElementById('record-level-fill');
  const recordOverlay = document.getElementById('record-overlay');

  recordOverlay.style.display = 'flex';
  countdownEl.style.display = 'none';
  if (!gameStateCache?.settings?.sameVideoMode) {
    document.getElementById('watch-again-btn').style.display = 'block';
  }
  previewDiv.style.display = 'none';
  waitingDiv.style.display = 'none';
  progressFill.style.width = '0%';
  timerEl.textContent = 'Ready';

  let recorderStartTime = 0;
  let recordingStarted = false;

  // Populate full script in record subtitles
  const recordSubtitlesEl = document.getElementById('record-subtitles');
  clearRecordSubtitles();
  if (subtitleSegments.length > 0) {
    recordSubtitlesEl.innerHTML = subtitleSegments.map(s => {
      if (!s.script) {
        return `<div class="script-block${s.isDub ? ' script-dub' : ''}">${escapeHtml(s.text)}</div>`;
      }
      return s.script.map(block => {
        const joined = block.lines.map(l => escapeHtml(l)).join(' ');
        if (block.speaker) {
          return `<div class="script-block${s.isDub ? ' script-dub' : ''}"><span class="script-speaker">${escapeHtml(block.speaker)}</span><br>${joined}</div>`;
        }
        return `<div class="script-block${s.isDub ? ' script-dub' : ''}">${joined}</div>`;
      }).join('');
    }).join('');
  }

  document.getElementById('watch-again-btn').onclick = () => {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    // resume() is async; scheduleTransitions() early-returns while the context
    // is still suspended, so schedule mutes only once the resume completes.
    const resumePromise = audioCtx && audioCtx.state === 'suspended'
      ? audioCtx.resume()
      : Promise.resolve();
    recordOverlay.style.display = 'none';
    const video = document.getElementById('clip-video');
    video.currentTime = 0;
    video.play();
    document.getElementById('watch-play-btn').innerHTML = emojiToImg('⏸');
    document.getElementById('watch-play-btn').style.display = 'inline-block';
    document.getElementById('watch-record-btn').style.display = 'block';
    if (watchRafId) { cancelAnimationFrame(watchRafId); watchRafId = null; }
    resumePromise.then(() => { scheduleTransitions(); });
    watchRafLoop();
  };

  detachRecorder();
  currentTakeChunks = null;
  let recording = false;

  levelMeter.style.display = 'block';
  recordBtn.style.display = 'block';
  recordBtn.innerHTML = emojiToImg('🎤 Record');
  recordBtn.className = 'btn btn-record';
  levelFill.style.width = '0%';
  statusEl.textContent = 'Press Record to start';

  recordBtn.onclick = () => {
    if (recording) return;
    startRecording();
  };

  function startRecording() {
    recording = true;
    recordingStarted = false;
    document.getElementById('watch-again-btn').style.display = 'none';
    recordBtn.style.display = 'none';
    levelMeter.style.display = 'block';
    levelFill.style.width = '0%';
    countdownEl.style.display = 'block';
    countdownEl.textContent = '3';
    statusEl.textContent = 'Get ready...';

    let hybridTriggered = false;
    let hybridContext = null;

    const hybridTimer = setTimeout(() => {
      if (hybridTriggered || !stream) return;
      hybridContext = new (window.AudioContext || window.webkitAudioContext)();
      const hSrc = hybridContext.createMediaStreamSource(stream);
      const hAnalyser = hybridContext.createAnalyser();
      hAnalyser.fftSize = 256;
      hSrc.connect(hAnalyser);
      const hData = new Uint8Array(hAnalyser.frequencyBinCount);

      function checkHybrid() {
        if (hybridTriggered) { try { hybridContext.close(); } catch {} return; }
        hAnalyser.getByteFrequencyData(hData);
        const avg = hData.reduce((a, b) => a + b, 0) / hData.length;
        if (avg > 30) {
          hybridTriggered = true;
          clearInterval(cdInterval);
          countdownEl.style.display = 'none';
          try { hybridContext.close(); } catch {}
          statusEl.innerHTML = emojiToImg('🔴 Recording!');
          setupRecorder();
          startTimer(0, statusEl, timerEl, progressFill, previewDiv, previewAudio, waitingDiv);
          return;
        }
        requestAnimationFrame(checkHybrid);
      }
      checkHybrid();
    }, 2800);

    let countdown = 3;
    const cdInterval = setInterval(() => {
      countdown--;
      if (countdown > 0) {
        countdownEl.textContent = countdown;
      } else {
        clearInterval(cdInterval);
        clearTimeout(hybridTimer);
        hybridTriggered = true;
        if (hybridContext) try { hybridContext.close(); } catch {}
        countdownEl.style.display = 'none';
        statusEl.innerHTML = emojiToImg('🔴 Recording!');
        setTimeout(() => {
          setupRecorder();
          startTimer(0, statusEl, timerEl, progressFill, previewDiv, previewAudio, waitingDiv);
        }, 200);
      }
    }, 1000);
  }

  function setupRecorder() {
    const take = beginRecordingTake(stream);

    take.recorder.onstop = async () => {
      if (take.gen !== recorderGeneration) return;
      const fullBlob = new Blob(take.chunks, { type: getMimeType() });

      const url = URL.createObjectURL(fullBlob);
      previewAudio.src = url;
      previewAudio.volume = 0.5;
      previewDiv.style.display = 'block';
      recordBtn.style.display = 'none';
      statusEl.textContent = 'Preview your recording';

      document.getElementById('re-record-btn').onclick = () => {
        previewAudio.pause();
        previewAudio.removeAttribute('src');
        recording = false;
        recordingStarted = false;
        if (recordTimerInterval) { clearInterval(recordTimerInterval); recordTimerInterval = null; }
        if (take.recorder.state === 'recording') {
          take.recorder.stop();
        }
        previewDiv.style.display = 'none';
        timerEl.textContent = 'Ready';
        progressFill.style.width = '0%';
        levelMeter.style.display = 'block';
        levelFill.style.width = '0%';
        if (!gameStateCache?.settings?.sameVideoMode) {
          document.getElementById('watch-again-btn').style.display = 'block';
        }
        recordBtn.style.display = 'block';
        recordBtn.innerHTML = emojiToImg('🎤 Record');
        recordBtn.className = 'btn btn-record';
        statusEl.textContent = 'Press Record to start';
      };

      document.getElementById('submit-btn').onclick = () => {
        document.getElementById('record-overlay').style.display = 'none';
        uploadRecording(fullBlob, previewDiv, waitingDiv, statusEl, timerEl, progressFill);
      };
    };

    recorderStartTime = Date.now();
    take.recorder.start(100);
  }

  function startTimer(offsetMs, statusEl, timerEl, progressFill, previewDiv, previewAudio, waitingDiv) {
    if (recordingStarted) return;
    recordingStarted = true;
    recording = true;
    if (recordTimerInterval) { clearInterval(recordTimerInterval); recordTimerInterval = null; }
    const dubDuration = currentClipData ? currentClipData.totalDubMs : 5000;
    const recordDuration = dubDuration / 1000;

    timerEl.textContent = `${recordDuration.toFixed(1)}s`;
    progressFill.style.width = '100%';

    socket.emit('recording-started', { roomCode: currentRoom });

    const startTime = Date.now() - offsetMs;
    recordTimerInterval = setInterval(() => {
      const elapsed = (Date.now() - startTime) / 1000;
      const remaining = Math.max(0, recordDuration - elapsed);
      const pct = (elapsed / recordDuration) * 100;
      progressFill.style.width = `${Math.min(100, pct)}%`;
      timerEl.textContent = `${remaining.toFixed(1)}s`;

      if (remaining <= 0) {
        clearInterval(recordTimerInterval);
        recordingNaturallyEnded = true;
        socket.emit('recording-completed', { roomCode: currentRoom });
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          mediaRecorder.stop();
        }
      }
    }, 100);
  }
}

// Every recording take owns its own chunk array, captured by its own recorder's
// `ondataavailable`. A take's chunks must never be read or reset through shared
// state: the final chunk of a stopped take is delivered asynchronously, so a
// shared array can receive it AFTER the next take has reset the array, putting a
// headerless chunk in front of the new take's WebM header. ffmpeg probes by
// content at byte 0, so that upload is unprobeable and the whole dub is lost.
function beginRecordingTake(recStream) {
  detachRecorder();
  const take = { chunks: [], gen: ++recorderGeneration };
  const recorder = new MediaRecorder(recStream, { mimeType: getMimeType() });
  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) take.chunks.push(e.data); };
  take.recorder = recorder;
  mediaRecorder = recorder;
  currentTakeChunks = take.chunks;
  return take;
}

// Silences the current take so its late chunks have nowhere to land, and stops it
// if it is still running. Deliberately does NOT clear currentTakeChunks: callers
// that need the chunks of the take being abandoned (e.g. submit-pending-recording
// after recording-locked) read them before/without starting a new take.
function detachRecorder() {
  if (!mediaRecorder) return;
  const recorder = mediaRecorder;
  mediaRecorder = null;
  recorder.ondataavailable = null;
  recorder.onstop = null;
  if (recorder.state === 'recording') {
    try { recorder.stop(); } catch {}
  }
}

function getMimeType() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  for (const t of types) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return 'audio/webm';
}

function uploadRecording(blob, previewDiv, waitingDiv, statusEl, timerEl, progressFill) {
  statusEl.textContent = 'Uploading...';
  const formData = new FormData();
  formData.append('audio', blob, `recording-${playerId}.webm`);
  const dubMs = currentClipData?.totalDubMs || 5000;
  formData.append('dubMs', dubMs);

  fetch('/api/upload-recording', { method: 'POST', body: formData })
    .then(async (r) => {
      const data = await r.json();
      if (!r.ok || !data.path) {
        statusEl.textContent = data.error || 'Upload failed';
        document.getElementById('submission-waiting-overlay').style.display = 'none';
        document.getElementById('record-overlay').style.display = 'flex';
        previewDiv.style.display = 'block';
        return;
      }
      // Hide record overlay and show submission waiting overlay
      document.getElementById('record-overlay').style.display = 'none';
      document.getElementById('submission-waiting-overlay').style.display = 'flex';
      
      socket.emit('submit-recording', { roomCode: currentRoom, recordingPath: data.path }, (res) => {
        if (res?.error) {
          // Show error and return to preview
          document.getElementById('submission-waiting-overlay').style.display = 'none';
          document.getElementById('record-overlay').style.display = 'flex';
          previewDiv.style.display = 'block';
          statusEl.textContent = res.error;
          return;
        }
        if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
      });
    })
    .catch(() => {
      statusEl.textContent = 'Upload failed. Please try again.';
      document.getElementById('submission-waiting-overlay').style.display = 'none';
      document.getElementById('record-overlay').style.display = 'flex';
      previewDiv.style.display = 'block';
    });
}

/* ── Voting Phase ──────────────────────────────────── */

function openVoting(timer, assignments, gameState, playbackOrder, myVote, voteSubmitted) {
  if (!isAudience) document.getElementById('request-pause-btn').style.display = 'inline-block';

  const grid = document.getElementById('clips-grid');
  const timerEl = document.getElementById('vote-timer');
  const roundEl = document.getElementById('vote-round');
  const submitBtn = document.getElementById('submit-vote-btn');

  roundEl.textContent = `Round ${currentClipData?.round || '?'}`;

  // Sort by playback order so thumbnails match playback phase order
  playbackOrder = playbackOrder || [];
  if (playbackOrder.length > 0) {
    const orderMap = new Map(playbackOrder.map((pid, i) => [pid, i]));
    assignments = [...assignments].sort((a, b) => (orderMap.get(a.playerId) ?? 999) - (orderMap.get(b.playerId) ?? 999));
  }
  grid.innerHTML = '';
  
  submitBtn.style.display = 'block';
  submitBtn.disabled = false;
  submitBtn.textContent = 'Submit Vote';
  document.getElementById('vote-waiting').style.display = 'none';

  const selected = { best: null, bonusType: null, bonusPlayerId: null };
  let submitted = false;

  // Restore existing vote on reconnect
  if (voteSubmitted) {
    submitted = true;
    submitBtn.disabled = true;
    submitBtn.innerHTML = emojiToImg('Submitted ✓');
    document.getElementById('vote-waiting').style.display = 'block';
  }
  if (myVote) {
    if (myVote.bestPlayerId) selected.best = myVote.bestPlayerId;
    if (myVote.bonusType) selected.bonusType = myVote.bonusType;
    if (myVote.bonusPlayerId) selected.bonusPlayerId = myVote.bonusPlayerId;
  }

  submitBtn.onclick = () => {
    if (submitted) return;
    submitted = true;
    submitBtn.disabled = true;
    submitBtn.innerHTML = emojiToImg('Submitted ✓');
    document.querySelectorAll('.vote-btn, .bonus-select').forEach(el => el.disabled = true);
    document.getElementById('vote-waiting').style.display = 'block';
    socket.emit('vote-submit', { roomCode: currentRoom });
  };

  if (voteTimerInterval) clearInterval(voteTimerInterval);

  if (timer > 0) {
    let remaining = timer;
    timerEl.textContent = `Vote! ${timer}s`;
    voteTimerInterval = setInterval(() => {
      remaining--;
      timerEl.textContent = `Vote! ${remaining}s`;
      if (remaining <= 0) {
        clearInterval(voteTimerInterval);
        // Timer expired - voting ends server-side
      }
    }, 1000);
  } else {
    timerEl.textContent = 'No time limit - host will end voting';
  }

  const isSingleClip = assignments.every(a => a.clipId === assignments[0]?.clipId);

  for (const a of assignments) {
    if (a.playerId === playerId) continue;
    const card = document.createElement('div');
    card.className = 'clip-vote-card';
    card.dataset.clipId = a.clipId;
    card.dataset.playerId = a.playerId;

    card.innerHTML = `
      ${!isSingleClip ? `
      <div class="clip-thumb">
        <img src="/api/clips/${encodeURIComponent(a.clipId)}/thumbnail" alt="" loading="lazy"
             onerror="this.style.display='none';this.parentElement.querySelector('.no-thumb').style.display='flex'">
        <span class="no-thumb">No thumbnail</span>
      </div>
      ` : ''}
      <div class="clip-info">
        <span class="clip-player-name">${escapeHtml(a.playerName || 'Player')}</span>
        ${a.transcriptText ? `<p class="clip-transcript">${escapeHtml(a.transcriptText)}</p>` : ''}
      </div>
      <div class="vote-actions">
        <button class="vote-btn btn-best" data-player="${a.playerId}">⭐ Best</button>
      </div>
      <div class="bonus-vote-toggle">
        <select class="bonus-select" data-player="${a.playerId}">
          <option value="">— Bonus —</option>
          <option value="wtf">😡 WTF</option>
          <option value="eww">🤢 EWW</option>
          <option value="love">❤️ Love It</option>
        </select>
      </div>
    `;

    const bestBtn = card.querySelector('.btn-best');
    bestBtn.addEventListener('click', () => {
      if (selected.best === a.playerId) {
        selected.best = null;
        bestBtn.classList.remove('active-best');
        emitVoteUpdate({ bestPlayerId: null });
      } else {
        document.querySelectorAll('.btn-best.active-best').forEach(b => b.classList.remove('active-best'));
        selected.best = a.playerId;
        bestBtn.classList.add('active-best');
        emitVoteUpdate({ bestPlayerId: a.playerId });
      }
    });

    const bonusSelect = card.querySelector('.bonus-select');
    bonusSelect.addEventListener('change', () => {
      if (selected.bonusPlayerId && selected.bonusPlayerId !== a.playerId) {
        const prevCard = grid.querySelector(`.clip-vote-card[data-player-id="${selected.bonusPlayerId}"]`);
        if (prevCard) prevCard.classList.remove('selected-bonus');
        const prevSelect = prevCard?.querySelector('.bonus-select');
        if (prevSelect) prevSelect.value = '';
      }
      if (bonusSelect.value) {
        selected.bonusType = bonusSelect.value;
        selected.bonusPlayerId = a.playerId;
        card.classList.add('selected-bonus');
        emitVoteUpdate({ bonusType: bonusSelect.value, bonusPlayerId: a.playerId });
      } else {
        selected.bonusType = null;
        selected.bonusPlayerId = null;
        card.classList.remove('selected-bonus');
        emitVoteUpdate({ bonusType: null, bonusPlayerId: null });
      }
    });

    // Restore existing vote on reconnect
    if (myVote) {
      if (myVote.bestPlayerId === a.playerId) {
        selected.best = a.playerId;
        bestBtn.classList.add('active-best');
      }
      if (myVote.bonusPlayerId === a.playerId && myVote.bonusType) {
        selected.bonusType = myVote.bonusType;
        selected.bonusPlayerId = a.playerId;
        bonusSelect.value = myVote.bonusType;
        card.classList.add('selected-bonus');
      }
    }
    if (voteSubmitted) {
      bestBtn.disabled = true;
      bonusSelect.disabled = true;
    }

    grid.appendChild(card);
  }

  // Auto-submit if no clips to vote for (all other players skipped/disconnected)
  if (grid.children.length === 0) {
    submitBtn.style.display = 'none';
    timerEl.textContent = 'No clips to vote on!';
    submitted = true;
    submitBtn.disabled = true;
    document.getElementById('vote-waiting').querySelector('p').textContent = 'No clips available - moving on...';
    document.getElementById('vote-waiting').style.display = 'block';
    socket.emit('vote-submit', { roomCode: currentRoom });
    return;
  }

  const playerMap = {};
  socket.emit('request-player-names', { roomCode: currentRoom }, (names) => {
    if (names) {
      Object.assign(playerMap, names);
      grid.querySelectorAll('.clip-vote-card').forEach(card => {
        const a = assignments.find(x => x.playerId === card.dataset.playerId);
        if (a && playerMap[a.playerId]) {
          card.querySelector('.clip-player-name').textContent = playerMap[a.playerId];
        }
      });
    }
  });

  function emitVoteUpdate(partialVote) {
    socket.emit('vote-update', {
      roomCode: currentRoom,
      bestPlayerId: selected.best,
      bonusType: selected.bonusType,
      bonusPlayerId: selected.bonusPlayerId,
      ...partialVote
    }, (res) => {
      if (res?.error) {
        timerEl.textContent = 'Error: ' + res.error;
      }
    });
  }
}

/* ── Results ────────────────────────────────────────── */

function showRoundResults(results, gameState, votingSkipped) {
  const roundEl = document.getElementById('results-round');
  const contentEl = document.getElementById('results-content');
  const scoreboardEl = document.getElementById('scoreboard');
  const waitingEl = document.getElementById('results-waiting');

  roundEl.textContent = `Round ${results.round} Results`;
  contentEl.innerHTML = '<p class="voting-skipped-msg">Results are in! Waiting for host to continue...</p>';
  scoreboardEl.style.display = 'none';
  waitingEl.style.display = 'block';
}

function showAwards(awards) {
  const container = document.getElementById('awards-container');
  container.innerHTML = '<p class="voting-skipped-msg">Awards are being presented...</p>';
}

function showGameOver(gameState, votingSkipped) {
  const winnerTextEl = document.getElementById('winner-text');
  const board = document.getElementById('final-scoreboard');
  winnerTextEl.textContent = 'Thanks for playing!';
  board.innerHTML = '';
  board.style.display = 'none';
}

/* ── Request Pause Button ────────────────────────── */

document.getElementById('request-pause-btn').addEventListener('click', () => {
  if (pauseRequestDenied || !socket) return;
  const btn = document.getElementById('request-pause-btn');
  btn.innerHTML = emojiToImg('⏸ Requested...');
  btn.disabled = true;
  socket.emit('request-pause', { roomCode: currentRoom });
});

/* ── Volume Slider ──────────────────────────────────── */

function loadPlayerVolume() {
  try { return parseFloat(localStorage.getItem('wd-player-volume') || '1'); } catch { return 1; }
}
function savePlayerVolume(v) {
  localStorage.setItem('wd-player-volume', String(v));
}
const watchVolumeSlider = document.getElementById('watch-volume');
if (watchVolumeSlider) {
  const saved = loadPlayerVolume();
  watchVolumeSlider.value = saved;
  if (videoGainNode) videoGainNode.gain.value = saved;
  watchVolumeSlider.addEventListener('input', (e) => {
    const vol = parseFloat(e.target.value);
    savePlayerVolume(vol);
    if (videoGainNode && audioCtx) {
      scheduleTransitions();
    }
  });
}

/* ── Tab close / refresh guard ───────────────────── */

window.addEventListener('beforeunload', (e) => {
  if (gameStateCache && gameStateCache.state !== 'lobby') {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ── Init ──────────────────────────────────────────── */

connect();
startPublicGamesPolling();
fetch('/status').then(r => r.json()).then(d => { serverKnownOffline = !d.online; }).catch(() => {});
initBrowserWarning();
initMicTest();
